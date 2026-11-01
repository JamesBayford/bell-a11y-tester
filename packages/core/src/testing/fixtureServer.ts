import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

export interface FixtureServer {
  /** http://127.0.0.1:<port>/<name> */
  url(name: string): string;
  /** Every request received, in order. */
  readonly requests: { method: string; path: string }[];
  /** Extra pages by file name; served before files in dir. */
  readonly pages: Map<string, string>;
  close(): Promise<void>;
}

const PAGE_PATH = /^\/([\w-]+\.html)$/;

/** Serves dir/*.html and `pages` on GET; any other method gets 200 so a submit that slipped through shows in `requests`. */
export async function startFixtureServer(dir: string): Promise<FixtureServer> {
  const requests: { method: string; path: string }[] = [];
  const pages = new Map<string, string>();
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const method = req.method ?? "";
    requests.push({ method, path: pathname });
    req.resume();
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(200, { "content-type": "text/plain" }).end("saved");
      return;
    }
    const send = (body: string | undefined) => {
      if (body === undefined) res.writeHead(404).end();
      else res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
    };
    const name = PAGE_PATH.exec(pathname)?.[1];
    if (name === undefined) return send(undefined);
    const inline = pages.get(name);
    if (inline !== undefined) return send(inline);
    readFile(path.join(dir, name), "utf8").then(send, () => send(undefined));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: (name) => `http://127.0.0.1:${port}/${name}`,
    requests,
    pages,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
