import { describe, expect, it } from "vitest";
import { parseNvdaPhrase } from "./parseNvda.js";

describe("parseNvdaPhrase: real phrases captured from NVDA", () => {
  it("browse-mode heading (role first)", () => {
    const p = parseNvdaPhrase("heading, level 1, Smoke heading");
    expect(p).toMatchObject({ roles: ["heading"], level: 1, texts: ["Smoke heading"], states: [], messages: [] });
  });

  it("browse-mode button (role first)", () => {
    expect(parseNvdaPhrase("button, Smoke button")).toMatchObject({ roles: ["button"], texts: ["Smoke button"] });
  });

  it("focused button (name first)", () => {
    expect(parseNvdaPhrase("Smoke button, button")).toMatchObject({ roles: ["button"], texts: ["Smoke button"] });
  });

  it("document", () => {
    expect(parseNvdaPhrase("Bell A 11y NVDA smoke, document")).toMatchObject({
      roles: ["document"],
      texts: ["Bell A 11y NVDA smoke"],
    });
  });

  it("navigation message", () => {
    expect(parseNvdaPhrase("no next heading")).toMatchObject({ roles: [], texts: [], messages: ["no next heading"] });
  });

  it("G on an image with no name: description hint and 'Unlabeled graphic'", () => {
    const p = parseNvdaPhrase("main landmark, To get missing image descriptions, open the context menu., Unlabeled graphic");
    expect(p).toMatchObject({ roles: ["graphic"], landmarks: ["main"], texts: [] });
    expect(p.messages).toHaveLength(2);
  });

  it("K on a link whose only content is an unnamed svg: U+FFFC is not a name", () => {
    expect(parseNvdaPhrase("main landmark, \uFFFC, link")).toMatchObject({ roles: ["link"], texts: [] });
  });
});

