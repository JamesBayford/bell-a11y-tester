import { describe, expect, it } from "vitest";
import { VERSION } from "@bell-a11y/core";
import { main } from "./index.js";

describe("main", () => {
  it("prints the version with --version", () => {
    expect(main(["--version"])).toEqual({ code: 0, output: `bell-a11y ${VERSION}` });
  });

  it("prints usage and exits 1 otherwise", () => {
    const result = main([]);
    expect(result.code).toBe(1);
    expect(result.output).toMatch(/^Usage: bell-a11y/);
  });

  it("prints usage and exits 1 for an unknown flag", () => {
    const result = main(["--foo"]);
    expect(result.code).toBe(1);
    expect(result.output).toMatch(/^Usage: bell-a11y/);
  });
});
