/**
 * Where Roblox Studio's MCP helper lives.
 *
 * This module intentionally contains **no OpenCode configuration**: configuration
 * is owned by the desktop app, which writes the OpenCode 2.x schema. The helper
 * command itself is shared through `@bloxmind/studio-bridge`.
 */
export {
  type StudioMcpWindowsEnvironment,
  studioMcpCommand,
  studioMcpInstallPath,
} from "@bloxmind/studio-bridge";
