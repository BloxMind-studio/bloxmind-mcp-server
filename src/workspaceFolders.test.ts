import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ensureFolder, type FolderFileSystem, workspaceFailureReason } from "./workspaceFolders.js";

function errorWithCode(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

function fakeFs(overrides: Partial<FolderFileSystem> = {}): FolderFileSystem {
  return {
    mkdir: async () => undefined,
    rename: async () => undefined,
    isDirectory: async () => true,
    ...overrides,
  };
}

describe("ensureFolder", () => {
  it("creates the folder normally", async () => {
    const calls: string[] = [];
    const moved = await ensureFolder(
      "C:\\root",
      "C:\\root\\workspace",
      fakeFs({
        mkdir: async (path) => {
          calls.push(path);
        },
      }),
    );
    expect(moved).toBeNull();
    expect(calls).toEqual(["C:\\root\\workspace"]);
  });

  it("moves a file in the way aside and then creates the folder", async () => {
    const renamed: string[] = [];
    let mkdirCalls = 0;
    const root = "C:\\root";
    const folder = join(root, "workspace");
    const fs = fakeFs({
      mkdir: async () => {
        mkdirCalls += 1;
        if (mkdirCalls === 1) throw errorWithCode("EEXIST");
      },
      // root is a directory, the workspace slot is a file, nothing else exists yet
      isDirectory: async (path) => (path === root ? true : path === folder ? false : null),
      rename: async (from, to) => {
        renamed.push(`${from} -> ${to}`);
      },
    });

    const moved = await ensureFolder(root, folder, fs, () => new Date("2026-01-02T03:04:05.000Z"));
    expect(moved).toBe(`${folder}.bak-2026-01-02T03-04-05-000Z`);
    expect(renamed).toHaveLength(1);
    expect(mkdirCalls).toBe(2);
  });

  it("rethrows unrelated file system errors", async () => {
    await expect(
      ensureFolder(
        "C:\\root",
        "C:\\root\\workspace",
        fakeFs({
          mkdir: async () => {
            throw errorWithCode("ENOSPC");
          },
        }),
      ),
    ).rejects.toThrow(/ENOSPC/);
  });
});

describe("workspaceFailureReason", () => {
  it("maps disk and permission failures", () => {
    expect(workspaceFailureReason(errorWithCode("ENOSPC"))).toBe("disk_full");
    expect(workspaceFailureReason(errorWithCode("EACCES"))).toBe("folder_blocked");
    expect(workspaceFailureReason(new Error("other"))).toBeNull();
  });
});
