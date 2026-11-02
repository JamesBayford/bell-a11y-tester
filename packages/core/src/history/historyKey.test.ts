import { describe, expect, it } from "vitest";
import { historyKey } from "./historyKey.js";

describe("historyKey", () => {
  const base = historyKey({ url: "https://www.bell.ca/plans" });

  it("is 24 hex characters", () => {
    expect(base).toMatch(/^[0-9a-f]{24}$/);
  });

  it("ignores query, fragment, trailing slash and origin case", () => {
    expect(historyKey({ url: "https://www.bell.ca/plans?token=abc" })).toBe(base);
    expect(historyKey({ url: "https://www.bell.ca/plans#top" })).toBe(base);
    expect(historyKey({ url: "https://www.bell.ca/plans/" })).toBe(base);
    expect(historyKey({ url: "HTTPS://WWW.Bell.CA/plans/?a=1#b" })).toBe(base);
  });

  it("keeps the root path distinct from a non-root path", () => {
    expect(historyKey({ url: "https://www.bell.ca/" })).toBe(historyKey({ url: "https://www.bell.ca" }));
    expect(historyKey({ url: "https://www.bell.ca/" })).not.toBe(base);
  });

  it("differs by path", () => {
    expect(historyKey({ url: "https://www.bell.ca/internet" })).not.toBe(base);
  });

  it("ignores Windows drive letter case in file: URLs", () => {
    expect(historyKey({ url: "file:///C:/x/page.html" })).toBe(historyKey({ url: "file:///c:/x/page.html" }));
    expect(historyKey({ url: "file:///C:/x/page.html" })).not.toBe(historyKey({ url: "file:///c:/X/page.html" }));
  });

  it("differs by scope", () => {
    expect(historyKey({ url: "https://www.bell.ca/plans", scope: "#main" })).not.toBe(base);
    expect(historyKey({ url: "https://www.bell.ca/plans", scope: "#main" })).not.toBe(
      historyKey({ url: "https://www.bell.ca/plans", scope: "#footer" }),
    );
  });

  it("differs by Storybook story and component mode, and is unchanged when neither is set", () => {
    const iframe = "https://sb.example.com/iframe.html";
    const story = historyKey({ url: iframe, storyId: "button--primary" });
    expect(story).not.toBe(historyKey({ url: iframe }));
    expect(story).not.toBe(historyKey({ url: iframe, storyId: "button--secondary" }));
    expect(historyKey({ url: iframe, storyId: "button--primary", component: true })).not.toBe(story);
    expect(historyKey({ url: "https://www.bell.ca/plans", component: false })).toBe(base);
  });

  it("differs by story variant, and is unchanged when no variant is set", () => {
    const iframe = "https://sb.example.com/iframe.html";
    const story = historyKey({ url: iframe, storyId: "dialog--playground" });
    const open = historyKey({ url: iframe, storyId: "dialog--playground", storyVariant: "0123456789ab" });
    expect(open).not.toBe(story);
    expect(open).not.toBe(historyKey({ url: iframe, storyId: "dialog--playground", storyVariant: "ba9876543210" }));
    expect(historyKey({ url: iframe, storyId: "dialog--playground", storyVariant: undefined })).toBe(story);
  });
});
