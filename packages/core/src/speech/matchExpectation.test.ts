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

  it("name ignores spaces NVDA's dictionary inserts at case/digit boundaries", () => {
    expect(matchExpectation("i Phone 17, heading, level 3", { name: "iPhone 17", role: "heading", level: 3 }).ok).toBe(true);
    expect(matchExpectation("button, A 11y report", { name: "A11y report", role: "button" }).ok).toBe(true);
    expect(matchExpectation("button, Save draft", { name: "Save" }).ok).toBe(false);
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

describe("matchExpectation: role/states/level must share the name's announcement block", () => {
  it("focus order: name, role, states", () => {
    expect(matchExpectation("Menu button, button, collapsed", { name: "Menu button", role: "button", states: ["collapsed"] }).ok).toBe(true);
    expect(matchExpectation("Plans, heading, level 2", { name: "Plans", role: "heading", level: 2 }).ok).toBe(true);
  });

  it("browse order: role, states, name", () => {
    expect(matchExpectation("button, collapsed, Menu button", { name: "Menu button", role: "button", states: ["collapsed"] }).ok).toBe(true);
    expect(matchExpectation("heading, level 2, Plans", { name: "Plans", role: "heading", level: 2 }).ok).toBe(true);
  });

  it("links speak states before the role", () => {
    expect(matchExpectation("visited, link, Home", { name: "Home", role: "link", states: ["visited"] }).ok).toBe(true);
    expect(matchExpectation("Home, visited, link", { name: "Home", role: "link", states: ["visited"] }).ok).toBe(true);
  });

  it("a landmark or container prefix does not break the block", () => {
    const expected = { name: "Driver fixture", role: "heading", level: 1 };
    expect(matchExpectation("main landmark, Driver fixture, heading, level 1", expected).ok).toBe(true);
    expect(matchExpectation("main landmark, heading, level 1, Driver fixture", expected).ok).toBe(true);
    expect(matchExpectation("Primary, navigation landmark, list, with 2 items, link, Home", { name: "Home", role: "link" }).ok).toBe(true);
    expect(matchExpectation("Primary, navigation landmark", { name: "Primary", role: "navigation" }).ok).toBe(true);
  });

  it("a role owned by other text does not satisfy the name", () => {
    expect(matchExpectation("First link, link, Second link", { name: "Second link", role: "link" }).mismatches).toEqual([
      { field: "role", expected: "link", actual: "(none)" },
    ]);
    expect(matchExpectation("First link, link, Second link", { name: "First link", role: "link" }).ok).toBe(true);
    expect(matchExpectation("Intro, heading, level 1, Plans", { name: "Plans", role: "heading" }).ok).toBe(false);
    expect(matchExpectation("Plans, Intro, heading, level 1", { name: "Plans", role: "heading" }).ok).toBe(false);
  });

  it("states and level come from the name's block only", () => {
    expect(matchExpectation("Other, button, collapsed, Menu, button", { name: "Menu", role: "button", states: ["collapsed"] }).ok).toBe(false);
    expect(matchExpectation("heading, level 1, Intro, Plans, heading, level 3", { name: "Plans", level: 1 }).mismatches).toEqual([
      { field: "level", expected: "1", actual: "3" },
    ]);
  });

  // Real NVDA 2026.2 phrase for <h3><a href="#">Pixel 10</a></h3>.
  it("a heading owns a name across one nested link/button role and its states", () => {
    const heading = { name: "Pixel 10", role: "heading", level: 3 };
    expect(matchExpectation("Pixel 10, same page, link, heading, level 3", heading)).toEqual({ ok: true, mismatches: [] });
    expect(matchExpectation("Pixel 10, link, heading, level 3", heading).ok).toBe(true);
    expect(matchExpectation("Pixel 10, visited, link, heading, level 3", heading).ok).toBe(true);
    expect(matchExpectation("Pixel 10, button, heading, level 3", heading).ok).toBe(true);
    expect(matchExpectation("Pixel 10, same page, link, heading, level 3", { name: "Pixel 10", role: "link" }).ok).toBe(true);
  });

  it("a heading does not own a name across text, two nested roles or a non-interactive role", () => {
    const heading = { name: "Pixel 10", role: "heading" };
    expect(matchExpectation("Pixel 10, link, Other, heading, level 3", heading).ok).toBe(false);
    expect(matchExpectation("Pixel 10, link, link, heading, level 3", heading).ok).toBe(false);
    expect(matchExpectation("Pixel 10, graphic, heading, level 3", heading).ok).toBe(false);
    expect(matchExpectation("Pixel 10, link, list, level 3", { name: "Pixel 10", role: "list" }).ok).toBe(false);
  });

  // Real NVDA 2026.2 phrase for a native <select>: the value sits between the role and its states.
  it("a combo box's value between its role and states does not cut the block", () => {
    const province = { name: "Province", role: "combobox", states: ["expanded=false"] };
    expect(matchExpectation("Province, combo box, Ontario, collapsed", province)).toEqual({ ok: true, mismatches: [] });
    expect(matchExpectation("Province, button, Ontario, collapsed", { name: "Province", role: "button", states: ["collapsed"] }).ok).toBe(false);
    expect(matchExpectation("Province, combo box, Ontario, Quebec, collapsed", province).ok).toBe(false);
    const notes = { name: "Province", role: "combobox", states: ["expanded=false", "required"] };
    expect(matchExpectation("Province, combo box, collapsed, Notes, required", notes).ok).toBe(false);
    expect(matchExpectation("combo box, collapsed, Province, Notes, required", notes).ok).toBe(false);
  });
});

describe("matchExpectation: symbols NVDA speaks as words", () => {
  // Real NVDA 2026.2 browse-mode H phrases at the default symbol level.
  it.each([
    ["Internet and TV, heading, level 2", "Internet & TV", 2],
    ["Save 20 percent today, heading, level 3", "Save 20% today", 3],
    ["Phones slash plans, heading, level 3", "Phones/plans", 3],
  ])("%s matches %s", (phrase, name, level) => {
    expect(matchExpectation(phrase, { name, role: "heading", level })).toEqual({ ok: true, mismatches: [] });
  });

  it("maps +, @, *, ®, ™ and © and still rejects other words", () => {
    expect(matchExpectation("Fibe plus TV", { name: "Fibe+TV" }).ok).toBe(true);
    expect(matchExpectation("help at bell dot ca", { name: "help@bell dot ca" }).ok).toBe(true);
    expect(matchExpectation("Unlimited star", { name: "Unlimited*" }).ok).toBe(true);
    expect(matchExpectation("Crave trademark, Fibe registered, copyright 2026", { name: "Crave™, Fibe®, © 2026" }).ok).toBe(true);
    expect(matchExpectation("Internet or TV, heading", { name: "Internet & TV", role: "heading" }).ok).toBe(false);
  });

  it("a name built from several text nodes matches NVDA's comma-separated reading (live accordion)", () => {
    const phrase = "clickable, Internet plans, Manage your account preferences, button, collapsed";
    expect(matchExpectation(phrase, { name: "Internet plans Manage your account preferences", role: "button" }).ok).toBe(true);
    expect(matchExpectation("Help and Support, Get help and contact support, button", { name: "Help & Support Get help and contact support", role: "button" }).ok).toBe(true);
  });

  it("in-word dots are 'dot' and underscores are pauses; decimals and sentence ends are untouched", () => {
    expect(matchExpectation("main landmark, IMG 1234 dot jpg, graphic", { name: "IMG_1234.jpg", role: "img" }).ok).toBe(true);
    expect(matchExpectation("link, bell dot ca", { name: "bell.ca", role: "link" }).ok).toBe(true);
    expect(matchExpectation("Version 2.5, heading", { name: "Version 2.5", role: "heading" }).ok).toBe(true);
    expect(matchExpectation("Read more, link", { name: "Read more.", role: "link" }).ok).toBe(true);
  });

  it("an unnamed image matches by role through NVDA's 'Unlabeled graphic' wording", () => {
    expect(
      matchExpectation("To get missing image descriptions, open the context menu., Unlabeled graphic", { role: "img" }).ok,
    ).toBe(true);
  });

  // Live NVDA 2026.2, Storybook button matrix and carousel stories.
  it("maps #, = and filled triangles to NVDA's words", () => {
    expect(matchExpectation("clickable, number 1 Click me, heading, level 2", { name: "#1 Click me", role: "heading", level: 2 }).ok).toBe(true);
    expect(matchExpectation("clickable, number 1 Add mobility, button", { name: "#1 Add mobility", role: "button" }).ok).toBe(true);
    expect(
      matchExpectation("clickable, filled down-pointing triangle variant equals primary, button, expanded", {
        name: "▼ variant = primary",
        role: "button",
        states: ["expanded"],
      }).ok,
    ).toBe(true);
  });

  it("ignores punctuation NVDA does not speak (dashes, ellipses)", () => {
    expect(
      matchExpectation("filled down-pointing triangle Interactive States inverted, button", { name: "▼ Interactive States — inverted", role: "button" }).ok,
    ).toBe(true);
    expect(matchExpectation("Wistful..., heading, level 3", { name: "Wistful...", role: "heading", level: 3 }).ok).toBe(true);
  });
});

describe("matchExpectation: a name spoken more than once", () => {
  it("uses the occurrence that carries the expected role (region label then heading)", () => {
    const phrase = "clickable, Our best plans, region, Our best plans, heading, level 2";
    expect(matchExpectation(phrase, { name: "Our best plans", role: "heading", level: 2 })).toEqual({ ok: true, mismatches: [] });
    expect(matchExpectation(phrase, { name: "Our best plans", role: "region" }).ok).toBe(true);
  });

  it("tab panel label before a heading inside it (live tabs story)", () => {
    const phrase = "Wistful, property page, Wistful..., heading, level 3";
    expect(matchExpectation(phrase, { name: "Wistful...", role: "heading", level: 3 }).ok).toBe(true);
  });

  it("still fails when no occurrence has the role, reporting the closest one", () => {
    const result = matchExpectation("Plans, region, Plans, link", { name: "Plans", role: "heading" });
    expect(result.ok).toBe(false);
    expect(result.mismatches.map((m) => m.field)).toEqual(["role"]);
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
