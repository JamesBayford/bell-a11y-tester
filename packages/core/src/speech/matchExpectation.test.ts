import { describe, expect, it } from "vitest";
import { matchExpectation, type SpeechExpectation } from "./matchExpectation.js";

describe("matchExpectation", () => {
  it("matches real phrases regardless of token order", () => {
    expect(matchExpectation("heading, level 1, Smoke heading", { name: "Smoke heading", role: "heading", level: 1 }).ok).toBe(true);
    expect(matchExpectation("button, Smoke button", { name: "smoke button", role: "button" }).ok).toBe(true);
    expect(matchExpectation("Smoke button, button", { name: "Smoke button", role: "button" }).ok).toBe(true);
  });

  it("name is an exact run of normalized tokens, so names with commas match", () => {
    expect(matchExpectation("link, Smith, John", { name: "Smith, John", role: "link" }).ok).toBe(true);
    expect(matchExpectation("link, Smith, John", { name: "Smith,John" }).ok).toBe(true);
    expect(matchExpectation("button, Save  changes", { name: "save changes." }).ok).toBe(true);
    expect(matchExpectation("link, Smith, John", { name: "Smith" }).ok).toBe(true);
    expect(matchExpectation("link, Smith, John", { name: "Smith, Jo" }).ok).toBe(false);
  });

  it("reports a name mismatch", () => {
    expect(matchExpectation("button, Submit", { name: "Cancel" }).mismatches).toEqual([
      { field: "name", expected: "Cancel", actual: "Submit" },
    ]);
  });

  it("expectation-guided: names that are role/state words are removed before classification", () => {
    expect(matchExpectation("check box, not checked, Required", { name: "Required", role: "checkbox", states: ["not checked"] })).toEqual({
      ok: true,
      mismatches: [],
    });
    expect(matchExpectation("check box, not checked, Required", { name: "Required", states: ["required"] }).ok).toBe(false);
    expect(matchExpectation("switch, on, Off", { name: "Off", role: "switch", states: ["on"] }).ok).toBe(true);
    expect(matchExpectation("menu, button, collapsed", { name: "menu", role: "button", states: ["collapsed"] }).ok).toBe(true);
    expect(matchExpectation("Menu, button, collapsed", { name: "Menu", role: "menu" }).ok).toBe(false);
    expect(matchExpectation("button, collapsed, Menu", { name: "Menu", role: "button", states: ["collapsed"] }).ok).toBe(true);
  });

  it("role: ARIA roles map to NVDA labels (aria.py ariaRolesToNVDARoles)", () => {
    expect(matchExpectation("graphic, Logo", { role: "image" }).ok).toBe(true);
    expect(matchExpectation("graphic, Logo", { role: "img" }).ok).toBe(true);
    expect(matchExpectation("edit, Search", { role: "searchbox" }).ok).toBe(true);
    expect(matchExpectation("tree view, Files", { role: "treegrid" }).ok).toBe(true);
    expect(matchExpectation("Files, table", { role: "treegrid" }).ok).toBe(true);
    expect(matchExpectation("check menu item, checked, Bold", { role: "menuitemcheckbox" }).ok).toBe(true);
    expect(matchExpectation("radio menu item, checked, Left", { role: "menuitemradio" }).ok).toBe(true);
    expect(matchExpectation("menu button, collapsed, More", { role: "button" }).ok).toBe(true);
    expect(matchExpectation("busy indicator, Loading", { role: "progressbar" }).ok).toBe(true);
    expect(matchExpectation("grouping, Body", { role: "rowgroup" }).ok).toBe(true);
    expect(matchExpectation("dialog, Confirm", { role: "alertdialog" }).ok).toBe(true);
    expect(matchExpectation("menu item, Bold", { role: "menuitemcheckbox" }).ok).toBe(true);
    expect(matchExpectation("menu item, Left", { role: "menuitemradio" }).ok).toBe(true);
    expect(matchExpectation("status bar, Saved", { role: "status" }).ok).toBe(true);
    expect(matchExpectation("property page, Billing", { role: "tabpanel" }).ok).toBe(true);
    expect(matchExpectation("toggle button, pressed, Bold", { role: "button" }).ok).toBe(true);
    expect(matchExpectation("list, Province", { role: "list" }).ok).toBe(true);
  });

  it("role: landmarks match via '<label> landmark'; region via the region role", () => {
    expect(matchExpectation("banner landmark", { role: "banner" }).ok).toBe(true);
    expect(matchExpectation("content info landmark", { role: "contentinfo" }).ok).toBe(true);
    expect(matchExpectation("complementary landmark, Related", { role: "complementary" }).ok).toBe(true);
    expect(matchExpectation("search landmark", { role: "search" }).ok).toBe(true);
    expect(matchExpectation("form landmark, Signup", { role: "form" }).ok).toBe(true);
    expect(matchExpectation("Account, region", { role: "region", name: "Account" }).ok).toBe(true);
    expect(matchExpectation("main landmark", { role: "navigation" }).mismatches).toEqual([
      { field: "role", expected: "navigation", actual: "main landmark" },
    ]);
  });

  it("conflicting states: the value adjacent to the role wins, the other is text", () => {
    expect(matchExpectation("Off, switch, on", { role: "switch", states: ["on"] }).ok).toBe(true);
    expect(matchExpectation("Expanded, button, collapsed", { role: "button", states: ["collapsed"] }).ok).toBe(true);
    expect(matchExpectation("Expanded, button, collapsed", { states: ["expanded"] }).ok).toBe(false);
    expect(matchExpectation("Selected, not selected, link", { role: "link", states: ["not selected"] }).ok).toBe(true);
  });

  it("known limitation: without a name, a role-word name cannot be told from the role", () => {
    expect(matchExpectation("Menu, button", { role: "menu" }).ok).toBe(true);
  });

  it("reports a role mismatch", () => {
    expect(matchExpectation("link, Home", { role: "button" }).mismatches).toEqual([
      { field: "role", expected: "button", actual: "link" },
    ]);
    expect(matchExpectation("Home", { role: "link" }).mismatches).toEqual([
      { field: "role", expected: "link", actual: "(none)" },
    ]);
  });

  it("states accept normalized values or NVDA labels", () => {
    expect(matchExpectation("combo box, collapsed, Province", { states: ["expanded=false"] }).ok).toBe(true);
    expect(matchExpectation("combo box, collapsed, Province", { states: ["collapsed"] }).ok).toBe(true);
    expect(matchExpectation("edit, required, invalid entry, Email", { states: ["required", "invalid"] }).ok).toBe(true);
  });

  it("reports each missing state", () => {
    expect(matchExpectation("check box, not checked, Subscribe", { states: ["checked", "required"] }).mismatches).toEqual([
      { field: "state", expected: "checked", actual: "checked=false" },
      { field: "state", expected: "required", actual: "checked=false" },
    ]);
  });

  it("reports a level mismatch", () => {
    expect(matchExpectation("heading, level 2, Plans", { level: 1 }).mismatches).toEqual([
      { field: "level", expected: "1", actual: "2" },
    ]);
    expect(matchExpectation("button, Go", { level: 1 }).mismatches).toEqual([
      { field: "level", expected: "1", actual: "(none)" },
    ]);
  });

  it("does not throw on empty input", () => {
    expect(() => matchExpectation("", { name: "x", role: "button", states: ["pressed"], level: 1 })).not.toThrow();
    expect(matchExpectation("", {}).ok).toBe(true);
  });
});

describe("matchExpectation: senior review probe table", () => {
  const rows: [phrase: string, expected: SpeechExpectation, ok: boolean][] = [
    ["button, Save draft", { name: "Save" }, false],
    ["button, Submit", { name: "button" }, false],
    ["button, Continue", { name: "on" }, false],
    ["heading, level 1, Plans", { name: "1" }, false],
    ["switch, on, Off", { states: ["off"] }, false],
    ["menu, button, collapsed", { role: "menu" }, false],
    ["menu, button, collapsed", { name: "" }, true],
    ["check box, not checked, Required", { name: "" }, true],
    ["list, Province", { role: "listbox" }, true],
    ["list item, Ontario, 1 of 13", { role: "option" }, true],
    ["table, Plans, with 3 rows and 2 columns", { role: "grid" }, true],
    ["grouping, Contact method", { role: "radiogroup" }, true],
    ["main landmark", { role: "main" }, true],
    ["Primary, navigation landmark", { role: "navigation" }, true],
    ["link, No next steps", { name: "No next steps", role: "link" }, true],
  ];

  it.each(rows)("%s %j -> ok %s", (phrase, expected, ok) => {
    expect(matchExpectation(phrase, expected).ok).toBe(ok);
  });
});
