import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NvdaDriver } from "../drivers/NvdaDriver.js";
import { matchExpectation, type SpeechExpectation } from "../speech/matchExpectation.js";
import { withSession } from "./session.js";

const HTML = `<!doctype html>
<html lang="en">
<head><title>Bell A11y session fixture</title></head>
<body>
  <h1>Page heading</h1>
  <nav aria-label="Primary"><a href="#home">Home link</a></nav>
  <div id="tile">
    <h2>Fibe TV tile</h2>
    <a href="#watch">Watch now</a>
    <button type="button">Add to plan</button>
  </div>
</body>
</html>`;

let server: Server;
let url: string;

// Every phrase must match, so leaked sentinel or late focus speech fails the test.
function expectSpoken(phrases: string[], expected: SpeechExpectation): void {
  const results = phrases.map((phrase) => matchExpectation(phrase, expected));
  const detail = `phrases ${JSON.stringify(phrases)} mismatches ${JSON.stringify(results.map((r) => r.mismatches))}`;
  expect(phrases.length, detail).toBeGreaterThan(0);
  expect(results.every((r) => r.ok), detail).toBe(true);
}

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(HTML);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("withSession with NVDA", () => {
  it("enterScope puts NVDA's browse cursor and DOM focus just before the scope", async () => {
    await withSession({ url, scope: "#tile", driver: new NvdaDriver() }, async (s) => {
      await s.enterScope();
      expectSpoken(await s.driver.next("heading"), { name: "Fibe TV tile", role: "heading", level: 2 });

      await s.enterScope();
      expectSpoken(await s.driver.press("Tab"), { name: "Watch now", role: "link" });
    });
  });

  it("enterScope without a scope puts NVDA at the top of the page", async () => {
    await withSession({ url, driver: new NvdaDriver() }, async (s) => {
      await s.driver.next("heading");
      await s.driver.next("heading");
      await s.enterScope();
      expectSpoken(await s.driver.next("heading"), { name: "Page heading", role: "heading", level: 1 });
    });
  });
});
