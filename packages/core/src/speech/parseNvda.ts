import { NVDA_LANDMARKS, NVDA_MESSAGES, NVDA_ROLES, NVDA_STATES, NVDA_UNLABELED_ROLES } from "./nvdaVocab.en.js";

export interface ParsedAnnouncement {
  raw: string;
  /** NVDA role labels (lowercase), e.g. "check box". */
  roles: string[];
  states: string[];
  level?: number;
  position?: { index: number; total: number };
  landmarks: string[];
  /** Navigation/structure messages such as "no next heading", "out of list", "with 3 items", "has details". */
  messages: string[];
  /** Remaining tokens (name/value/description), original casing, in order. */
  texts: string[];
}

export type NvdaPiece =
  | { kind: "role"; value: string; level?: number }
  | { kind: "state" | "landmark" | "message"; value: string }
  | { kind: "level"; level: number }
  | { kind: "position"; index: number; total: number };

function classifySegment(segment: string): NvdaPiece[] {
  const pieces: NvdaPiece[] = [];
  if (NVDA_ROLES.has(segment)) {
    const headingLevel = /^heading ([1-6])$/.exec(segment);
    pieces.push(headingLevel ? { kind: "role", value: "heading", level: Number(headingLevel[1]) } : { kind: "role", value: segment });
  }
  const unlabeled = NVDA_UNLABELED_ROLES[segment];
  if (unlabeled !== undefined) pieces.push({ kind: "role", value: unlabeled });
  const landmark = NVDA_LANDMARKS[segment];
  if (landmark !== undefined) pieces.push({ kind: "landmark", value: landmark });
  const state = NVDA_STATES[segment];
  if (state !== undefined) pieces.push({ kind: "state", value: state });
  if (pieces.length > 0) return pieces;

  const level = NVDA_MESSAGES.level.exec(segment);
  if (level) return [{ kind: "level", level: Number(level[1]) }];
  const position = NVDA_MESSAGES.position.exec(segment);
  if (position) return [{ kind: "position", index: Number(position[1]), total: Number(position[2]) }];
  const isMessage =
    NVDA_MESSAGES.noNextOrPrevious.test(segment) ||
    NVDA_MESSAGES.outOf.test(segment) ||
    NVDA_MESSAGES.itemCount.test(segment) ||
    NVDA_MESSAGES.tableSize.test(segment) ||
    NVDA_MESSAGES.hasDetails.test(segment) ||
    NVDA_MESSAGES.imageDescriptionHint.test(segment);
  return isMessage ? [{ kind: "message", value: segment }] : [];
}

/** Splits a phrase into ", "-separated tokens with whitespace collapsed; never throws. */
export function splitNvdaPhrase(phrase: string): string[] {
  const raw = typeof phrase === "string" ? phrase : "";
  return raw
    .split(",")
    .map((t) => t.replace(/\s+/g, " ").trim())
    // U+FFFC stands in for an embedded object (e.g. an unnamed svg in a link) and is not a name.
    .filter((t) => t.replace(/\uFFFC/g, "").trim().length > 0);
}

/** Classifies one token by vocabulary only; null means it is free text (name/value/description). */
export function classifyNvdaToken(token: string): NvdaPiece[] | null {
  const lower = token.toLowerCase();
  const whole = classifySegment(lower);
  if (whole.length > 0) return whole;
  // Splits e.g. "heading level 2" or "visited link" into known segments; null if any word is left over.
  const words = lower.split(" ");
  const pieces: NvdaPiece[] = [];
  let i = 0;
  while (i < words.length) {
    let matched = false;
    for (let end = words.length; end > i; end--) {
      const found = classifySegment(words.slice(i, end).join(" "));
      if (found.length > 0) {
        pieces.push(...found);
        i = end;
        matched = true;
        break;
      }
    }
    if (!matched) return null;
  }
  return pieces;
}

export function parseNvdaPhrase(phrase: string): ParsedAnnouncement {
  const raw = typeof phrase === "string" ? phrase : "";
  const result: ParsedAnnouncement = { raw, roles: [], states: [], landmarks: [], messages: [], texts: [] };

  for (const token of splitNvdaPhrase(raw)) {
    const pieces = classifyNvdaToken(token);
    if (pieces === null) {
      result.texts.push(token);
      continue;
    }
    for (const p of pieces) {
      switch (p.kind) {
        case "role":
          result.roles.push(p.value);
          if (p.level !== undefined) result.level = p.level;
          break;
        case "state":
          result.states.push(p.value);
          break;
        case "landmark":
          result.landmarks.push(p.value);
          break;
        case "message":
          result.messages.push(p.value);
          break;
        case "level":
          result.level = p.level;
          break;
        case "position":
          result.position = { index: p.index, total: p.total };
          break;
      }
    }
  }
  return result;
}
