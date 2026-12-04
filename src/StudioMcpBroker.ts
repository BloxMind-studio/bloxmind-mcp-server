import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { access } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  CallToolResultSchema,
  isInitializeRequest,
  ListToolsRequestSchema,
  type Tool,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { resolveStudioMcpHelper, type StudioMcpHelper } from "./studioMcpHelper.js";
import type { StudioMcpStatus } from "./types/studio.js";
import { ensureFolder } from "./workspaceFolders.js";

/**
 * Standalone Roblox Studio MCP broker.
 *
 * Derived from `bloxmind-desktop/electron/services/StudioMcpBroker.ts`, which is
 * the canonical implementation. Keep the security guards identical on both
 * sides: per-launch bearer token, loopback-only bind, DNS-rebinding Host check,
 * request-size cap and session cap.
 *
 * The desktop keeps its Effect-based layer; this package exposes the same
 * runtime with plain promises so it can run as a standalone CLI host.
 */

const LOOPBACK = "127.0.0.1";
/** Request bodies are JSON-RPC; scripted Studio tools can carry large sources. */
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
/** Bound the sessions a misbehaving local client can open. */
const MAX_SESSIONS = 32;
const STDERR_TAIL_LENGTH = 300;

export class StudioMcpBrokerError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "StudioMcpBrokerError";
  }
}

/** Studio's MCP helper isn't installed where Studio puts it. */
export class StudioMcpNotInstalledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioMcpNotInstalledError";
  }
}

/**
 * Studio has set up MCP (its mcp.bat is there) but StudioMCP.exe isn't anywhere we know of, as
 * after an update that hasn't finished. The message names the folders searched.
 */
export class StudioMcpHelperMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioMcpHelperMissingError";
  }
}

/** The helper started but the MCP connection failed. Carries its stderr and exit status. */
export class StudioMcpConnectError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "StudioMcpConnectError";
  }
}

export type StudioMcpStartFailureReason = "not_installed" | "helper_missing" | "closed";

export class StudioMcpStartFailure extends Error {
  constructor(
    readonly reason: StudioMcpStartFailureReason,
    cause?: unknown,
  ) {
    super(`Studio MCP start failed (${reason})`, { cause });
    this.name = "StudioMcpStartFailure";
  }
}

export function classifyStudioMcpStartFailure(cause: unknown): StudioMcpStartFailureReason {
  if (cause instanceof StudioMcpNotInstalledError) return "not_installed";
  if (cause instanceof StudioMcpHelperMissingError) return "helper_missing";
  // A spawn ENOENT means the helper command itself doesn't exist.
  if (cause !== null && typeof cause === "object" && "code" in cause && cause.code === "ENOENT") {
    return "not_installed";
  }
  return "closed";
}

/** Says what to do about a missing helper, and where it was looked for. */
export function describeMissingHelper(searched: readonly string[]): string {
  const where = searched.length > 0 ? ` Searched: ${searched.join("; ")}` : "";
  return `Roblox Studio's MCP helper (StudioMCP.exe) is missing. Open Roblox Studio once so it installs its MCP helper, or update Studio.${where}`;
}

export interface StudioMcpBrokerInfo {
  url: string;
  /**
   * The raw bearer token. Kept for callers that build their own header; the
   * ready-made `headers` entry is preferred.
   */
  token: string;
  /**
   * The bearer token every request must carry. Loopback alone is not a
   * boundary: any local process, and any web page that can reach
   * 127.0.0.1, could otherwise drive the user's open Studio session.
   */
  headers: Record<string, string>;
}

export interface StudioMcpUpstream {
  callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
  close(): Promise<void>;
  listTools(): Promise<{ tools: Tool[] }>;
  onToolsChanged(listener: () => void): void;
  /** Called when the upstream connection closes on its own. */
  onClose?(listener: () => void): void;
  /** Resolves once the upstream can serve requests. The broker refuses new sessions until then. */
  ready?(): Promise<unknown>;
  status?(): StudioMcpStatus;
}

export interface StudioMcpBrokerService {
  readonly info: StudioMcpBrokerInfo;
  readonly callTool: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;
  readonly listTools: () => Promise<Tool[]>;
  readonly status: () => StudioMcpStatus;
}

interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/** Keeps the helper's exit status, which the SDK drops, so start failures can report it. */
class ObservedStdioClientTransport extends StdioClientTransport {
  exit: ProcessExit | undefined;

  override async start(): Promise<void> {
    await super.start();
    const child = (this as unknown as { _process?: import("node:child_process").ChildProcess })
      ._process;
    child?.once("exit", (code, signal) => {
      this.exit = { code, signal };
    });
  }
}

function truncateStderr(stderr: string): string {
  return stderr.trim().replace(/\s+/g, " ");
}

