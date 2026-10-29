import { chromium, type Browser, type CDPSession, type Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { matchExpectation } from "../speech/matchExpectation.js";
import { buildExpectations, type ElementExpectation } from "./buildExpectations.js";
import { uniqueSelector } from "./selector.js";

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

async function build(html: string, scope?: string): Promise<ElementExpectation[]> {
  await page.setContent(html);
  return buildExpectations(page, scope === undefined ? {} : { scope });
}

const byName = (list: ElementExpectation[], name: string) => list.find((e) => e.name === name);
const roles = (list: ElementExpectation[]) => list.map((e) => e.role);

describe("buildExpectations", () => {
  it("reports heading levels, including aria-level overrides", async () => {
    const list = await build(`<h1>One</h1><h2>Two</h2><h2 aria-level="3">Three</h2>`);
    expect(list.map((e) => [e.role, e.name, e.level])).toEqual([
      ["heading", "One", 1],
      ["heading", "Two", 2],
      ["heading", "Three", 3],
    ]);
  });

  it("computes button names from content, aria-label and aria-labelledby", async () => {
    const list = await build(
      `<button>Content</button><button aria-label="Label">x</button>` +
        `<span id="l">Labelled</span><button aria-labelledby="l">y</button>`,
    );
    expect(list.filter((e) => e.role === "button").map((e) => e.name)).toEqual(["Content", "Label", "Labelled"]);
  });

  it("maps expanded/pressed/haspopup into matcher vocabulary", async () => {
    const list = await build(
      `<button aria-expanded="false" aria-haspopup="true">Menu</button><button aria-pressed="true">Bold</button>`,
    );
    expect(byName(list, "Menu")?.states).toEqual(["haspopup=menu", "expanded=false"]);
    expect(byName(list, "Bold")?.states).toContain("pressed=true");
    expect(matchExpectation("Menu, button, collapsed, submenu", byName(list, "Menu")!).ok).toBe(true);
  });

  it("maps checkbox checked/unchecked/mixed", async () => {
    const list = await build(
      `<input type="checkbox" aria-label="A" checked><input type="checkbox" aria-label="B">` +
        `<input type="checkbox" aria-label="C" id="c"><script>document.getElementById("c").indeterminate = true</script>`,
    );
    expect(list.map((e) => [e.role, e.name, e.states.filter((s) => s.startsWith("checked"))])).toEqual([
      ["checkbox", "A", ["checked=true"]],
      ["checkbox", "B", ["checked=false"]],
      ["checkbox", "C", ["checked=mixed"]],
    ]);
  });

  it("maps required, invalid, readonly and disabled", async () => {
    const list = await build(
      `<label>Email <input required aria-invalid="true"></label><input aria-label="RO" readonly>` +
        `<button disabled>Off</button>`,
    );
    expect(byName(list, "Email")?.states).toEqual(expect.arrayContaining(["required", "invalid"]));
    expect(byName(list, "Email")?.states).not.toContain("readonly");
    expect(byName(list, "RO")?.states).toContain("readonly");
    expect(byName(list, "Off")?.states).toContain("disabled");
  });

  describe("drops states NVDA does not speak", () => {
    const spoken = (list: ElementExpectation[], name: string, phrase: string) => {
      const e = byName(list, name);
      expect(e, name).toBeDefined();
      return matchExpectation(phrase, e!);
    };

    it("native select combobox: no haspopup", async () => {
      const list = await build(`<label>Sel <select><option>One</option><option>Two</option></select></label>`);
      expect(byName(list, "Sel")?.role).toBe("combobox");
      expect(byName(list, "Sel")?.states.some((s) => s.startsWith("haspopup"))).toBe(false);
      expect(spoken(list, "Sel", "Sel, combo box, collapsed, One")).toEqual({ ok: true, mismatches: [] });
    });

    it("ARIA combobox: no haspopup", async () => {
      const list = await build(`<input role="combobox" aria-label="City" aria-expanded="false" aria-haspopup="listbox">`);
      expect(byName(list, "City")?.states).toEqual(["expanded=false"]);
      expect(spoken(list, "City", "City, combo box, collapsed, editable")).toEqual({ ok: true, mismatches: [] });
    });

    it("menuitem with popup: no expanded", async () => {
      const list = await build(
        `<div role="menu"><div role="menuitem" tabindex="-1" aria-haspopup="true" aria-expanded="false">File</div></div>`,
      );
      expect(byName(list, "File")?.states).toEqual(["haspopup=menu"]);
      expect(spoken(list, "File", "File, menu item, submenu")).toEqual({ ok: true, mismatches: [] });
    });

    it("readonly only on textbox, searchbox and checkbox", async () => {
      const list = await build(
        `<input aria-label="RO" readonly><input type="search" aria-label="Q" readonly>` +
          `<div role="checkbox" aria-checked="false" aria-readonly="true" tabindex="0">Agree</div>` +
          `<div role="slider" aria-label="Vol" aria-valuenow="5" aria-readonly="true" tabindex="0"></div>`,
      );
      expect(byName(list, "Vol")?.states).not.toContain("readonly");
      expect(spoken(list, "RO", "RO, edit, read only").ok).toBe(true);
      expect(spoken(list, "Q", "Q, edit, read only").ok).toBe(true);
      expect(spoken(list, "Agree", "Agree, check box, not checked, read only").ok).toBe(true);
      expect(spoken(list, "Vol", "Vol, slider, 5")).toEqual({ ok: true, mismatches: [] });
    });

    it("selected=true on option, treeitem, menuitem and row", async () => {
      const list = await build(
        `<div role="listbox" aria-label="L"><div role="option" aria-selected="true">Opt</div></div>` +
          `<div role="tree" aria-label="Tr"><div role="treeitem" aria-selected="true">Node</div></div>` +
          `<div role="menu" aria-label="M"><div role="menuitem" aria-selected="true">Item</div></div>` +
          `<div role="grid" aria-label="G"><div role="row" aria-selected="true"><div role="gridcell">Cell</div></div></div>`,
      );
      for (const name of ["Opt", "Node", "Item", "Cell"]) {
        expect(byName(list, name)?.states ?? [], name).not.toContain("selected=true");
      }
      expect(spoken(list, "Opt", "Opt, list item, 1 of 1")).toEqual({ ok: true, mismatches: [] });
      expect(spoken(list, "Node", "Node, tree view item, level 1, 1 of 1")).toEqual({ ok: true, mismatches: [] });
      expect(spoken(list, "Item", "Item, menu item, 1 of 1")).toEqual({ ok: true, mismatches: [] });
      expect(list.find((e) => e.role === "row")?.states).toEqual([]);
    });

    it("never reports selected=false", async () => {
      const list = await build(
        `<div role="tablist"><button role="tab" aria-selected="true">TabA</button><button role="tab" aria-selected="false">TabB</button></div>` +
          `<div role="listbox" aria-label="L"><div role="option" aria-selected="true">O1</div><div role="option" aria-selected="false">O2</div></div>` +
          `<div role="tree" aria-label="Tr"><div role="treeitem" aria-selected="false">TI</div></div>` +
          `<div role="grid" aria-label="G"><div role="row"><div role="gridcell" aria-selected="false">GC</div></div></div>`,
      );
      for (const name of ["TabB", "O2", "TI", "GC"]) {
        expect(byName(list, name)?.states.some((s) => s.startsWith("selected")), name).toBe(false);
      }
      expect(spoken(list, "TabA", "TabA, tab, selected, 1 of 2")).toEqual({ ok: true, mismatches: [] });
      expect(spoken(list, "TabB", "TabB, tab")).toEqual({ ok: true, mismatches: [] });
      expect(spoken(list, "O2", "O2, list item, 2 of 2")).toEqual({ ok: true, mismatches: [] });
    });
  });

  it("names inputs from a label and (Chromium) from placeholder when unlabelled", async () => {
    const list = await build(`<label for="a">First name</label><input id="a"><input placeholder="Search here">`);
    expect(list.map((e) => [e.role, e.name])).toEqual([
      ["textbox", "First name"],
      ["textbox", "Search here"],
    ]);
  });

  it("reports links and aria-current", async () => {
    const list = await build(`<a href="/a">Plain</a><a href="/" aria-current="page">Home</a>`);
    expect(byName(list, "Plain")).toMatchObject({ role: "link", states: [] });
    expect(byName(list, "Home")?.states).toEqual(["current=page"]);
  });

  it("normalizes aria-current: lowercases known tokens, unknown values become true", async () => {
    const list = await build(`<a href="/" aria-current="PAGE">Up</a><a href="/" aria-current="foo">Foo</a>`);
    expect(byName(list, "Up")?.states).toEqual(["current=page"]);
    expect(byName(list, "Foo")?.states).toEqual(["current=true"]);
    expect(matchExpectation("current, link, Foo", byName(list, "Foo")!).ok).toBe(true);
  });

  it("maps image to img and drops alt=\"\" images as presentational", async () => {
    const list = await build(`<img src="data:," alt="Logo"><img src="data:," alt="">`);
    expect(list.map((e) => [e.role, e.name])).toEqual([["img", "Logo"]]);
  });

  it("reports landmarks and dialog names, excluding generic/text nodes", async () => {
    const list = await build(
      `<header>Top</header><nav aria-label="Primary">n</nav><main><div role="dialog" aria-label="Settings">d</div></main><footer>F</footer>`,
    );
    expect(roles(list)).toEqual(["banner", "navigation", "main", "dialog", "contentinfo"]);
    expect(byName(list, "Settings")?.role).toBe("dialog");
    expect(roles(list)).not.toContain("StaticText");
    expect(roles(list)).not.toContain("generic");
  });

  it("marks aria-hidden and inert subtrees hidden (Chromium prunes their roles)", async () => {
    const list = await build(
      `<button>Visible</button><div aria-hidden="true"><button>Hid</button></div><div inert><button>Inert</button></div>` +
        `<svg aria-hidden="true"></svg>`,
    );
    expect(list.map((e) => [e.role, e.hidden, e.focusable, e.html.slice(0, 20)])).toEqual([
      ["button", false, true, "<button>Visible</but"],
      ["none", true, false, '<div aria-hidden="tr'],
      ["none", true, true, "<button>Hid</button>"],
      ["none", true, false, "<div inert=\"\"><butto"],
      ["none", true, false, "<button>Inert</butto"],
    ]);
  });

  it("marks hidden=until-found content hidden (Chromium exposes the element with an empty name)", async () => {
    const list = await build(
      `<h2>Shown</h2><h3 hidden="until-found">Collapsed</h3><div hidden="until-found"><h3>Inner</h3></div>`,
    );
    expect(list.map((e) => [e.role, e.name, e.hidden])).toEqual([
      ["heading", "Shown", false],
      ["heading", "", true],
    ]);
  });

  it("distinguishes tabbable, tabindex=-1 and disabled", async () => {
    const list = await build(
      `<button>Tab</button><button tabindex="-1">Neg</button><button disabled>Dis</button><div role="button" tabindex="0">Div</div>`,
    );
    expect(list.map((e) => [e.name, e.focusable, e.tabbable])).toEqual([
      ["Tab", true, true],
      ["Neg", true, false],
      ["Dis", false, false],
      ["Div", true, true],
    ]);
  });

  it("treats an unparseable tabindex as not focusable", async () => {
    const list = await build(`<div role="button" tabindex="abc">Abc</div>`);
    expect(byName(list, "Abc")).toMatchObject({ focusable: false, tabbable: false });
  });

  it("takes focusability from Chromium: <a> without href is not, contenteditable is", async () => {
    const list = await build(`<a role="button">NoHref</a><div role="textbox" contenteditable aria-label="Ed"></div>`);
    expect(byName(list, "NoHref")).toMatchObject({ role: "button", focusable: false, tabbable: false });
    expect(byName(list, "Ed")).toMatchObject({ role: "textbox", focusable: true, tabbable: true });
  });

  it("throws a clear error when the hidden element scan fails", async () => {
    await page.setContent(
      `<button>x</button><script>Document.prototype.querySelectorAll = function () { throw new Error("qsa boom"); };</script>`,
    );
    await expect(buildExpectations(page)).rejects.toThrow("buildExpectations: hidden element scan failed: Error: qsa boom");
  });

  it("throws a clear error when the DOM info step fails", async () => {
    await page.setContent(
      `<button>x</button><script>Element.prototype.getBoundingClientRect = function () { throw new Error("rect boom"); };</script>`,
    );
    await expect(buildExpectations(page)).rejects.toThrow("buildExpectations: DOM info failed: Error: rect boom");
  });

  it("skips aria-hidden roots that are not rendered", async () => {
    const list = await build(`<div aria-hidden="true" style="display:none"><button>Gone</button></div>`);
    expect(list).toEqual([]);
  });

  it("maps DisclosureTriangle to button and excludes other Chromium-internal roles", async () => {
    const list = await build(
      `<details><summary>More</summary>x</details><table><tr><td>a</td><td>b</td></tr></table><canvas></canvas>`,
    );
    expect(list.map((e) => [e.role, e.name])).toEqual([
      ["group", ""],
      ["button", "More"],
    ]);
  });

  it("limits results to the scope element and rejects 0 or many matches", async () => {
    const html = `<h1>Out</h1><section class="s" id="one"><h2>In</h2><button>Go</button></section><section class="s"></section>`;
    const list = await build(html, "#one");
    expect(list.map((e) => e.name)).toEqual(["In", "Go"]);
    await expect(buildExpectations(page, { scope: ".missing" })).rejects.toThrow(/matched 0 elements/);
    await expect(buildExpectations(page, { scope: ".s" })).rejects.toThrow(/matched 2 elements/);
    await expect(buildExpectations(page, { scope: "[[" })).rejects.toThrow(/invalid scope selector/);
  });

  it("returns unique selectors for identical elements and escaped ids", async () => {
    const list = await build(
      `<div><button>Same</button><button>Same</button></div><button id="a:b">Colon</button>` +
        `<button data-testid="go">Test</button><main id="m"><p><a href="#">Deep</a></p></main>`,
    );
    const selectors = list.map((e) => e.selector);
    expect(new Set(selectors).size).toBe(selectors.length);
    for (const sel of selectors) expect(await page.locator(sel).count()).toBe(1);
    expect(byName(list, "Colon")?.selector).toBe("#a\\:b");
    expect(byName(list, "Test")?.selector).toBe('[data-testid="go"]');
    expect(byName(list, "Deep")?.selector).toMatch(/^#m /);
    expect(await uniqueSelector((await page.$("button[data-testid]"))!)).toBe('[data-testid="go"]');
    expect(byName(list, "Same")?.selector).toMatch(/^body /);
  });

  it("redacts input values and strips script contents in snippets", async () => {
    const list = await build(
      `<input type="password" aria-label="Pw" value="secret"><input aria-label="Txt" value="typed">` +
        `<div role="region" aria-label="R"><script>var token = "abc";</script>x</div>`,
    );
    await page.fill("input[type=password]", "live-secret");
    const after = await buildExpectations(page);
    const all = [...list, ...after].map((e) => e.html).join("\n");
    expect(byName(list, "Pw")?.html).toBe('<input type="password" aria-label="Pw" value="[redacted]">');
    expect(byName(list, "Txt")?.html).toContain('value="[redacted]"');
    expect(all).not.toMatch(/secret|typed|abc/);
    expect(byName(list, "R")?.html).toContain("<script></script>");
  });

  it("redacts value on every element, including hidden inputs and template contents", async () => {
    const list = await build(
      `<form aria-label="F"><input type="hidden" name="csrf" value="csrf-tok"><label>N <input name="n"></label>` +
        `<button value="btn-val">Go</button></form>` +
        `<div role="region" aria-label="T"><template><input value="tpl-secret"><template><b value="deep-secret"></b></template></template>y</div>`,
    );
    const all = list.map((e) => e.html).join("\n");
    expect(all).not.toMatch(/csrf-tok|btn-val|tpl-secret|deep-secret/);
    expect(byName(list, "F")?.html).toContain('<input type="hidden" name="csrf" value="[redacted]">');
    expect(byName(list, "Go")?.html).toBe('<button value="[redacted]">Go</button>');
    expect(byName(list, "T")?.html).toContain('<template><input value="[redacted]">');
  });

  it("truncates long snippets but keeps the opening and closing tags", async () => {
    const list = await build(`<nav aria-label="Long">${"<a href='#'>item</a>".repeat(50)}</nav>`);
    const html = byName(list, "Long")!.html;
    expect(html.length).toBeLessThanOrEqual(300);
    expect(html.startsWith('<nav aria-label="Long">')).toBe(true);
    expect(html.endsWith("\u2026</nav>")).toBe(true);
  });

  it("detaches the CDP session on success and on error", async () => {
    await page.setContent(`<button>x</button>`);
    const ctx = page.context();
    const original = ctx.newCDPSession.bind(ctx);
    const sessions: CDPSession[] = [];
    ctx.newCDPSession = async (p) => {
      const s = await original(p);
      sessions.push(s);
      return s;
    };
    await expect(buildExpectations(page)).resolves.toHaveLength(1);
    await expect(buildExpectations(page, { scope: ".missing" })).rejects.toThrow();
    ctx.newCDPSession = original;
    expect(sessions).toHaveLength(2);
    for (const s of sessions) await expect(s.send("Runtime.evaluate", { expression: "1" })).rejects.toThrow();
  });
});
