/**
 * Standalone BloxMind Studio MCP broker — library entrypoint.
 *
 * Importing this module starts nothing. `bloxmind-mcp` (see `cli.ts`) is the
 * executable wrapper that starts the broker and prints the handshake.
 */

export const MCP_SERVER_VERSION = "0.9.97";

export type {
  StartStudioMcpBrokerOptions,
  StudioMcpBrokerInfo,
  StudioMcpBrokerOptions,
  StudioMcpBrokerResource,
  StudioMcpBrokerService,
  StudioMcpStartFailureReason,
  StudioMcpUpstream,
} from "./StudioMcpBroker.js";
export {
  classifyStudioMcpStartFailure,
  createStudioMcpBroker,
  describeConnectFailure,
  describeMissingHelper,
  SdkStudioMcpUpstream,
  StudioMcpBrokerError,
  StudioMcpConnectError,
  StudioMcpConnection,
  StudioMcpHelperMissingError,
  StudioMcpNotInstalledError,
  StudioMcpStartFailure,
  startStudioMcpBroker,
} from "./StudioMcpBroker.js";
export type {
  StudioMcpHelper,
  StudioMcpHelperProbe,
  StudioMcpHelperSource,
} from "./studioMcpHelper.js";
export {
  parseContentFolder,
  parseStudioMcpBatPath,
  redactHomePath,
  resolveStudioMcpHelper,
} from "./studioMcpHelper.js";
export type { StudioMcpStatus } from "./types/studio.js";
export { ensureFolder, workspaceFailureReason } from "./workspaceFolders.js";

import { homedir } from "node:os";
import { join } from "node:path";

import {
  classifyStudioMcpStartFailure,
  createStudioMcpBroker,
  type StudioMcpBrokerResource,
  type StudioMcpConnection,
  StudioMcpStartFailure,
} from "./StudioMcpBroker.js";

/** Mirrors the desktop's startup schedule: five attempts over about 30 seconds. */
const STARTUP_ATTEMPTS = 5;
const STARTUP_DELAY_MS = 2_000;

export function log(message: string): void {
  process.stderr.write(`[bloxmind-mcp] ${message}\n`);
}

function workspacePath(): string {
  const configured = (process.env.BLOXMIND_WORKSPACE ?? "").trim();
  return configured || join(homedir(), "BloxMind");
}

/**
 * Connects to Studio's helper, retrying the "helper closed" case which is
 * usually an update or a Studio launch in progress. A missing helper is not
 * retried because trying again won't make it appear.
 */
async function connectToStudio(connection: StudioMcpConnection): Promise<void> {
  let delay = STARTUP_DELAY_MS;
  for (let attempt = 1; attempt <= STARTUP_ATTEMPTS; attempt += 1) {
    try {
      await connection.attempt();
      connection.finishStartup(null);
      log(`connected to Roblox Studio MCP (attempt ${attempt})`);
      return;
    } catch (cause) {
      const reason = classifyStudioMcpStartFailure(cause);
      if (reason !== "closed" || attempt === STARTUP_ATTEMPTS) {
        connection.finishStartup(new StudioMcpStartFailure(reason, cause));
        log(`Studio MCP not available (${reason}); the broker will reconnect on demand`);
        return;
      }
      log(`Studio MCP start attempt ${attempt} failed; retrying in ${delay}ms`);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
      delay *= 2;
    }
  }
}

/**
 * Starts the broker and prints the machine-readable handshake on stdout.
 * Everything else goes to stderr so stdout stays parseable.
 */
export async function start(
  options: { handshake?: boolean } = {},
): Promise<StudioMcpBrokerResource> {
  const { broker, connection } = await createStudioMcpBroker({
    workspace: workspacePath(),
    localAppData: process.env.LOCALAPPDATA,
    comSpec: process.env.ComSpec,
    systemRoot: process.env.SystemRoot,
  });

  // By default the only line written to stdout: host processes parse this to
  // get the URL and the per-launch token. The token is never part of the URL.
  // `--print-tools` suppresses it so its own JSON stays parseable.
  if (options.handshake !== false) {
    console.log(
      JSON.stringify({
        url: broker.info.url,
        token: broker.info.token,
        headers: broker.info.headers,
      }),
    );
  }

  void connectToStudio(connection);
  return broker;
}
