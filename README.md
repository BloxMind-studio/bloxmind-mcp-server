# BloxMind MCP Server

`@bloxmind-studio/mcp-server` — a standalone **Roblox Studio MCP broker**.

It exposes Roblox Studio's own MCP helper over a loopback HTTP endpoint, so any
MCP-capable client (OpenCode, a test harness, another host app) can list and call
Studio tools:

```
client ──HTTP──▶ 127.0.0.1:<port>/mcp  ──stdio──▶ StudioMCP.exe ──▶ Roblox Studio
```

This is **not** required for the desktop app, which embeds the same broker in its
Electron main process. Both hosts import **one** implementation,
`@bloxmind/studio-bridge`, which lives in the desktop repository at
`packages/studio-bridge`. This package re-exports it, so there is no second copy
to keep in sync. See `bloxmind-desktop/docs/ARCHITECTURE.md` for the full map.

## Usage

```bash
pnpm build
node dist/cli.js
```

The process prints exactly one machine-readable line on **stdout**:

```json
{"url":"http://127.0.0.1:51234/mcp","token":"…","headers":{"Authorization":"Bearer …"}}
```

Everything else (including Studio helper logs) goes to **stderr**. The token is
never part of the URL.

| Variable | Meaning |
|----------|---------|
| `BLOXMIND_WORKSPACE` | Working directory for the helper process. Defaults to `~/BloxMind`. |
| `BLOXMIND_STUDIO_TOKEN` | Use a fixed bearer token instead of a fresh per-launch one. |
| `LOCALAPPDATA` / `ComSpec` / `SystemRoot` | Override Windows helper discovery inputs (normally inherited). |

`--print-tools` prints the tool names Studio exposes and exits.

## Security guards

The broker is loopback-only, but loopback is not a trust boundary — any local
process, and any web page that can reach `127.0.0.1`, could otherwise drive the
user's open Studio session. It therefore enforces:

- **Per-launch bearer token** on every request (timing-safe comparison).
- **DNS-rebinding guard:** only `127.0.0.1:<port>`, `localhost:<port>` and
  `[::1]:<port>` are accepted as `Host`; anything else is `403`.
- **4 MB request cap** (`413`) and **32 session cap** (`503`).
- Only `POST /mcp`; anything else is `404`.
- New sessions are refused (`503`) until Studio's helper is actually reachable.

## Development

```bash
pnpm install    # requires the bloxmind-desktop checkout beside this one
pnpm dev        # run the broker from source
pnpm build      # compile to dist/
pnpm typecheck
pnpm lint
pnpm test
```

The package builds as ES modules (`moduleResolution: NodeNext`), so relative
imports carry `.js` extensions and `node dist/cli.js` works directly.

## Relationship to the other repositories

| Repo | Role |
|------|------|
| `bloxmind-desktop` | The shipping app; hosts `packages/studio-bridge` (the shared broker) and the OpenCode engine. |
| `bloxmind-mcp-server` | This standalone broker; depends on the shared package. |
| `bloxmind-core-engine` | Optional auth-gated relay to a private OpenCode instance. Unrelated to Studio bridging. |
