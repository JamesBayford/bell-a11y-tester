import { describe, expect, expectTypeOf, it } from "vitest";
import {
  CHECK_IDS,
  OUTCOMES,
  SEVERITIES,
  type CheckId,
  type Outcome,
  type RunResult,
  type ScId,
  type Severity,
} from "./index.js";

describe("type unions", () => {
  it("CheckId matches the expected literals", () => {
    expectTypeOf<CheckId>().toEqualTypeOf<
      "tabOrder" | "headings" | "landmarks" | "forms" | "quickNav" | "widgets" | "axe" | "links"
    >();
  });

  it("Severity matches the expected literals", () => {
    expectTypeOf<Severity>().toEqualTypeOf<"critical" | "serious" | "moderate" | "minor">();
  });

  it("Outcome matches the expected literals", () => {
    expectTypeOf<Outcome>().toEqualTypeOf<"fail" | "advisory" | "needs-review">();
  });

  it("ScId accepts numeric SC ids and rejects malformed ones", () => {
    expectTypeOf<"1.3.1">().toMatchTypeOf<ScId>();
    // @ts-expect-error letter "l" is not a number
    const bad: ScId = "1.3.l";
    expectTypeOf(bad).toEqualTypeOf<ScId>();
  });

  it("RunResult schemaVersion is the literal 1", () => {
    expectTypeOf<RunResult["schemaVersion"]>().toEqualTypeOf<1>();
  });
});

describe("const arrays", () => {
  it("CHECK_IDS has the expected order", () => {
    expect(CHECK_IDS).toEqual(["tabOrder", "headings", "landmarks", "forms", "quickNav", "widgets", "axe", "links"]);
  });

  it("SEVERITIES is ordered critical to minor", () => {
    expect(SEVERITIES).toEqual(["critical", "serious", "moderate", "minor"]);
  });

  it("OUTCOMES has the expected order", () => {
    expect(OUTCOMES).toEqual(["fail", "advisory", "needs-review"]);
  });
});
