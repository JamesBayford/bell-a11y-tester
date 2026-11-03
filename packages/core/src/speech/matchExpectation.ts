import { ARIA_ROLE_TO_NVDA_LABELS, NVDA_STATES, NVDA_SYMBOLS } from "./nvdaVocab.en.js";
import { classifyNvdaToken, splitNvdaPhrase, type NvdaPiece } from "./parseNvda.js";

export interface SpeechExpectation {
  /** Exact accessible name expected in speech. */
  name?: string;
  /** ARIA role, e.g. "listbox" or a landmark such as "main". */
  role?: string;
  /** Normalized ("expanded=false") or NVDA labels ("collapsed"). */
  states?: string[];
  level?: number;
}

export interface ExpectationMismatch {
  field: "name" | "role" | "state" | "level";
  expected: string;
  actual: string;
}

export interface ExpectationResult {
  ok: boolean;
  mismatches: ExpectationMismatch[];
}

interface Token {
  text: string;
  pieces: NvdaPiece[] | null;
}

interface Resolved {
  roles: string[];
  states: string[];
  level?: number;
  landmarks: string[];
  texts: string[];
}

const NONE = "(none)";
// None of the symbols are special inside a character class.
const SYMBOL_RE = new RegExp(`[${Object.keys(NVDA_SYMBOLS).join("")}]`, "g");

function normalizeText(s: string): string {
  return s
    .replace(SYMBOL_RE, (sym) => ` ${NVDA_SYMBOLS[sym] ?? sym} `)
    // NVDA says an in-word "." as "dot" ("IMG_1234.jpg" -> "IMG 1234 dot jpg") and "_" as a pause.
    .replace(/(?<=\S)\.(?=[a-z])/gi, " dot ")
    .replace(/_/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.;:!?]+$/, "")
    .trim();
}

function normalizeName(name: string): string {
  return name
    .split(",")
    .map(normalizeText)
    .filter((part) => part.length > 0)
    .join(", ");
}

function canonicalState(state: string): string {
  const s = state.toLowerCase().replace(/\s+/g, " ").trim();
  return NVDA_STATES[s] ?? s;
}

const stateAttr = (value: string): string => value.split("=")[0] ?? value;

const hasKind = (token: Token | undefined, kind: NvdaPiece["kind"]): boolean =>
  token?.pieces?.some((p) => p.kind === kind) ?? false;

// A run made only of vocab words (e.g. "Required") is the name only if no free text is left elsewhere.
// Spaces are ignored because NVDA's builtin dictionary splits words ("iPhone" -> "i Phone", "A11y" -> "A 11y").
// Commas are ignored because NVDA splits a name made of several text nodes ("Plans, Manage your account").
// Other punctuation is ignored because NVDA's default level silences it ("—", "-", "…").
// Returns every occurrence: a name can be spoken twice ("Plans, region, Plans, heading, level 2").
const nameKey = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, "");

function findNameRuns(tokens: Token[], want: string): [number, number][] {
  const wantKey = nameKey(want);
  if (wantKey === "") return [];
  const runs: [number, number][] = [];
  let vocabOnly: [number, number] | undefined;
  for (let i = 0; i < tokens.length; i++) {
    for (let j = i + 1; j <= tokens.length; j++) {
      const run = tokens.slice(i, j);
      const key = nameKey(run.map((t) => normalizeText(t.text)).join(""));
      if (key.length > wantKey.length) break;
      if (key !== wantKey) continue;
      if (run.some((t) => t.pieces === null)) {
        runs.push([i, j]);
        break;
      }
      const rest = [...tokens.slice(0, i), ...tokens.slice(j)];
      if (vocabOnly === undefined && rest.every((t) => t.pieces !== null)) vocabOnly = [i, j];
    }
  }
  return runs.length > 0 ? runs : vocabOnly === undefined ? [] : [vocabOnly];
}

// NVDA speaks states right after the role (before it for links), so that role wins when several role words appear.
function isAnchoredRole(tokens: Token[], i: number, label: string): boolean {
  const own = hasKind(tokens[i], "state") || hasKind(tokens[i], "level");
  const next = hasKind(tokens[i + 1], "state") || hasKind(tokens[i + 1], "level");
  const prev = label === "link" && hasKind(tokens[i - 1], "state");
  return own || next || prev;
}

