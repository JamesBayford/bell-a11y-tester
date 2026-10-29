import { describe, expect, it } from "vitest";
import { uniqueMarker } from "./marker.js";

describe("uniqueMarker", () => {
  it("uses letters and spaces only and differs between calls", () => {
    const markers = Array.from({ length: 5 }, () => uniqueMarker());
    for (const marker of markers) expect(marker).toMatch(/^[A-Za-z ]+$/);
    expect(new Set(markers).size).toBeGreaterThan(1);
  });
});
