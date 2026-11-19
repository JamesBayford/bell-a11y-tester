// Serves the demo page at http://127.0.0.1:4173/ so the "bad" and "fixed" versions share one URL (and one history).
// Usage: node scripts/demo-server.mjs [bad|fixed]   (DEMO_PORT overrides the port)
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const mode = process.argv[2] ?? "bad";
if (mode !== "bad" && mode !== "fixed") {
  console.error('Usage: node scripts/demo-server.mjs [bad|fixed]');
  process.exit(2);
}
const port = Number(process.env.DEMO_PORT ?? 4173);
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "demo");
const FILES = {
  "/": { file: `${mode}.html`, type: "text/html; charset=utf-8" },
  "/index.html": { file: `${mode}.html`, type: "text/html; charset=utf-8" },
  "/phone.svg": { file: "phone.svg", type: "image/svg+xml" },
};

const server = http.createServer(async (req, res) => {
  const entry = FILES[new URL(req.url ?? "/", "http://localhost").pathname];
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405).end();
    return;
  }
  if (entry === undefined) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
    return;
  }
  const body = await readFile(path.join(dir, entry.file));
  res.writeHead(200, { "content-type": entry.type, "cache-control": "no-store" }).end(req.method === "HEAD" ? undefined : body);
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Demo page (${mode === "bad" ? "with defects" : "fixed"}): http://127.0.0.1:${port}/`);
  console.log("Press Ctrl+C to stop.");
});