export function describeConnectFailure(
  cause: unknown,
  exit: ProcessExit | undefined,
  stderr: string,
  helperSource: StudioMcpHelper["source"] = null,
): string {
  const details: string[] = [];
  // Which way the Windows helper was found. Never a path, since this goes into error reports.
  if (helperSource) details.push(`helper_source: ${helperSource}`);
  if (exit?.code != null) details.push(`exit code ${exit.code}`);
  if (exit?.signal) details.push(`signal ${exit.signal}`);
  const trimmed = truncateStderr(stderr);
  if (trimmed) details.push(`stderr: ${trimmed}`);
  const message = cause instanceof Error ? cause.message : String(cause);
  return details.length > 0 ? `${message} (${details.join(", ")})` : message;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** The MCP SDK client speaking stdio to Studio's own helper process. */
export class SdkStudioMcpUpstream implements StudioMcpUpstream {
  private readonly client = new Client(
    { name: "BloxMind-studio-broker", version: "1.0.0" },
    { capabilities: {} },
  );

  private constructor() {}

  static async connect(helper: StudioMcpHelper, cwd: string): Promise<SdkStudioMcpUpstream> {
    const { installPath, source } = helper;
    if (source === "missing") {
      throw new StudioMcpHelperMissingError(describeMissingHelper(helper.searched ?? []));
    }
    const [executable, ...args] = helper.command;
    if (!executable) throw new Error("Studio MCP command is empty");
    if (installPath && !(await exists(installPath))) {
      throw new StudioMcpNotInstalledError(`Studio MCP helper not found at ${installPath}`);
    }
    if (source) process.stderr.write(`[studio-mcp] starting helper source=${source}\n`);

    // Spawned directly, not through a shell, so paths with spaces need no quoting.
    const transport = new ObservedStdioClientTransport({
      command: executable,
      args,
      cwd,
      stderr: "pipe",
    });
    let stderrTail = "";
    transport.stderr?.on("data", (chunk: Buffer | string) => {
      const message = chunk.toString().trimEnd();
      if (!message) return;
      process.stderr.write(`[studio-mcp] ${message}\n`);
      stderrTail = `${stderrTail}\n${message}`.slice(-STDERR_TAIL_LENGTH);
    });

    const upstream = new SdkStudioMcpUpstream();
    try {
      await upstream.client.connect(transport);
    } catch (cause) {
      await transport.close().catch(() => undefined);
      if (classifyStudioMcpStartFailure(cause) === "not_installed") throw cause;
      throw new StudioMcpConnectError(
        describeConnectFailure(cause, transport.exit, stderrTail, source),
        cause,
      );
    }
    return upstream;
  }

  onClose(listener: () => void): void {
    this.client.onclose = listener;
  }

  onToolsChanged(listener: () => void): void {
    this.client.setNotificationHandler(ToolListChangedNotificationSchema, listener);
  }

  async listTools() {
    return this.client.listTools();
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    const startedAt = performance.now();
    process.stderr.write(`[studio-mcp] call ${name}\n`);
    const result = await this.client.callTool({ name, arguments: args }, CallToolResultSchema);
    const parsed = CallToolResultSchema.parse(result);
    const summary = summarizeToolResult(name, parsed);
    process.stderr.write(
      `[studio-mcp] result ${name} ${Math.round(performance.now() - startedAt)}ms${summary}\n`,
    );
    return parsed;
  }

  async close() {
    await this.client.close();
  }
}

function summarizeToolResult(name: string, result: CallToolResult): string {
  if (name !== "list_roblox_studios") return result.isError ? " error=true" : "";
  const text = result.content.find(
    (part): part is Extract<(typeof result.content)[number], { type: "text" }> =>
      part.type === "text",
  )?.text;
  if (!text) return ` error=${result.isError === true} studios=unknown`;
  try {
    const value = JSON.parse(text) as { studios?: unknown[] };
    return ` error=${result.isError === true} studios=${Array.isArray(value.studios) ? value.studios.length : "unknown"}`;
  } catch {
    return ` error=${result.isError === true} studios=unparseable`;
  }
}

interface StudioMcpConnectionOptions {
  /** Least time between on-demand reconnects once the startup attempts are over. */
  reconnectIntervalMs?: number;
  now?: () => number;
}

/**
 * The broker's single upstream. It connects to Studio's MCP helper, reconnects on demand if
 * the helper closes or never started, and tracks a status the host can show.
 */
export class StudioMcpConnection implements StudioMcpUpstream {
  private current: StudioMcpUpstream | undefined;
  private pending: Promise<StudioMcpUpstream> | undefined;
  private state: StudioMcpStatus["state"] = "starting";
  private startupFinished = false;
  private closed = false;
  private lastAttemptAt = Number.NEGATIVE_INFINITY;
  private lastError: unknown = new Error("Studio MCP is still starting");
  private readonly toolsListeners = new Set<() => void>();
  private readonly reconnectIntervalMs: number;
  private readonly now: () => number;

  constructor(
    private readonly connectUpstream: () => Promise<StudioMcpUpstream>,
    options: StudioMcpConnectionOptions = {},
  ) {
    this.reconnectIntervalMs = options.reconnectIntervalMs ?? 5_000;
    this.now = options.now ?? Date.now;
  }

  status(): StudioMcpStatus {
    return { state: this.state };
  }

  /** Makes one connection attempt, shared by everyone who asks while it runs. */
  attempt(): Promise<StudioMcpUpstream> {
    if (this.current) return Promise.resolve(this.current);
    if (this.pending) return this.pending;
    this.lastAttemptAt = this.now();
    const pending = this.connectUpstream().then(
      async (upstream) => {
        if (this.closed) {
          await upstream.close();
          throw new Error("Studio MCP connection closed");
        }
        this.current = upstream;
        this.state = "connected";
        upstream.onToolsChanged(() => {
          for (const listener of this.toolsListeners) listener();
        });
        upstream.onClose?.(() => {
          if (this.current !== upstream) return;
          this.current = undefined;
          this.lastError = new Error("Studio MCP helper closed");
          if (this.startupFinished) this.state = "unavailable";
        });
        return upstream;
      },
      (cause: unknown) => {
        this.lastError = cause;
        if (this.startupFinished) this.state = stateForFailure(cause);
        throw cause;
      },
    );
    this.pending = pending;
    pending
      .finally(() => {
        if (this.pending === pending) this.pending = undefined;
      })
      .catch(() => undefined);
    return pending;
  }

  /** Records how the startup attempts ended. Later requests reconnect on demand. */
  finishStartup(failure: StudioMcpStartFailure | null): void {
    this.startupFinished = true;
    if (failure) this.state = stateForFailure(failure.cause);
    else if (this.current) this.state = "connected";
  }

  /**
   * Returns a connected upstream, or fails fast. While the startup retries run, requests join
   * an attempt in flight instead of starting their own. After that, requests reconnect at most
   * once per interval so a polling client can't spawn a helper on every call.
   */
  async ready(): Promise<StudioMcpUpstream> {
    if (this.current) return this.current;
    if (this.pending) return this.pending;
    if (this.closed || !this.startupFinished) throw this.lastError;
    if (this.now() - this.lastAttemptAt < this.reconnectIntervalMs) throw this.lastError;
    return this.attempt();
  }

  onToolsChanged(listener: () => void): void {
    this.toolsListeners.add(listener);
  }

  async listTools() {
    return (await this.ready()).listTools();
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    return (await this.ready()).callTool(name, args);
  }

  async close(): Promise<void> {
    this.closed = true;
    const current = this.current;
    this.current = undefined;
    await current?.close();
  }
}

function stateForFailure(cause: unknown): StudioMcpStatus["state"] {
  const reason = classifyStudioMcpStartFailure(cause);
  // Keep a helper Studio set up but hasn't finished starting distinct from one that stopped, so
  // the setup screen can tell someone to open Studio rather than reinstall it.
  return reason === "closed" ? "unavailable" : reason;
}

class RequestTooLargeError extends Error {}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > MAX_REQUEST_BYTES) {
      // Keep draining so the 413 response can be written, but never buffer more than the cap.
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    if (!tooLarge) chunks.push(buffer);
  }
  if (tooLarge) throw new RequestTooLargeError("Request body too large");
  return chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function hasValidToken(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const given = Buffer.from(provided, "utf8");
  const wanted = Buffer.from(expected, "utf8");
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

function reject(res: ServerResponse, statusCode: number, message: string) {
  res.writeHead(statusCode, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32_000, message }, id: null }));
}

