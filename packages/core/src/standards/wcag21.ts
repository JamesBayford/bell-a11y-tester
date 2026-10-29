import type { ScId, SuccessCriterion, WcagLevel, WcagVersion } from "../types.js";

// Names and slugs sourced from https://www.w3.org/WAI/WCAG21/Understanding/ and https://www.w3.org/TR/WCAG21/.
const ROWS: readonly [ScId, string, string, WcagLevel, WcagVersion][] = [
  ["1.1.1", "Non-text Content", "non-text-content", "A", "2.0"],
  ["1.2.1", "Audio-only and Video-only (Prerecorded)", "audio-only-and-video-only-prerecorded", "A", "2.0"],
  ["1.2.2", "Captions (Prerecorded)", "captions-prerecorded", "A", "2.0"],
  ["1.2.3", "Audio Description or Media Alternative (Prerecorded)", "audio-description-or-media-alternative-prerecorded", "A", "2.0"],
  ["1.2.4", "Captions (Live)", "captions-live", "AA", "2.0"],
  ["1.2.5", "Audio Description (Prerecorded)", "audio-description-prerecorded", "AA", "2.0"],
  ["1.3.1", "Info and Relationships", "info-and-relationships", "A", "2.0"],
  ["1.3.2", "Meaningful Sequence", "meaningful-sequence", "A", "2.0"],
  ["1.3.3", "Sensory Characteristics", "sensory-characteristics", "A", "2.0"],
  ["1.3.4", "Orientation", "orientation", "AA", "2.1"],
  ["1.3.5", "Identify Input Purpose", "identify-input-purpose", "AA", "2.1"],
  ["1.4.1", "Use of Color", "use-of-color", "A", "2.0"],
  ["1.4.2", "Audio Control", "audio-control", "A", "2.0"],
  ["1.4.3", "Contrast (Minimum)", "contrast-minimum", "AA", "2.0"],
  ["1.4.4", "Resize Text", "resize-text", "AA", "2.0"],
  ["1.4.5", "Images of Text", "images-of-text", "AA", "2.0"],
  ["1.4.10", "Reflow", "reflow", "AA", "2.1"],
  ["1.4.11", "Non-text Contrast", "non-text-contrast", "AA", "2.1"],
  ["1.4.12", "Text Spacing", "text-spacing", "AA", "2.1"],
  ["1.4.13", "Content on Hover or Focus", "content-on-hover-or-focus", "AA", "2.1"],
  ["2.1.1", "Keyboard", "keyboard", "A", "2.0"],
  ["2.1.2", "No Keyboard Trap", "no-keyboard-trap", "A", "2.0"],
  ["2.1.4", "Character Key Shortcuts", "character-key-shortcuts", "A", "2.1"],
  ["2.2.1", "Timing Adjustable", "timing-adjustable", "A", "2.0"],
  ["2.2.2", "Pause, Stop, Hide", "pause-stop-hide", "A", "2.0"],
  ["2.3.1", "Three Flashes or Below Threshold", "three-flashes-or-below-threshold", "A", "2.0"],
  ["2.4.1", "Bypass Blocks", "bypass-blocks", "A", "2.0"],
  ["2.4.2", "Page Titled", "page-titled", "A", "2.0"],
  ["2.4.3", "Focus Order", "focus-order", "A", "2.0"],
  ["2.4.4", "Link Purpose (In Context)", "link-purpose-in-context", "A", "2.0"],
  ["2.4.5", "Multiple Ways", "multiple-ways", "AA", "2.0"],
  ["2.4.6", "Headings and Labels", "headings-and-labels", "AA", "2.0"],
  ["2.4.7", "Focus Visible", "focus-visible", "AA", "2.0"],
  ["2.5.1", "Pointer Gestures", "pointer-gestures", "A", "2.1"],
  ["2.5.2", "Pointer Cancellation", "pointer-cancellation", "A", "2.1"],
  ["2.5.3", "Label in Name", "label-in-name", "A", "2.1"],
  ["2.5.4", "Motion Actuation", "motion-actuation", "A", "2.1"],
  ["3.1.1", "Language of Page", "language-of-page", "A", "2.0"],
  ["3.1.2", "Language of Parts", "language-of-parts", "AA", "2.0"],
  ["3.2.1", "On Focus", "on-focus", "A", "2.0"],
  ["3.2.2", "On Input", "on-input", "A", "2.0"],
  ["3.2.3", "Consistent Navigation", "consistent-navigation", "AA", "2.0"],
  ["3.2.4", "Consistent Identification", "consistent-identification", "AA", "2.0"],
  ["3.3.1", "Error Identification", "error-identification", "A", "2.0"],
  ["3.3.2", "Labels or Instructions", "labels-or-instructions", "A", "2.0"],
  ["3.3.3", "Error Suggestion", "error-suggestion", "AA", "2.0"],
  ["3.3.4", "Error Prevention (Legal, Financial, Data)", "error-prevention-legal-financial-data", "AA", "2.0"],
  ["4.1.1", "Parsing", "parsing", "A", "2.0"],
  ["4.1.2", "Name, Role, Value", "name-role-value", "A", "2.0"],
  ["4.1.3", "Status Messages", "status-messages", "AA", "2.1"],
];

// AODA IASR s.14 exempts live captions and pre-recorded audio description.
const AODA_EXEMPT: ReadonlySet<string> = new Set(["1.2.4", "1.2.5"]);

export const WCAG21_AA: readonly SuccessCriterion[] = ROWS.map(([sc, name, slug, level, introducedIn]) => ({
  sc,
  name,
  level,
  introducedIn,
  en301549: `9.${sc}`,
  aodaRequired: introducedIn === "2.0" && !AODA_EXEMPT.has(sc),
  understandingUrl: `https://www.w3.org/WAI/WCAG21/Understanding/${slug}.html`,
}));

const BY_SC: ReadonlyMap<string, SuccessCriterion> = new Map(WCAG21_AA.map((c) => [c.sc, c]));

export function getCriterion(sc: string): SuccessCriterion | undefined {
  return BY_SC.get(sc);
}

export function isWcag21AA(sc: string): sc is ScId {
  return BY_SC.has(sc);
}
