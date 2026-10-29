import { randomInt } from "node:crypto";

const MARKER_WORDS = [
  "amber", "birch", "cobalt", "delta", "ember", "fjord", "granite", "harbor",
  "indigo", "juniper", "kestrel", "lantern", "meadow", "nectar", "orchid", "pebble",
];

// Letters only: NVDA reads digits and symbols unpredictably.
export function uniqueMarker(): string {
  const words = Array.from({ length: 3 }, () => MARKER_WORDS[randomInt(MARKER_WORDS.length)]);
  return `Bell Tester ${words.join(" ")}`;
}
