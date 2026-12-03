import fs from "node:fs";
import path from "node:path";

/** Fork seam: no static dependency on fork source or its release artifact. */
export async function optionalTelegramCommands() {
  if (process.env.LLV_TELEGRAM_COMMANDS === "0") return null;
  const entry = [".", "../.."].flatMap(root => ["dist/telegram/commands.mjs", "src/fork/telegram/commandHook.ts"]
    .map(file => path.resolve(process.cwd(), root, file))).find(file => fs.existsSync(file));
  return entry ? import(/* webpackIgnore: true */ entry).catch(() => null) : null;
}
