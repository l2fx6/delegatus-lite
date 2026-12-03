/* Telegram is not part of this build. A launch profile recorded with the
   `telegram` MCP server by an earlier install still starts: the server is
   left out of the run and its connector token never reaches the child. */

/** The connector token variable an earlier install handed to its children. */
const TELEGRAM_CONNECTOR_TOKEN_ENV = "LLV_TELEGRAM_MCP_TOKEN";

export const TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH = "telegram MCP grant was revoked before launch";
export const TELEGRAM_SEAT_INACTIVE_BEFORE_LAUNCH = "telegram MCP orchestrator seat is no longer active";
/** The one line a relaunched agent reads when its run starts without the tool. */
export const TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE = "The Telegram tool is unavailable in this run because Telegram is not part of this Delegatus build.";

export interface TelegramLaunchGrant {
  env: NodeJS.ProcessEnv;
  /** The servers this run materializes. The durable grant is never edited
      here. */
  mcpServers: string[] | undefined;
  /** A granted launch that goes on without the tool; the agent is told. */
  unavailable: boolean;
}

/**
 * The servers and environment a host starts with. A revoked grant still
 * refuses the launch through `validateGrant`; a granted `telegram` server is
 * dropped from the run and the agent is told in one line.
 */
export async function resolveTelegramLaunchGrant(
  environment: NodeJS.ProcessEnv,
  mcpServers: readonly string[] | undefined,
  options: { validateGrant?: () => void } = {},
): Promise<TelegramLaunchGrant> {
  const env = { ...environment };
  delete env[TELEGRAM_CONNECTOR_TOKEN_ENV];
  const servers = mcpServers ? [...mcpServers] : undefined;
  if (!servers?.includes("telegram")) return { env, mcpServers: servers, unavailable: false };
  options.validateGrant?.();
  return { env, mcpServers: servers.filter((name) => name !== "telegram"), unavailable: true };
}
