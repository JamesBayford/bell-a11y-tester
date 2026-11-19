import { describe, expect, it } from "vitest";
import { historyKey, queryHash } from "./historyKey.js";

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

  it("keeps keyboard-only runs apart from screen reader runs", () => {
    expect(historyKey({ url: "https://www.bell.ca/plans", keyboardOnly: true })).not.toBe(base);
    expect(historyKey({ url: "https://www.bell.ca/plans", keyboardOnly: false })).toBe(base);
    expect(historyKey({ url: "https://www.bell.ca/plans", lite: true })).not.toBe(base);
  });

  it("differs by story variant, and is unchanged when no variant is set", () => {
    const iframe = "https://sb.example.com/iframe.html";
    const story = historyKey({ url: iframe, storyId: "dialog--playground" });
    const open = historyKey({ url: iframe, storyId: "dialog--playground", storyVariant: "0123456789ab" });
    expect(open).not.toBe(story);
    expect(open).not.toBe(historyKey({ url: iframe, storyId: "dialog--playground", storyVariant: "ba9876543210" }));
    expect(historyKey({ url: iframe, storyId: "dialog--playground", storyVariant: undefined })).toBe(story);
  });

  describe("query", () => {
    const page = "https://www.bell.ca/plans";
    const keyFor = (query: string) => historyKey({ url: page, queryHash: queryHash(`${page}${query}`) });

    it("differs by a meaningful query difference", () => {
      expect(keyFor("?plan=a")).not.toBe(keyFor("?plan=b"));
      expect(keyFor("?plan=a")).not.toBe(base);
    });

    it("ignores tracking params", () => {
      expect(keyFor("?plan=a&utm_source=x&gclid=1")).toBe(keyFor("?plan=a&utm_campaign=y&fbclid=2&_ga=3"));
      for (const p of ["utm_medium", "gclid", "fbclid", "msclkid", "mc_cid", "mc_eid", "_ga", "_gl", "yclid"]) {
        expect(keyFor(`?plan=a&${p}=z`)).toBe(keyFor("?plan=a"));
      }
    });

    it("ignores param order", () => {
      expect(keyFor("?b=2&a=1&a=0")).toBe(keyFor("?a=0&a=1&b=2"));
    });

    it("treats no query, an empty query and a tracking-only query as no query", () => {
      expect(queryHash(page)).toBeUndefined();
      expect(queryHash(`${page}?`)).toBeUndefined();
      expect(queryHash(`${page}?utm_source=x&gclid=1`)).toBeUndefined();
      expect(keyFor("?utm_source=x")).toBe(base);
    });

    it("hashes the query instead of exposing it", () => {
      expect(queryHash(`${page}?plan=secret`)).toMatch(/^[0-9a-f]{12}$/);
    });
  });
});
