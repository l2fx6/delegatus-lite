import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentRegistry } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { attachmentsAreOrphaned, type AttachmentDeliveryOutcome } from "@/lib/attachmentRetention";
import { statePath } from "@/lib/configDir";
import { MAX_INBOX_FILE_BYTES, MAX_INBOX_FILES, MAX_INBOX_FILES_TOTAL_BYTES } from "@/lib/filePolicy";
import { InboxFileConflictError, inboxFileBytes, inboxFilePaths, settleInboxFiles, stageInboxFilesAsync, type InboxFileUpload, type StagedInboxFiles } from "@/lib/inboxFiles";
import { agentRunFromMemberships } from "./levels";
import { runScratchDirectory, withPrivateDirectory } from "./knowledgeSnapshot";

export interface MessageFileStorage {
  paths: typeof inboxFilePaths;
  stage: typeof stageInboxFilesAsync;
  settle(staged: StagedInboxFiles, outcome: AttachmentDeliveryOutcome): Promise<void>;
}

export const inboxMessageFileStorage: MessageFileStorage = {
  paths: inboxFilePaths, stage: stageInboxFilesAsync,
  settle: async (staged, outcome) => { settleInboxFiles(staged, outcome); },
};
type Directory = Parameters<Parameters<typeof withPrivateDirectory>[2]>[0];
type Identity = { dev: number; ino: number };
const same = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino;

async function readChunk(fd: number, buffer: Buffer): Promise<number> {
  return new Promise((resolve, reject) => fs.read(fd, buffer, 0, buffer.length, null,
    (error, bytes) => error ? reject(error) : resolve(bytes)));
}
async function writeChunk(fd: number, buffer: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const count = await new Promise<number>((resolve, reject) => fs.write(fd, buffer, offset, buffer.length - offset, null,
      (error, bytes) => error ? reject(error) : resolve(bytes)));
    if (!count) throw new Error("attachment write made no progress");
    offset += count;
  }
}
async function digestFile(fd: number, expectedBytes: number, chunk?: (bytes: Buffer) => Promise<void>): Promise<string> {
  const stat = fs.fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== expectedBytes || stat.size > MAX_INBOX_FILE_BYTES) {
    throw new Error("attachment is not a plain file of the admitted size");
  }
  const digest = crypto.createHash("sha256");
  const buffer = Buffer.alloc(256 * 1024);
  let total = 0;
  for (;;) {
    const bytes = await readChunk(fd, buffer);
    if (!bytes) break;
    total += bytes;
    if (total > expectedBytes) throw new Error("attachment changed before staging");
    const slice = buffer.subarray(0, bytes);
    digest.update(slice);
    await chunk?.(slice);
  }
  if (total !== expectedBytes) throw new Error("attachment changed before staging");
  return digest.digest("hex");
}

/** The server chooses the recipient's canonical run, never a client path or
 * agent id. Project conversations and stages retain their inbox contract. */
