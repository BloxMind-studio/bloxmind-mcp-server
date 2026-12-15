import { request as httpRequest } from "node:http";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";

import {
  type StudioMcpBrokerResource,
  type StudioMcpUpstream,
  startStudioMcpBroker,
} from "./StudioMcpBroker.js";

const brokers: StudioMcpBrokerResource[] = [];

afterEach(async () => {
  await Promise.all(brokers.splice(0).map((broker) => broker.close()));
});

const DEMO_TOOL: Tool = {
  name: "execute_luau",
  description: "Runs Luau in Studio",
  inputSchema: { type: "object", properties: {} },
};

function fakeUpstream(overrides: Partial<StudioMcpUpstream> = {}): StudioMcpUpstream {
  return {
    callTool: async (name) => ({ content: [{ type: "text", text: `called ${name}` }] }),
    close: async () => {},
    listTools: async () => ({ tools: [DEMO_TOOL] }),
    onToolsChanged: () => {},
    ready: async () => {},
    status: () => ({ state: "connected" }),
    ...overrides,
  };
}

async function startBroker(
  upstream: StudioMcpUpstream = fakeUpstream(),
  options: {
    token?: string;
    openBlender?: () => Promise<void>;
    toolCallTimeoutMs?: number;
  } = {},
): Promise<{ broker: StudioMcpBrokerResource; port: number }> {
  const broker = await startStudioMcpBroker(upstream, options);
  brokers.push(broker);
  return { broker, port: Number(new URL(broker.info.url).port) };
}

interface Response {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function request(
  port: number,
  options: {
    method?: string;
    path?: string;
    headers?: Record<string, string | number>;
    body?: string;
  } = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        method: options.method ?? "POST",
        path: options.path ?? "/mcp",
        headers: options.headers,
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  },
});

function post(
  port: number,
  body: string,
  headers: Record<string, string | number> = {},
): Promise<Response> {
  return request(port, {
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "content-length": Buffer.byteLength(body),
      ...headers,
    },
    body,
  });
}

describe("security guards", () => {
  it("rejects a request with no token", async () => {
    const { port } = await startBroker();
    expect((await post(port, INITIALIZE)).status).toBe(401);
  });

  it("rejects a wrong token", async () => {
    const { port } = await startBroker();
    const res = await post(port, INITIALIZE, { authorization: "Bearer nope" });
    expect(res.status).toBe(401);
  });

  it("rejects a spoofed Host header even with a valid token", async () => {
    const { broker, port } = await startBroker();
    const res = await post(port, INITIALIZE, {
      authorization: broker.info.headers.Authorization,
      host: "attacker.example",
    });
    expect(res.status).toBe(403);
    expect(res.body).toMatch(/Forbidden host/);
  });

  it("only serves /mcp", async () => {
    const { broker, port } = await startBroker();
    const res = await request(port, {
      path: "/other",
      headers: { authorization: broker.info.headers.Authorization },
    });
    expect(res.status).toBe(404);
  });

  it("rejects an oversized request body with 413", async () => {
    const { broker, port } = await startBroker();
    const res = await post(port, "x".repeat(4_500_000), {
      authorization: broker.info.headers.Authorization,
    });
    expect(res.status).toBe(413);
  }, 20_000);
});

