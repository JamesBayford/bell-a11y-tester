import { describe, expect, it } from "vitest";
import { redactText } from "./redactText.js";

describe("redactText", () => {
  it("redacts the URL but keeps trailing speech punctuation", () => {
    const out = redactText("https://example.test/a?token=secret#frag, heading");
    expect(out).not.toContain("secret");
    expect(out).toMatch(/, heading$/);
  });

  it("is idempotent", () => {
    const once = redactText("See https://example.test/a?token=secret.");
    expect(redactText(once)).toBe(once);
    expect(once.endsWith(".")).toBe(true);
  });
});