export function messageFileStorage(
  registry: Pick<AgentRegistry, "conversation" | "conversationForPath" | "conversationMemberships">,
  target: { conversationId?: unknown; path?: string },
): MessageFileStorage {
  const byId = typeof target.conversationId === "string" && target.conversationId.startsWith("conversation_")
    ? registry.conversation(target.conversationId as ViewerConversationId) : null;
  const byPath = target.path ? registry.conversationForPath(target.path) : null;
  if (byId && byPath && byId.id !== byPath.id) throw new Error("attachment recipient evidence conflicts");
  const conversation = byId ?? byPath;
  if (!conversation) return inboxMessageFileStorage;
  const rows = registry.conversationMemberships(conversation.id);
  const run = agentRunFromMemberships(rows);
  if (!run) {
    if (rows.some(row => row.kind === "agent")) throw new Error("attachment recipient has ambiguous agent membership");
    return inboxMessageFileStorage;
  }
  const root = statePath();
  const parts = ["agents", run.agentId, "home", "runs", conversation.id, "attachments"];
  const directory = path.join(runScratchDirectory(run.agentId, conversation.id), "attachments");
  const identities = new Map<string, Identity>();
  const paths: typeof inboxFilePaths = (files, batch) => inboxFilePaths(files, batch)
    .map(file => path.join(directory, path.basename(path.dirname(file)), path.basename(file)));
  const removeCreated = async (created: readonly string[]) => {
    if (!created.length) return;
    const batch = path.basename(path.dirname(created[0]!));
    try {
      await withPrivateDirectory(root, [...parts, batch], async folder => {
        for (const file of created) {
          const identity = identities.get(file);
          if (!identity) continue;
          const fd = folder.open(path.basename(file), fs.constants.O_RDONLY);
          try { if (same(identity, fs.fstatSync(fd))) folder.unlink(path.basename(file)); }
          finally { fs.closeSync(fd); }
        }
      });
    } catch { /* A changed folder or file is refused, never followed for cleanup. */ }
  };
  return {
    paths,
    async stage(files, batch) {
      // The sixth entry is the generated long-paste file; admission already
      // limits the operator's batch to five.
      if (files.length > MAX_INBOX_FILES + 1 || files.some(file => inboxFileBytes(file) < 1 || inboxFileBytes(file) > MAX_INBOX_FILE_BYTES)
        || files.reduce((sum, file) => sum + inboxFileBytes(file), 0) > MAX_INBOX_FILES_TOTAL_BYTES) {
        throw new Error("attachments exceed the upload size limit");
      }
      const filePaths = paths(files, batch);
      const created: string[] = [];
      if (!filePaths.length) return { filePaths, created };
      try {
        await withPrivateDirectory(root, [...parts, path.basename(path.dirname(filePaths[0]!))], async folder => {
          for (const [index, file] of files.entries()) {
            const name = path.basename(filePaths[index]!);
            const expected = file.stored?.sha256 ?? crypto.createHash("sha256").update(file.data).digest("hex");
            let fd: number;
            try { fd = folder.open(name, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
              const existing = folder.open(name, fs.constants.O_RDONLY);
              try {
                const identity = fs.fstatSync(existing);
                if (await digestFile(existing, inboxFileBytes(file)) !== expected) throw new InboxFileConflictError("attachment request already holds different contents");
                folder.verify();
                verifyFile(folder, name, identity);
              } finally { fs.closeSync(existing); }
              continue;
            }
            created.push(filePaths[index]!);
            identities.set(filePaths[index]!, fs.fstatSync(fd));
            try {
              fs.fchmodSync(fd, 0o600);
              if (file.stored) {
                const stored = file.stored;
                if (!/^[a-f0-9]{32}$/.test(stored.id) || stored.path !== statePath("composer-uploads", stored.id, "body")) {
                  throw new Error("invalid attachment source");
                }
                await withPrivateDirectory(root, ["composer-uploads", stored.id], async source => {
                  const input = source.open("body", fs.constants.O_RDONLY);
                  try {
                    const identity = fs.fstatSync(input);
                    if (await digestFile(input, stored.bytes, async bytes => { await writeChunk(fd, bytes); folder.verify(); source.verify(); }) !== expected) {
                      throw new Error("attachment upload changed before staging");
                    }
                    verifyFile(source, "body", identity);
                  } finally { fs.closeSync(input); }
                });
              } else { await writeChunk(fd, file.data); }
              folder.verify();
              verifyFile(folder, name, fs.fstatSync(fd));
            } finally { fs.closeSync(fd); }
          }
        });
        return { filePaths, created };
      } catch (error) { await removeCreated(created); throw error; }
    },
    async settle(staged, outcome) { if (attachmentsAreOrphaned(outcome)) await removeCreated(staged.created); },
  };
}

function verifyFile(directory: Directory, name: string, identity: Identity): void {
  const fd = directory.open(name, fs.constants.O_RDONLY);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !same(stat, identity)) throw new Error("attachment changed during staging");
  }
  finally { fs.closeSync(fd); }
}
