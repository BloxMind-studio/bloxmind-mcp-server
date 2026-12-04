#!/usr/bin/env node
/**
 * `bloxmind-mcp` — executable wrapper around the standalone Studio MCP broker.
 *
 * Started by `pnpm dev`, `pnpm start`, or as an installed bin. All startup logic
 * lives in `index.ts` so it can be tested without a process-level entry check.
 */

import { log, start } from "./index.js";

async function main(): Promise<void> {
  const printTools = process.argv.includes("--print-tools");
  const broker = await start({ handshake: !printTools });

  if (printTools) {
    const tools = await broker.listTools().catch((error: unknown) => {
      log(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
      return [];
    });
    console.log(JSON.stringify({ tools: tools.map((tool) => tool.name) }, null, 2));
    await broker.close();
    return;
  }

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    log(`received ${signal}; shutting down`);
    await broker.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  log(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