describe("parseNvdaPhrase: vocabulary", () => {
  it("roles are NVDA labels; negative states are normalized", () => {
    expect(parseNvdaPhrase("check box, not checked, Subscribe")).toMatchObject({
      roles: ["check box"],
      states: ["checked=false"],
      texts: ["Subscribe"],
    });
    expect(parseNvdaPhrase("combo box, collapsed, Province")).toMatchObject({
      roles: ["combo box"],
      states: ["expanded=false"],
      texts: ["Province"],
    });
  });

  it("button states and toggle button", () => {
    expect(parseNvdaPhrase("button, collapsed, Options")).toMatchObject({
      roles: ["button"],
      states: ["expanded=false"],
      texts: ["Options"],
    });
    expect(parseNvdaPhrase("toggle button, pressed, Bold")).toMatchObject({
      roles: ["toggle button"],
      states: ["pressed=true"],
      texts: ["Bold"],
    });
  });

  it("is purely vocab-based: role words are classified regardless of casing", () => {
    expect(parseNvdaPhrase("Menu, button, collapsed")).toMatchObject({ roles: ["menu", "button"], texts: [] });
    expect(parseNvdaPhrase("check box, not checked, Required")).toMatchObject({ states: ["checked=false", "required"], texts: [] });
  });

  it("edit with required and invalid entry", () => {
    expect(parseNvdaPhrase("edit, required, invalid entry, Email")).toMatchObject({
      roles: ["edit"],
      states: ["required", "invalid"],
      texts: ["Email"],
    });
  });

  it("links: NVDA speaks states before role for links (speech.py speakStatesFirst)", () => {
    const expected = { roles: ["link"], states: ["visited"], texts: ["Home"] };
    expect(parseNvdaPhrase("visited, link, Home")).toMatchObject(expected);
    expect(parseNvdaPhrase("link, visited, Home")).toMatchObject(expected);
    expect(parseNvdaPhrase("visited link, Home")).toMatchObject(expected);
  });

  it("landmarks; region is a role, not a landmark", () => {
    expect(parseNvdaPhrase("main landmark")).toMatchObject({ landmarks: ["main"], roles: [], texts: [] });
    expect(parseNvdaPhrase("navigation landmark, Primary")).toMatchObject({
      landmarks: ["navigation"],
      texts: ["Primary"],
    });
    expect(parseNvdaPhrase("Primary, navigation landmark")).toMatchObject({ landmarks: ["navigation"], texts: ["Primary"] });
    expect(parseNvdaPhrase("Account, region")).toMatchObject({ roles: ["region"], landmarks: [], texts: ["Account"] });
  });

  it("tab with selected state and position", () => {
    expect(parseNvdaPhrase("tab, selected, Billing, 2 of 4")).toMatchObject({
      roles: ["tab"],
      states: ["selected=true"],
      texts: ["Billing"],
      position: { index: 2, total: 4 },
    });
  });

  it("list item counts with and without comma", () => {
    expect(parseNvdaPhrase("list with 3 items")).toMatchObject({ roles: ["list"], messages: ["with 3 items"], texts: [] });
    expect(parseNvdaPhrase("list, with 1 item")).toMatchObject({ roles: ["list"], messages: ["with 1 item"] });
  });

  it("out-of and table messages", () => {
    expect(parseNvdaPhrase("out of list")).toMatchObject({ messages: ["out of list"], roles: [] });
    expect(parseNvdaPhrase("out of table")).toMatchObject({ messages: ["out of table"] });
    expect(parseNvdaPhrase("table, with 3 rows and 2 columns")).toMatchObject({
      roles: ["table"],
      messages: ["with 3 rows and 2 columns"],
    });
    expect(parseNvdaPhrase("No previous link")).toMatchObject({ messages: ["no previous link"] });
  });

  it("no next/previous only for browseMode.py item nouns", () => {
    expect(parseNvdaPhrase("No next heading at level 2")).toMatchObject({ messages: ["no next heading at level 2"], texts: [] });
    expect(parseNvdaPhrase("no previous edit field")).toMatchObject({ messages: ["no previous edit field"] });
    expect(parseNvdaPhrase("link, No next steps")).toMatchObject({ roles: ["link"], messages: [], texts: ["No next steps"] });
  });

  it("details messages", () => {
    expect(parseNvdaPhrase("button, has details, Help")).toMatchObject({ messages: ["has details"], texts: ["Help"] });
    expect(parseNvdaPhrase("button, has comment, Help")).toMatchObject({ messages: ["has comment"], texts: ["Help"] });
    expect(parseNvdaPhrase("has foot note")).toMatchObject({ messages: ["has foot note"], texts: [] });
    expect(parseNvdaPhrase("button, Has video")).toMatchObject({ roles: ["button"], messages: [], texts: ["Has video"] });
  });

  it("IA2-mutated roles", () => {
    for (const role of ["check menu item", "radio menu item", "menu button", "busy indicator"]) {
      expect(parseNvdaPhrase(`${role}, X`)).toMatchObject({ roles: [role], texts: ["X"] });
    }
  });

  it("release-2026.2 states and roles", () => {
    expect(parseNvdaPhrase("edit, protected, Password")).toMatchObject({ states: ["protected"], texts: ["Password"] });
    expect(parseNvdaPhrase("list item, draggable, dragging, Card")).toMatchObject({ states: ["draggable", "dragging"] });
    expect(parseNvdaPhrase("drop target")).toMatchObject({ states: ["droptarget=true"] });
    expect(parseNvdaPhrase("done dragging")).toMatchObject({ states: ["droptarget=false"] });
    for (const role of ["frame", "embedded object", "landmark", "video", "audio", "label", "caption", "note", "section", "header", "footer"]) {
      expect(parseNvdaPhrase(role).roles).toEqual([role]);
    }
  });

  it("heading level forms without commas", () => {
    expect(parseNvdaPhrase("heading level 2, Plans")).toMatchObject({ roles: ["heading"], level: 2, texts: ["Plans"] });
    expect(parseNvdaPhrase("heading 3, Plans")).toMatchObject({ roles: ["heading"], level: 3, texts: ["Plans"] });
  });

  it("is case-insensitive and collapses whitespace", () => {
    expect(parseNvdaPhrase("  CHECK   BOX ,  Not Checked , Opt in ")).toMatchObject({
      roles: ["check box"],
      states: ["checked=false"],
      texts: ["Opt in"],
    });
  });

  it("unknown tokens go to texts, in order", () => {
    expect(parseNvdaPhrase("Smith, button, John, clickable")).toMatchObject({
      roles: ["button"],
      states: ["clickable"],
      texts: ["Smith", "John"],
    });
  });

  it("does not throw on empty or garbage input", () => {
    for (const input of ["", " , , ", ",,,", "\u0000\uffff", "1 of", "of 2", "level", "🙂, ???"]) {
      expect(() => parseNvdaPhrase(input)).not.toThrow();
    }
    expect(parseNvdaPhrase("")).toEqual({ raw: "", roles: [], states: [], landmarks: [], messages: [], texts: [] });
    expect(parseNvdaPhrase(undefined as unknown as string).texts).toEqual([]);
  });
});
