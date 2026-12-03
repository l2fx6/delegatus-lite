import { runtimeHostClient } from "@/lib/runtime/client";
import { publishFilesRevision } from "@/lib/runtime/filesRevision";

/** The durable write already succeeded. A notification failure must not make
 * HTTP or MCP callers believe that it failed and submit it again. */
export async function notifyPipelineWrite(getClient = runtimeHostClient): Promise<void> {
  try {
    const client = getClient();
    if (client) await publishFilesRevision(client);
  } catch {
    // Existing reconnect/visibility hydration will read the stored record.
  }
}
