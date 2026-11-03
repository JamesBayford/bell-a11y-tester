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

  it("redacts parenthesised http and file URLs in error messages", () => {
    expect(redactText("Navigation failed (https://example.test/a?token=secret) at file:///C:/x/page.html?q=1#f")).toBe(
      "Navigation failed (https://example.test/a) at file:///C:/x/page.html",
    );
  });
});
