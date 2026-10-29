import type { ElementHandle } from "playwright";

// Plain ES5 source so it survives any TS/bundler transform and can be injected as-is (CDP, extension picker).
export const uniqueSelectorSource: string = `function uniqueSelector(el) {
  var root = el.getRootNode();
  function isUnique(sel, target) {
    try {
      var found = root.querySelectorAll(sel);
      return found.length === 1 && found[0] === target;
    } catch (e) {
      return false;
    }
  }
  function idSelector(node) {
    if (!node.id) return null;
    var sel = "#" + CSS.escape(node.id);
    return isUnique(sel, node) ? sel : null;
  }
  var byId = idSelector(el);
  if (byId) return byId;
  var attrs = ["data-testid", "data-test", "data-qa"];
  for (var i = 0; i < attrs.length; i++) {
    var v = el.getAttribute(attrs[i]);
    if (v === null) continue;
    var sel = "[" + attrs[i] + '="' + CSS.escape(v) + '"]';
    if (isUnique(sel, el)) return sel;
  }
  if (el.localName === "html" || el.localName === "body") return el.localName;
  var segments = [];
  var anchor = null;
  var node = el;
  while (node && node.nodeType === 1) {
    if (node !== el) {
      anchor = node.localName === "html" || node.localName === "body" ? node.localName : idSelector(node);
      if (anchor) break;
    }
    var n = 1;
    for (var sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
      if (sib.localName === node.localName) n++;
    }
    segments.push(CSS.escape(node.localName) + ":nth-of-type(" + n + ")");
    node = node.parentElement;
  }
  var prefix = anchor ? anchor + " " : "";
  for (var k = 1; k <= segments.length; k++) {
    var candidate = prefix + segments.slice(0, k).reverse().join(" > ");
    if (isUnique(candidate, el)) return candidate;
  }
  return (anchor ? anchor + " > " : "") + segments.slice().reverse().join(" > ");
}`;

// Playwright re-serializes via toString(), which returns the original source text.
const uniqueSelectorFn = new Function(`return (${uniqueSelectorSource});`)() as (el: Element) => string;

export async function uniqueSelector(element: ElementHandle<Element>): Promise<string> {
  return element.evaluate(uniqueSelectorFn);
}