describe("MCP protocol", () => {
  it("initializes a session and lists upstream tools", async () => {
    const { broker, port } = await startBroker();
    const auth = broker.info.headers.Authorization;

    const init = await post(port, INITIALIZE, { authorization: auth });
    expect(init.status).toBe(200);
    const sessionId = init.headers["mcp-session-id"];
    expect(typeof sessionId).toBe("string");
    expect(init.body).toContain("BloxMind-studio-broker");

    const list = await post(
      port,
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      { authorization: auth, "mcp-session-id": String(sessionId) },
    );
    expect(list.status).toBe(200);
    expect(list.body).toContain("execute_luau");
  });

  it("requires a session for non-initialize calls", async () => {
    const { broker, port } = await startBroker();
    const res = await post(
      port,
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      { authorization: broker.info.headers.Authorization },
    );
    expect(res.status).toBe(400);
  });

  it("advertises the Blender tool only when the host provides it", async () => {
    const { broker, port } = await startBroker(fakeUpstream(), {
      openBlender: async () => {},
    });
    const auth = broker.info.headers.Authorization;
    const init = await post(port, INITIALIZE, { authorization: auth });
    const list = await post(
      port,
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      { authorization: auth, "mcp-session-id": String(init.headers["mcp-session-id"]) },
    );
    expect(list.body).toContain("bloxmind_open_blender");
  });

  it("refuses new sessions while Studio is unavailable", async () => {
    const upstream = fakeUpstream({
      ready: async () => {
        throw new Error("Studio is not running");
      },
    });
    const { broker, port } = await startBroker(upstream);
    const res = await post(port, INITIALIZE, {
      authorization: broker.info.headers.Authorization,
    });
    expect(res.status).toBe(503);
  });

  it("caps concurrent sessions", async () => {
    const { broker, port } = await startBroker();
    const auth = broker.info.headers.Authorization;
    for (let index = 0; index < 32; index += 1) {
      const res = await post(port, INITIALIZE, { authorization: auth });
      expect(res.status).toBe(200);
    }
    const overflow = await post(port, INITIALIZE, { authorization: auth });
    expect(overflow.status).toBe(503);
    expect(overflow.body).toMatch(/Too many MCP sessions/);
  }, 30_000);
});

describe("info", () => {
  it("exposes the same bearer token in token and headers form", async () => {
    const { broker } = await startBroker();
    expect(broker.info.headers.Authorization).toBe(`Bearer ${broker.info.token}`);
    expect(broker.info.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(broker.info.url).not.toContain(broker.info.token);
  });
});

async function connectClient(broker: StudioMcpBrokerResource): Promise<Client> {
  const client = new Client({ name: "deadline-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(broker.info.url), {
    requestInit: { headers: broker.info.headers },
  });
  await client.connect(transport);
  return client;
}

/** Waits for a condition a tool call changes from another task. */
async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** An upstream call that never answers until it is aborted, like Studio on a lost connection. */
function hangingUpstream(onSignal: (signal: AbortSignal | undefined) => void): StudioMcpUpstream {
  return fakeUpstream({
    callTool: (_name, _args, options) => {
      onSignal(options?.signal);
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    },
  });
}

describe("tool call deadlines and cancellation", () => {
  it("cancels a tool call that outlives its deadline and reports it", async () => {
    let upstreamSignal: AbortSignal | undefined;
    const { broker } = await startBroker(
      hangingUpstream((signal) => {
        upstreamSignal = signal;
      }),
      { toolCallTimeoutMs: 100 },
    );
    const client = await connectClient(broker);

    const started = Date.now();
    const result = await client.callTool({ name: "execute_luau", arguments: {} });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/did not finish within 0 seconds/);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(upstreamSignal?.aborted).toBe(true);
  }, 15_000);

  it("aborts the upstream call when the client cancels", async () => {
    let upstreamSignal: AbortSignal | undefined;
    const { broker } = await startBroker(
      hangingUpstream((signal) => {
        upstreamSignal = signal;
      }),
      { toolCallTimeoutMs: 60_000 },
    );
    const client = await connectClient(broker);

    const controller = new AbortController();
    const pending = client.callTool({ name: "execute_luau", arguments: {} }, undefined, {
      signal: controller.signal,
    });
    await waitFor(() => upstreamSignal !== undefined);
    controller.abort();
    // The client's request is abandoned; what matters is that the helper call stops too.
    await pending.catch(() => undefined);
    await waitFor(() => upstreamSignal?.aborted === true);
  }, 15_000);

  it("cancels in-flight calls and drops connections when the broker closes", async () => {
    let upstreamSignal: AbortSignal | undefined;
    const { broker } = await startBroker(
      hangingUpstream((signal) => {
        upstreamSignal = signal;
      }),
      { toolCallTimeoutMs: 60_000 },
    );
    const client = await connectClient(broker);

    const pending = client.callTool({ name: "execute_luau", arguments: {} }).catch(() => undefined);
    await waitFor(() => upstreamSignal !== undefined);

    const started = Date.now();
    await broker.close();

    expect(upstreamSignal?.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
    // The client request was cut off; it may reject or simply never complete.
    void pending;
    await expect(fetch(broker.info.url)).rejects.toThrow();
    await client.close().catch(() => undefined);
  }, 15_000);
});
