import { describe, expect, it } from "vitest";

import {
  parseContentFolder,
  parseStudioMcpBatPath,
  redactHomePath,
  resolveStudioMcpHelper,
  type StudioMcpHelperProbe,
} from "./studioMcpHelper.js";

const LOCAL_APP_DATA = "C:\\Users\\tester\\AppData\\Local";
const BAT_PATH = `${LOCAL_APP_DATA}\\Roblox\\mcp.bat`;
const VERSIONS = `${LOCAL_APP_DATA}\\Roblox\\Versions`;

function probe(overrides: Partial<StudioMcpHelperProbe> = {}): StudioMcpHelperProbe {
  return {
    exists: async () => false,
    readText: async () => null,
    listDirectory: async () => [],
    modifiedTime: async () => null,
    queryContentFolder: async () => null,
    ...overrides,
  };
}

const environment = { localAppData: LOCAL_APP_DATA, systemRoot: "C:\\Windows" };

describe("parseStudioMcpBatPath", () => {
  it("reads the first if-exist path", () => {
    const bat = `@echo off\r\nif exist "${VERSIONS}\\version-abc\\content\\/..\\StudioMCP.exe" start "" "%1"\r\n`;
    expect(parseStudioMcpBatPath(bat)).toBe(`${VERSIONS}\\version-abc\\StudioMCP.exe`);
  });

  it("returns null for a bat with no path", () => {
    expect(parseStudioMcpBatPath("@echo off")).toBeNull();
  });
});

describe("parseContentFolder", () => {
  it("reads the registry value", () => {
    const output =
      "\r\nHKEY_CURRENT_USER\\Software\\Roblox\\RobloxStudio\r\n    ContentFolder    REG_SZ    C:\\Roblox\\Versions\\version-1\\content\r\n";
    expect(parseContentFolder(output)).toBe("C:\\Roblox\\Versions\\version-1\\content");
  });

  it("returns null when the value is absent", () => {
    expect(parseContentFolder("no value here")).toBeNull();
  });
});

describe("resolveStudioMcpHelper", () => {
  it("uses the executable named in mcp.bat", async () => {
    const exe = `${VERSIONS}\\version-abc\\StudioMCP.exe`;
    const helper = await resolveStudioMcpHelper(
      "win32",
      environment,
      probe({
        readText: async (path) => (path === BAT_PATH ? `if exist "${exe}" start` : null),
        exists: async (path) => path === exe,
      }),
    );
    expect(helper.source).toBe("bat_path");
    expect(helper.command).toEqual([exe]);
  });

  it("falls back to the registry content folder", async () => {
    const exe = `${VERSIONS}\\version-reg\\StudioMCP.exe`;
    const helper = await resolveStudioMcpHelper(
      "win32",
      environment,
      probe({
        readText: async (path) =>
          path === BAT_PATH ? 'if exist "C:\\stale\\StudioMCP.exe"' : null,
        queryContentFolder: async () =>
          `    ContentFolder    REG_SZ    ${VERSIONS}\\version-reg\\content`,
        exists: async (path) => path === exe,
      }),
    );
    expect(helper.source).toBe("registry");
    expect(helper.command).toEqual([exe]);
  });

  it("scans version folders and prefers the newest helper", async () => {
    const older = `${VERSIONS}\\version-1\\StudioMCP.exe`;
    const newer = `${VERSIONS}\\version-2\\StudioMCP.exe`;
    const helper = await resolveStudioMcpHelper(
      "win32",
      environment,
      probe({
        readText: async (path) =>
          path === BAT_PATH ? 'if exist "C:\\stale\\StudioMCP.exe"' : null,
        listDirectory: async (path) =>
          path === VERSIONS ? ["version-1", "version-2", "notes"] : [],
        modifiedTime: async (path) => (path === older ? 10 : path === newer ? 20 : null),
      }),
    );
    expect(helper.source).toBe("versions_scan");
    expect(helper.command).toEqual([newer]);
  });

  it("reports a missing helper with the folders it searched", async () => {
    const helper = await resolveStudioMcpHelper(
      "win32",
      environment,
      probe({
        readText: async (path) =>
          path === BAT_PATH ? 'if exist "C:\\stale\\StudioMCP.exe"' : null,
      }),
    );
    expect(helper.source).toBe("missing");
    expect(helper.command).toEqual([]);
    expect(helper.searched?.length).toBeGreaterThan(0);
    expect(helper.searched?.join(" ")).toContain("StudioMCP.exe");
  });

  it("redacts home folders from reported paths", () => {
    expect(redactHomePath("C:\\Users\\tester\\AppData\\Roblox", "C:\\Users\\tester")).toBe(
      "~\\AppData\\Roblox",
    );
    expect(redactHomePath("C:\\stale\\StudioMCP.exe", "C:\\Users\\tester")).toBe(
      "C:\\stale\\StudioMCP.exe",
    );
  });

  it("does not treat a machine without Studio as a setup failure", async () => {
    const helper = await resolveStudioMcpHelper("win32", environment, probe());
    expect(helper.source).toBeNull();
    expect(helper.installPath).toBe(BAT_PATH);
  });

  it("uses the platform command on non-Windows systems", async () => {
    const helper = await resolveStudioMcpHelper("darwin", {}, probe());
    expect(helper.command).toEqual(["/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP"]);
    expect(helper.source).toBeNull();
  });
});