function isAnchoredState(tokens: Token[], i: number): boolean {
  const prevIsRole = hasKind(tokens[i - 1], "role");
  const nextIsLink = tokens[i + 1]?.pieces?.some((p) => p.kind === "role" && p.value === "link") ?? false;
  return hasKind(tokens[i], "role") || prevIsRole || nextIsLink;
}

// NVDA speaks one value per state; prefer the value anchored to the role, else the first seen.
function pickStateValues(tokens: Token[]): Map<string, string> {
  const first = new Map<string, string>();
  const anchored = new Map<string, string>();
  tokens.forEach((token, i) => {
    for (const p of token.pieces ?? []) {
      if (p.kind !== "state") continue;
      const attr = stateAttr(p.value);
      if (!first.has(attr)) first.set(attr, p.value);
      if (!anchored.has(attr) && isAnchoredState(tokens, i)) anchored.set(attr, p.value);
    }
  });
  return new Map([...first, ...anchored]);
}

function resolve(tokens: Token[]): Resolved {
  const out: Resolved = { roles: [], states: [], landmarks: [], texts: [] };
  const roleTokens: { label: string; anchored: boolean }[] = [];
  const stateValues = pickStateValues(tokens);

  tokens.forEach((token, i) => {
    const pieces = token.pieces;
    const conflicts = pieces?.some((p) => p.kind === "state" && stateValues.get(stateAttr(p.value)) !== p.value);
    if (pieces === null || conflicts) {
      out.texts.push(token.text);
      return;
    }
    for (const p of pieces) {
      if (p.kind === "role") {
        roleTokens.push({ label: p.value, anchored: isAnchoredRole(tokens, i, p.value) });
        if (p.level !== undefined) out.level = p.level;
      } else if (p.kind === "state") {
        out.states.push(p.value);
      } else if (p.kind === "landmark") {
        out.landmarks.push(p.value);
      } else if (p.kind === "level") {
        out.level = p.level;
      }
    }
  });

  const anchored = roleTokens.filter((r) => r.anchored);
  out.roles = (roleTokens.length > 1 && anchored.length > 0 ? anchored : roleTokens).map((r) => r.label);
  return out;
}

type TokenKind = "text" | "attr" | "role" | "other";

function tokenKind(token: Token): TokenKind {
  const pieces = token.pieces;
  if (pieces === null) return "text";
  if (pieces.some((p) => p.kind === "role" || p.kind === "landmark")) return "role";
  return pieces.every((p) => p.kind === "state" || p.kind === "level" || p.kind === "position") ? "attr" : "other";
}

function satisfiesRole(token: Token | undefined, want: string): boolean {
  const labels = ARIA_ROLE_TO_NVDA_LABELS[want] ?? [];
  return token?.pieces?.some((p) => (p.kind === "role" && labels.includes(p.value)) || (p.kind === "landmark" && p.value === want)) ?? false;
}

const isLink = (token: Token | undefined): boolean => token?.pieces?.some((p) => p.kind === "role" && p.value === "link") ?? false;

const NESTED_INTERACTIVE = new Set(["link", "button"]);

// A link/button role token, optionally with its states (e.g. "visited link").
const isNestedInteractive = (token: Token | undefined): boolean => {
  const pieces = token?.pieces ?? [];
  return (
    pieces.some((p) => p.kind === "role") &&
    pieces.every((p) => p.kind === "state" || (p.kind === "role" && NESTED_INTERACTIVE.has(p.value)))
  );
};

