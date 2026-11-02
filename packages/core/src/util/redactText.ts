import { redactUrl } from "./redactUrl.js";

const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

/** Replaces every URL in free text (speech, names) with its redacted form. */
export const redactText = (text: string): string =>
  text.replace(URL_IN_TEXT, (match) => {
    // Sentence/speech punctuation after a URL is not part of it (NVDA joins parts with ", ").
    const trail = /[.,;:!?)\]]+$/.exec(match)?.[0] ?? "";
    return redactUrl(match.slice(0, match.length - trail.length)) + trail;
  });