const OPEN_BLENDER_TOOL: Tool = {
  name: "bloxmind_open_blender",
  description:
    "Open the Blender installed by BloxMind so its 3D tools can be used. Call this when Blender isn't running and a 3D task needs it.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

export interface StudioMcpBrokerResource extends StudioMcpBrokerService {
  close(): Promise<void>;
}

export interface StartStudioMcpBrokerOptions {
  /** Fixed bearer token. Defaults to a fresh per-launch credential. */
  token?: string;
  /** Opens the Blender installed by the host app, exposed to the agent as a tool. */
  openBlender?: () => Promise<void>;
}

export async function startStudioMcpBroker(
  upstream: StudioMcpUpstream,
  options: StartStudioMcpBrokerOptions = {},
): Promise<StudioMcpBrokerResource> {
  process.stderr.write("[studio-mcp] broker starting\n");
  // Per-launch credential. Loopback alone is not a security boundary, so every
  // request must carry it.
  const token = options.token ?? randomBytes(32).toString("base64url");
  const sessions = new Map<string, { server: Server; transport: StreamableHTTPServerTransport }>();

  function makeSession() {
    const server = new Server(
      { name: "BloxMind-studio-broker", version: "1.0.0" },
      { capabilities: { tools: { listChanged: true } } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const listed = await upstream.listTools();
      return {
        tools: options.openBlender ? [...listed.tools, OPEN_BLENDER_TOOL] : listed.tools,
      };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      if (request.params.name === OPEN_BLENDER_TOOL.name && options.openBlender) {
        try {
          await options.openBlender();
          return { content: [{ type: "text" as const, text: "Blender is opening." }] };
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: error instanceof Error ? error.message : "Blender couldn't be opened",
              },
            ],
          };
        }
      }
      return upstream.callTool(request.params.name, request.params.arguments ?? {});
    });
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (sessionId): void => {
        sessions.set(sessionId, { server, transport });
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    return { server, transport };
  }

  upstream.onToolsChanged(() => {
    for (const { server } of sessions.values()) void server.sendToolListChanged();
  });

  let boundPort = 0;
  const httpServer = createServer(async (req, res) => {
    try {
      // DNS-rebinding guard: only the loopback origin the broker advertised
      // is a valid Host. A browser pointed at an attacker-controlled domain
      // that resolves to 127.0.0.1 sends that domain as Host and is rejected.
      const host = req.headers.host?.toLowerCase();
      if (
        host !== `${LOOPBACK}:${boundPort}` &&
        host !== `localhost:${boundPort}` &&
        host !== `[::1]:${boundPort}`
      ) {
        return reject(res, 403, "Forbidden host");
      }
      if (req.url !== "/mcp") return reject(res, 404, "Not found");
      if (!hasValidToken(req.headers.authorization, `Bearer ${token}`)) {
        res.setHeader("www-authenticate", "Bearer");
        return reject(res, 401, "Unauthorized");
      }
      const sessionId = req.headers["mcp-session-id"];
      let session = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
      let body: unknown;
      if (req.method === "POST") body = await readJson(req);

      if (!session && req.method === "POST" && isInitializeRequest(body)) {
        if (sessions.size >= MAX_SESSIONS) {
          return reject(res, 503, "Too many MCP sessions");
        }
        try {
          await upstream.ready?.();
        } catch {
          return reject(res, 503, "Roblox Studio MCP is not available");
        }
        session = makeSession();
        await session.server.connect(session.transport);
      }
      if (!session) return reject(res, 400, "A valid MCP session is required");
      await session.transport.handleRequest(req, res, body);
    } catch (cause) {
      if (!res.headersSent) {
        reject(
          res,
          cause instanceof RequestTooLargeError ? 413 : 500,
          cause instanceof RequestTooLargeError
            ? "Request body too large"
            : "MCP broker request failed",
        );
      }
    }
  });

  await new Promise<void>((resolve, rejectListen) => {
    httpServer.once("error", rejectListen);
    httpServer.listen(0, LOOPBACK, () => resolve());
  });
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("Broker did not bind a TCP port");
  boundPort = address.port;

  process.stderr.write(`[studio-mcp] broker listening on ${LOOPBACK}:${address.port}\n`);
  return {
    info: {
      url: `http://${LOOPBACK}:${address.port}/mcp`,
      token,
      headers: { Authorization: `Bearer ${token}` },
    },
    callTool: (name, args) => upstream.callTool(name, args),
    listTools: async () => (await upstream.listTools()).tools,
    status: () => upstream.status?.() ?? { state: "connected" },
    close: async () => {
      for (const { server } of sessions.values()) await server.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await upstream.close();
    },
  };
}

export interface StudioMcpBrokerOptions {
  workspace: string;
  platform?: NodeJS.Platform;
  localAppData?: string;
  comSpec?: string;
  systemRoot?: string;
}

/**
 * Builds the broker plus a connection to Studio's helper. Used by the CLI entry
 * point; hosts that manage their own lifecycle can call
 * {@link startStudioMcpBroker} directly.
 */
export async function createStudioMcpBroker(
  options: StudioMcpBrokerOptions,
): Promise<{ broker: StudioMcpBrokerResource; connection: StudioMcpConnection }> {
  const movedAside = await ensureFolder(options.workspace, options.workspace);
  if (movedAside) {
    process.stderr.write(`[workspace] Moved a file in the way to ${movedAside}\n`);
  }
  const environment = {
    localAppData: options.localAppData,
    comSpec: options.comSpec,
    systemRoot: options.systemRoot,
  };
  // Found again on every attempt, so a Studio update between attempts is picked up.
  const connection = new StudioMcpConnection(async () =>
    SdkStudioMcpUpstream.connect(
      await resolveStudioMcpHelper(options.platform ?? process.platform, environment),
      options.workspace,
    ),
  );
  const broker = await startStudioMcpBroker(connection);
  return { broker, connection };
}