// Focus mode speaks "name, role, states", browse mode "role, states, name" (links: "states, link, name"),
// so a role belongs to the name only across state/level/position tokens. A role directly after other free
// text is that text's role (e.g. "First link, link, Second link"), never a later name's.
// A heading wrapping a link/button is spoken "Name, same page, link, heading, level 3": a heading after the
// name also owns it across exactly one link/button role token plus state/level/position tokens.
function announcementBlock(tokens: Token[], [i, j]: [number, number], wantRole: string | undefined): Token[] {
  const kinds = tokens.map(tokenKind);
  const onlyAttrs = (from: number, to: number) => kinds.slice(from, to).every((k) => k === "attr");
  const acrossNested = (r: number): boolean => {
    const gap = tokens.slice(j, r);
    const nested = gap.filter(isNestedInteractive).length;
    return nested === 1 && gap.every((t, k) => kinds[j + k] === "attr" || isNestedInteractive(t));
  };
  const owns = (r: number): boolean => {
    if (r >= j) return onlyAttrs(j, r) || (satisfiesRole(tokens[r], "heading") && acrossNested(r));
    if (!onlyAttrs(r + 1, i)) return false;
    let k = r - 1;
    while (kinds[k] === "attr") k--;
    return kinds[k] !== "text";
  };
  // Ties go to the role after the name (focus-mode order).
  const distance = (r: number) => (r >= j ? r - j : i - r - 0.5);
  const roleIndexes = kinds.flatMap((k, r) => ((r < i || r >= j) && k === "role" && owns(r) ? [r] : []));
  const wanted = wantRole === undefined ? [] : roleIndexes.filter((r) => satisfiesRole(tokens[r], wantRole));
  const r = (wanted.length > 0 ? wanted : roleIndexes).sort((a, b) => distance(a) - distance(b))[0];

  let start = r === undefined ? i : Math.min(i, r);
  let end = r === undefined ? j - 1 : Math.max(j - 1, r);
  if (r !== undefined && r < i && isLink(tokens[r])) {
    while (kinds[start - 1] === "attr") start--;
  }
  // NVDA speaks a combo box's value between its role and its states ("Province, combo box, Ontario, collapsed").
  if (r !== undefined && r >= j && satisfiesRole(tokens[r], "combobox") && kinds[r + 1] === "text" && kinds[r + 2] === "attr") {
    end = r + 1;
  }
  while (kinds[end + 1] === "attr") end++;
  return [...tokens.slice(start, i), ...tokens.slice(j, end + 1)];
}

export function matchExpectation(phrase: string, expected: SpeechExpectation): ExpectationResult {
  const tokens: Token[] = splitNvdaPhrase(phrase).map((text) => ({ text, pieces: classifyNvdaToken(text) }));
  const wantName = expected.name === undefined ? "" : normalizeName(expected.name);
  if (wantName === "") return check(resolve(tokens), expected, []);
  const runs = findNameRuns(tokens, wantName);
  if (runs.length === 0) {
    const nameMiss = { field: "name" as const, expected: expected.name ?? "", actual: resolve(tokens).texts.join(", ") || NONE };
    return check(resolve(tokens), expected, [nameMiss]);
  }
  const wantRole = expected.role?.toLowerCase().trim();
  let best: ExpectationResult | undefined;
  for (const run of runs) {
    const result = check(resolve(announcementBlock(tokens, run, wantRole)), expected, []);
    if (result.ok) return result;
    if (best === undefined || result.mismatches.length < best.mismatches.length) best = result;
  }
  return best as ExpectationResult;
}

function check(resolved: Resolved, expected: SpeechExpectation, mismatches: ExpectationMismatch[]): ExpectationResult {
  if (expected.role !== undefined) {
    const want = expected.role.toLowerCase().trim();
    const labels = ARIA_ROLE_TO_NVDA_LABELS[want] ?? [];
    if (!resolved.roles.some((r) => labels.includes(r)) && !resolved.landmarks.includes(want)) {
      const actual = [...resolved.roles, ...resolved.landmarks.map((l) => `${l} landmark`)];
      mismatches.push({ field: "role", expected: expected.role, actual: actual.join(", ") || NONE });
    }
  }

  for (const state of expected.states ?? []) {
    if (!resolved.states.includes(canonicalState(state))) {
      mismatches.push({ field: "state", expected: state, actual: resolved.states.join(", ") || NONE });
    }
  }

  if (expected.level !== undefined && resolved.level !== expected.level) {
    mismatches.push({ field: "level", expected: String(expected.level), actual: resolved.level === undefined ? NONE : String(resolved.level) });
  }

  return { ok: mismatches.length === 0, mismatches };
}
