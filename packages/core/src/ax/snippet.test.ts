import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makeIssue } from "../checks/issue.js";
import { uniqueSelectorSource } from "./selector.js";
import { SNIPPET_MAX_LENGTH, snippetSource } from "./snippet.js";

let browser: Browser;
let page: Page;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
  await browser?.close();
});

beforeEach(async () => {
  page = await browser.newPage();
  return () => page.close();
});

async function snip(html: string, selector: string): Promise<string> {
  await page.setContent(html);
  return (await page.evaluate(`(${snippetSource})(document.querySelector(${JSON.stringify(selector)}))`)) as string;
}

describe("snippet URL redaction", () => {
  it("replaces a relative href's query and fragment with markers", async () => {
    expect(await snip('<a id="a" href="/path?token=s3cr3t#frag">x</a>', "#a")).toBe(
      '<a id="a" href="/path?[redacted]#[redacted]">x</a>',
    );
  });

  it("keeps origin and path of an absolute URL and drops the query", async () => {
    expect(await snip('<a id="a" href="https://example.com/reset/pw?token=s3cr3t">x</a>', "#a")).toBe(
      '<a id="a" href="https://example.com/reset/pw?[redacted]">x</a>',
    );
  });

  it("treats a ? inside the fragment as part of the fragment", async () => {
    expect(await snip('<a id="a" href="/p#a?b=s3cr3t">x</a>', "#a")).toBe('<a id="a" href="/p#[redacted]">x</a>');
  });

  it("keeps plain URLs and fragment-only same-page targets as authored", async () => {
    expect(await snip('<a id="a" href="#main">x</a>', "#a")).toBe('<a id="a" href="#main">x</a>');
    expect(await snip('<a id="a" href="#">x</a>', "#a")).toBe('<a id="a" href="#">x</a>');
    expect(await snip('<a id="a" href="/plain/path">x</a>', "#a")).toBe('<a id="a" href="/plain/path">x</a>');
  });

  it("redacts userinfo credentials in URLs", async () => {
    const cases: [string, string][] = [
      ["https://u:s3cr3t@h.example/x", "https://[redacted]@h.example/x"],
      ["https://u:s3cr3t@h.example/x?t=s3cr3t", "https://[redacted]@h.example/x?[redacted]"],
      ["//u:s3cr3t@h.example/x", "//[redacted]@h.example/x"],
      ["mailto:a@b.example", "mailto:a@b.example"],
    ];
    for (const [href, expected] of cases) {
      const html = await snip(`<a id="a" href="${href}">x</a>`, "#a");
      expect(html).toBe(`<a id="a" href="${expected}">x</a>`);
      expect(html).not.toContain("s3cr3t");
    }
  });

  it.each([
    ['<video id="e" poster="/p.png?t=s3cr3t"></video>', "poster"],
    ['<blockquote id="e" cite="/c?t=s3cr3t"></blockquote>', "cite"],
    ['<table id="e" background="/b.png?t=s3cr3t"></table>', "background"],
    ['<a id="e" href="/x" ping="/track?t=s3cr3t">x</a>', "ping"],
  ])("redacts the %s attribute", async (html) => {
    const out = await snip(html, "#e");
    expect(out).toContain("?[redacted]");
    expect(out).not.toContain("s3cr3t");
  });

  it("redacts fragment-only values that carry key=value data", async () => {
    expect(await snip('<a id="a" href="#access_token=s3cr3t&type=bearer">x</a>', "#a")).toBe('<a id="a" href="#[redacted]">x</a>');
    expect(await snip('<a id="a" href="#/route?id=s3cr3t">x</a>', "#a")).toBe('<a id="a" href="#[redacted]">x</a>');
  });

  it("redacts javascript: URLs including case, whitespace and embedded tab variants", async () => {
    expect(await snip('<a id="a" href=" JavaScript:alert(1)">x</a>', "#a")).toBe('<a id="a" href="javascript:[redacted]">x</a>');
    expect(await snip('<a id="a" href="java&#9;script:x">x</a>', "#a")).toBe('<a id="a" href="javascript:[redacted]">x</a>');
    expect(await snip('<a id="a" href="&#10;  javascript:void(0)">x</a>', "#a")).toBe('<a id="a" href="javascript:[redacted]">x</a>');
  });

  it("redacts data: URLs", async () => {
    expect(await snip('<a id="a" href="data:text/html,s3cr3t">x</a>', "#a")).toBe('<a id="a" href="data:[redacted]">x</a>');
    expect(await snip('<object id="o" data="data:text/plain,s3cr3t"></object>', "#o")).toBe(
      '<object id="o" data="data:[redacted]"></object>',
    );
  });

  it("redacts img src and each srcset candidate while keeping descriptors", async () => {
    const html = await snip(
      '<img id="i" alt="" src="/img.png?sig=s3cr3t" srcset="/a.png?sig=s3cr3t 1x, /b.png?sig=s3cr3t#f 2x, data:image/png;base64,AAAA 3x">',
      "#i",
    );
    expect(html).toBe(
      '<img id="i" alt="" src="/img.png?[redacted]" srcset="/a.png?[redacted] 1x, /b.png?[redacted]#[redacted] 2x, data:[redacted] 3x">',
    );
  });

  it("redacts form action and button formaction", async () => {
    const html = await snip(
      '<form id="f" action="/submit?session=s3cr3t"><button formaction="/alt?session=s3cr3t">Go</button></form>',
      "#f",
    );
    expect(html).toBe('<form id="f" action="/submit?[redacted]"><button formaction="/alt?[redacted]">Go</button></form>');
  });

  it("redacts SVG href and xlink:href", async () => {
    const svg =
      '<svg id="s"><a href="/svg-link?t=s3cr3t"><text>x</text></a>' +
      '<use xlink:href="/sprite.svg?v=s3cr3t#icon"></use><image href="/pic.png?t=s3cr3t"></image></svg>';
    const html = await snip(svg, "#s");
    expect(html).toContain('<a href="/svg-link?[redacted]">');
    expect(html).toContain('xlink:href="/sprite.svg?[redacted]#[redacted]"');
    expect(html).toContain('<image href="/pic.png?[redacted]">');
    expect(html).not.toContain("s3cr3t");
  });

  it("redacts nested descendants and template contents", async () => {
    const html = await snip(
      '<div id="d"><p><a href="/nested?t=s3cr3t">n</a></p><template><a href="/tpl?t=s3cr3t">t</a></template></div>',
      "#d",
    );
    expect(html).toBe(
      '<div id="d"><p><a href="/nested?[redacted]">n</a></p><template><a href="/tpl?[redacted]">t</a></template></div>',
    );
  });

  it("redacts before truncating", async () => {
    expect(await snip(`<a id="a" href="/p?${"s".repeat(400)}">x</a>`, "#a")).toBe('<a id="a" href="/p?[redacted]">x</a>');
    const html = await snip(`<nav id="n">${'<a href="/x?token=s3cr3t">item</a>'.repeat(30)}</nav>`, "#n");
    expect(html.length).toBeLessThanOrEqual(SNIPPET_MAX_LENGTH);
    expect(html.startsWith('<nav id="n"><a href="/x?[redacted]">')).toBe(true);
    expect(html.endsWith("\u2026</nav>")).toBe(true);
    expect(html).not.toContain("s3cr3t");
  });

  it("does not leave the live page modified", async () => {
    await snip('<a id="a" href="/p?t=s3cr3t">x</a>', "#a");
    expect(await page.getAttribute("#a", "href")).toBe("/p?t=s3cr3t");
  });

  it("keeps a link's fingerprint the same whatever its href query", async () => {
    async function fingerprintFor(href: string): Promise<string> {
      await page.setContent(`<a href="${href}">Go</a>`);
      const ref = (await page.evaluate(
        `(function () { var el = document.querySelector("a"); ` +
          `return { selector: (${uniqueSelectorSource})(el), html: (${snippetSource})(el) }; })()`,
      )) as { selector: string; html: string };
      const element = { ...ref, name: "Go", role: "link" };
      return makeIssue("link-broken", { message: "m", element, stepsToReproduce: [], transcriptRefs: [] }).fingerprint;
    }
    expect(await fingerprintFor("/p?token=one")).toBe(await fingerprintFor("/p?token=two#frag"));
  });
});
