import { ARIA_ROLE_TO_NVDA_LABELS, NVDA_STATES } from "./nvdaVocab.en.js";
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

function normalizeText(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim().replace(/[.;:!?]+$/, "").trim();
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
function findNameRun(tokens: Token[], want: string): [number, number] | undefined {
  let vocabOnly: [number, number] | undefined;
  for (let i = 0; i < tokens.length; i++) {
    for (let j = i + 1; j <= tokens.length; j++) {
      const run = tokens.slice(i, j);
      const joined = run.map((t) => normalizeText(t.text)).join(", ");
      if (joined.length > want.length) break;
      if (joined !== want) continue;
      if (run.some((t) => t.pieces === null)) return [i, j];
      const rest = [...tokens.slice(0, i), ...tokens.slice(j)];
      if (vocabOnly === undefined && rest.every((t) => t.pieces !== null)) vocabOnly = [i, j];
    }
  }
  return vocabOnly;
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

export function matchExpectation(phrase: string, expected: SpeechExpectation): ExpectationResult {
  const tokens: Token[] = splitNvdaPhrase(phrase).map((text) => ({ text, pieces: classifyNvdaToken(text) }));
  const mismatches: ExpectationMismatch[] = [];
  let resolved = resolve(tokens);

  const wantName = expected.name === undefined ? "" : normalizeName(expected.name);
  if (wantName !== "") {
    const run = findNameRun(tokens, wantName);
    if (run === undefined) {
      mismatches.push({ field: "name", expected: expected.name ?? "", actual: resolved.texts.join(", ") || NONE });
    } else {
      resolved = resolve([...tokens.slice(0, run[0]), ...tokens.slice(run[1])]);
    }
  }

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
