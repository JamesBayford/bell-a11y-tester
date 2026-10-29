import { chromium, type Browser } from "playwright";
import { NvdaDriver } from "@bell-a11y/core";

const HTML = `<!doctype html><html lang="en"><head><title>Bell A11y NVDA smoke</title></head><body><p>Smoke start</p><main><h1>Smoke heading</h1><button>Smoke button</button></main></body></html>`;
const EXPECTED = ["smoke heading", "smoke button"];

async function main(): Promise<number> {
  if (process.platform !== "win32") {
    console.error("smoke:nvda only runs on Windows.");
    return 1;
  }

  const driver = new NvdaDriver();
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ headless: false });
    const page = await browser.newPage();
    await page.setContent(HTML);

    await driver.start();
    await driver.focusWebContent(page);
    await driver.clearLog();

    await driver.next("heading");
    await driver.next("item");

    const log = await driver.spokenLog();
    console.log(`NVDA ${driver.version} spoken phrase log:`);
    for (const phrase of log) console.log(`  ${JSON.stringify(phrase)}`);

    const spoken = log.join(" ").toLowerCase();
    const missing = EXPECTED.filter((text) => !spoken.includes(text));
    if (missing.length > 0) {
      console.error(`FAIL: missing from spoken log: ${missing.join(", ")}`);
      return 1;
    }
    console.log("PASS: NVDA announced the heading and the button.");
    return 0;
  } finally {
    await driver.stop().catch((error: unknown) => console.error("Failed to stop NVDA:", error));
    await browser?.close().catch((error: unknown) => console.error("Failed to close browser:", error));
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error("smoke:nvda failed:", error);
  process.exitCode = 1;
}
