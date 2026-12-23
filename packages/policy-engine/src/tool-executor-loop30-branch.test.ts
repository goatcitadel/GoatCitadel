import { describe, expect, it } from "vitest";
import { resolveExecutableCommand, resolveRestrictedCommand } from "./tool-executor.js";

describe("tool executor loop 30 command branch matrix", () => {
  it("passes through non-Windows commands and non-package managers", () => {
    expect(resolveExecutableCommand("node", ["-e", "1"], "linux")).toEqual({ file: "node", args: ["-e", "1"] });
    expect(resolveRestrictedCommand("npm", ["test"], "linux")).toEqual({ file: "npm", args: ["test"] });
  });

  it("keeps Windows package-manager arguments separate from the executable", () => {
    const resolved = resolveExecutableCommand(
      "pnpm",
      ["--filter", "@goatcitadel/policy-engine", "run", "test"],
      "win32",
    );
    expect(resolved.file === process.execPath || /[\\/]pnpm\.exe$/i.test(resolved.file)).toBe(true);
    expect(resolved.args.slice(-4)).toEqual(["--filter", "@goatcitadel/policy-engine", "run", "test"]);

    const quoted = resolveExecutableCommand("npm", ["run", "test:coverage", "--", "name with spaces", "a&b"], "win32");
    expect(quoted.args.slice(1)).toEqual(["run", "test:coverage", "--", "name with spaces", "a&b"]);
  });
});
