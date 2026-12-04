import { describe, expect, it } from "vitest";

import { MCP_SERVER_VERSION, start } from "./index.js";

describe("entrypoint module", () => {
  it("exposes a version and a start function without starting anything on import", () => {
    expect(MCP_SERVER_VERSION).toBe("0.9.97");
    expect(typeof start).toBe("function");
  });
});
