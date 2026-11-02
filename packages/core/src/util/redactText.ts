import { redactUrl } from "./redactUrl.js";

const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

/** Replaces every URL in free text (speech, names) with its redacted form. */
export const redactText = (text: string): string => text.replace(URL_IN_TEXT, (u) => redactUrl(u));
