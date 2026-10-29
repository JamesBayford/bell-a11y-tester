export const SNIPPET_MAX_LENGTH = 300;

// Plain ES5 source, injectable as-is. Serializes attributes only, so live `.value` (e.g. typed passwords) never appears.
export const snippetSource: string = `function snippet(el) {
  var max = ${SNIPPET_MAX_LENGTH};
  function scrub(n) {
    if (n.hasAttribute("value")) n.setAttribute("value", "[redacted]");
    if (n.localName === "textarea" && n.textContent !== "") n.textContent = "[redacted]";
    if (n.localName === "script") n.textContent = "";
    var kids = (n.localName === "template" ? n.content : n).children;
    for (var i = 0; i < kids.length; i++) scrub(kids[i]);
  }
  var clone = el.cloneNode(true);
  scrub(clone);
  var html = clone.outerHTML;
  if (html.length <= max) return html;
  var shallow = clone.cloneNode(false).outerHTML;
  var close = "</" + clone.localName + ">";
  var hasClose = shallow.slice(-close.length) === close;
  var open = hasClose ? shallow.slice(0, -close.length) : shallow;
  if (open.length >= max) return open.slice(0, max) + "\\u2026";
  var room = Math.max(0, max - open.length - (hasClose ? close.length : 0) - 1);
  return open + clone.innerHTML.slice(0, room) + "\\u2026" + (hasClose ? close : "");
}`;
