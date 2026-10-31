export const SNIPPET_MAX_LENGTH = 300;

// Plain ES5 source, injectable as-is. Serializes attributes only, so live `.value` (e.g. typed passwords) never appears.
// URL attributes lose query/fragment (may carry tokens) and javascript:/data: payloads, matching redactUrl.ts.
export const snippetSource: string = `function snippet(el) {
  var max = ${SNIPPET_MAX_LENGTH};
  var URL_ATTRS = ["href", "src", "action", "formaction", "poster", "cite", "background", "ping"];
  function stripUrl(v) {
    var t = v.replace(/^[\\u0000-\\u0020]+|[\\u0000-\\u0020]+$/g, "");
    var scheme = t.replace(/[\\t\\n\\r]/g, "").toLowerCase();
    if (scheme.indexOf("javascript:") === 0) return "javascript:[redacted]";
    if (scheme.indexOf("data:") === 0) return "data:[redacted]";
    // An authored in-page id; fragments carrying key=value pairs (e.g. #access_token=...) are redacted.
    if (t.charAt(0) === "#") return /[=&?]/.test(t) ? "#[redacted]" : v;
    var noUser = t.replace(/^((?:[a-z][a-z0-9+.\\-]*:)?\\/\\/)[^\\/?#]*@/i, "$1[redacted]@");
    if (noUser !== t) {
      t = noUser;
      v = noUser;
    }
    var q = t.indexOf("?");
    var h = t.indexOf("#");
    if (q === -1 && h === -1) return v;
    var hasQuery = q !== -1 && (h === -1 || q < h);
    return t.slice(0, hasQuery ? q : h) + (hasQuery ? "?[redacted]" : "") + (h !== -1 ? "#[redacted]" : "");
  }
  // Follows the HTML srcset split: a URL is a whitespace-free run, so commas inside data: URLs stay in the URL.
  function stripSrcset(v) {
    var out = [];
    var i = 0;
    while (i < v.length) {
      while (i < v.length && /[\\s,]/.test(v.charAt(i))) i++;
      if (i >= v.length) break;
      var s = i;
      while (i < v.length && !/\\s/.test(v.charAt(i))) i++;
      var url = v.slice(s, i);
      var desc = "";
      if (/,$/.test(url)) {
        url = url.replace(/,+$/, "");
      } else {
        s = i;
        while (i < v.length && v.charAt(i) !== ",") i++;
        desc = v.slice(s, i).replace(/^\\s+|\\s+$/g, "");
      }
      out.push(stripUrl(url) + (desc === "" ? "" : " " + desc));
    }
    return out.join(", ");
  }
  function scrubUrls(n) {
    var names = n.getAttributeNames();
    for (var a = 0; a < names.length; a++) {
      var name = names[a].toLowerCase();
      var v = n.getAttribute(names[a]);
      var next = v;
      if (URL_ATTRS.indexOf(name) !== -1 || /:href$/.test(name) || (name === "data" && n.localName === "object")) next = stripUrl(v);
      else if (name === "srcset" || name === "imagesrcset") next = stripSrcset(v);
      if (next !== v) n.setAttribute(names[a], next);
    }
  }
  function scrub(n) {
    if (n.hasAttribute("value")) n.setAttribute("value", "[redacted]");
    if (n.localName === "textarea" && n.textContent !== "") n.textContent = "[redacted]";
    if (n.localName === "script") n.textContent = "";
    scrubUrls(n);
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
