import { describe, expect, it } from "vitest";
import { resolveStorybookUrl } from "./storybook.js";

const DOCS = "Storybook docs pages are not supported; open the story itself (path=/story/...).";

describe("resolveStorybookUrl", () => {
  it("maps a manager URL under a sub-path to the iframe URL with args copied byte-for-byte", () => {
    expect(
      resolveStorybookUrl(
        "https://web-main-d51a5e.gitlab.io/mr-532/?path=/story/components-dialog--playground&args=open:!true;position:bottom;variant:sheet;contentLength:long",
      ),
    ).toEqual({
      url: "https://web-main-d51a5e.gitlab.io/mr-532/iframe.html?id=components-dialog--playground&viewMode=story&args=open:!true;position:bottom;variant:sheet;contentLength:long",
      storyId: "components-dialog--playground",
      variant: "args=open:!true;position:bottom;variant:sheet;contentLength:long",
    });
  });

  it("keeps the args value unchanged", () => {
    const out = resolveStorybookUrl("https://sb.example.com/?path=/story/a--b&args=open:!true;position:bottom");
    expect(out?.url.endsWith("&args=open:!true;position:bottom")).toBe(true);
  });

  it("handles an index.html manager URL", () => {
    expect(resolveStorybookUrl("https://sb.example.com/ds/index.html?path=/story/button--primary")).toEqual({
      url: "https://sb.example.com/ds/iframe.html?id=button--primary&viewMode=story",
      storyId: "button--primary",
    });
  });

  it("handles a root-hosted Storybook and keeps the port", () => {
    expect(resolveStorybookUrl("http://localhost:6006/?path=/story/button--primary")?.url).toBe(
      "http://localhost:6006/iframe.html?id=button--primary&viewMode=story",
    );
  });

  it("keeps globals after args", () => {
    const out = resolveStorybookUrl("https://sb.example.com/?globals=locale:fr;theme:dark&path=/story/button--primary&args=size:large");
    expect(out?.url).toBe("https://sb.example.com/iframe.html?id=button--primary&viewMode=story&args=size:large&globals=locale:fr;theme:dark");
    expect(out?.variant).toBe("args=size:large&globals=locale:fr;theme:dark");
  });

  it("has no variant without args or globals", () => {
    const out = resolveStorybookUrl("https://sb.example.com/?path=/story/button--primary&args=");
    expect(out).not.toBeNull();
    expect(out).not.toHaveProperty("variant");
  });

  it("differs in variant for the same story with different args", () => {
    const open = resolveStorybookUrl("https://sb.example.com/?path=/story/dialog--playground&args=open:!true");
    const closed = resolveStorybookUrl("https://sb.example.com/?path=/story/dialog--playground");
    expect(open?.storyId).toBe(closed?.storyId);
    expect(open?.variant).toBe("args=open:!true");
    expect(closed).not.toHaveProperty("variant");
  });

  it("drops the hash and unrelated query parameters", () => {
    expect(resolveStorybookUrl("https://sb.example.com/?path=/story/button--primary&token=secret&full=1#panel")?.url).toBe(
      "https://sb.example.com/iframe.html?id=button--primary&viewMode=story",
    );
  });

  it("rejects docs pages", () => {
    expect(() => resolveStorybookUrl("https://sb.example.com/?path=/docs/button--docs")).toThrow(DOCS);
    expect(() => resolveStorybookUrl("https://sb.example.com/iframe.html?id=button--docs&viewMode=docs")).toThrow(DOCS);
  });

  it("passes an iframe story URL through unchanged", () => {
    const url = "https://sb.example.com/iframe.html?id=button--primary&viewMode=story&args=size:large";
    expect(resolveStorybookUrl(url)).toEqual({ url, storyId: "button--primary", variant: "args=size:large" });
  });

  it.each([
    ["a newline", "button--primary%0A"],
    ["an ESC character", "button--%1B[31mprimary"],
    ["spaces", "button--my%20story"],
    ["201 characters", `a${"b".repeat(196)}--cd`],
  ])("treats a story id with %s as a normal page", (_label, id) => {
    expect(resolveStorybookUrl(`https://sb.example.com/?path=/story/${id}`)).toBeNull();
    expect(resolveStorybookUrl(`https://sb.example.com/iframe.html?id=${id}&viewMode=story`)).toBeNull();
  });

  it("accepts a 200-character story id", () => {
    const id = `a${"b".repeat(195)}--cd`;
    expect(resolveStorybookUrl(`https://sb.example.com/?path=/story/${id}`)?.storyId).toBe(id);
  });

  it.each([
    "https://example.com/",
    "https://example.com/plans?path=/somewhere",
    "https://example.com/iframe.html",
    "file:///C:/site/page.html",
    "not a url",
  ])("returns null for %j", (url) => {
    expect(resolveStorybookUrl(url)).toBeNull();
  });
});
