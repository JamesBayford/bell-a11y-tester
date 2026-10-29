import { X509Certificate } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createServer, type TLSSocket } from "node:tls";
import { nvda } from "@guidepup/guidepup";

const HOST = "127.0.0.1";
const NVDA_DEFAULT_PORT = 6837;
const DEFAULT_FOLLOWER_JOIN_TIMEOUT_MS = 30_000;
const JOIN_DEADLINE_MS = 10_000;
const MAX_CONNECTIONS = 8;
const MAX_LINE_LENGTH = 1024 * 1024;
const PING_INTERVAL_MS = 300_000;
const MIN_CERT_VALIDITY_MS = 24 * 60 * 60 * 1000;

export interface LoopbackRelayOptions {
  certPem: Buffer | string;
  keyPem: Buffer | string;
  channel: string;
  port?: number;
  followerJoinTimeoutMs?: number;
}

export interface LoopbackRelay {
  address(): AddressInfo;
  close(): Promise<void>;
  // Resolves when NVDA (the follower) joins; rejects if a master waits longer than followerJoinTimeoutMs or on close().
  followerJoined: Promise<void>;
  /** Returns and clears NVDA's speech since the last cancel/clear, one entry per speak message. */
  takeSpeech(): string[];
  clearSpeech(): void;
}

export interface NvdaRelayCert {
  certPem: string;
  keyPem: string;
  fingerprint: string;
}

interface Client {
  id: number;
  socket: TLSSocket;
  state: "new" | "pending" | "joined" | "closing";
  connectionType: unknown;
  protocolVersion: number;
  joinTimer?: NodeJS.Timeout;
}

interface Extras {
  origin?: number;
  clients?: unknown[];
  client?: unknown;
}

type Message = Record<string, unknown>;

export function startLoopbackRelay(opts: LoopbackRelayOptions): Promise<LoopbackRelay> {
  const port = opts.port ?? NVDA_DEFAULT_PORT;
  const followerJoinTimeoutMs = opts.followerJoinTimeoutMs ?? DEFAULT_FOLLOWER_JOIN_TIMEOUT_MS;
  const clients = new Set<Client>();
  let nextId = 1;
  let speech: string[] = [];
  let closing = false;

  let resolveFollowerJoined!: () => void;
  let rejectFollowerJoined!: (error: Error) => void;
  const followerJoined = new Promise<void>((resolveJoin, rejectJoin) => {
    resolveFollowerJoined = resolveJoin;
    rejectFollowerJoined = rejectJoin;
  });
  // Avoid an unhandled rejection when no caller awaits followerJoined.
  followerJoined.catch(() => undefined);
  let followerTimer: NodeJS.Timeout | undefined;
  let followerTimedOut = false;

  function onFollowerTimeout(): void {
    followerTimedOut = true;
    rejectFollowerJoined(
      new Error(`NVDA did not connect to the loopback relay within ${followerJoinTimeoutMs / 1000}s`),
    );
    for (const c of clients) {
      if (c.state === "pending") c.socket.destroy();
    }
  }

  const describe = (client: Client) => ({ id: client.id, connection_type: client.connectionType });
  const joinedOthers = (self: Client) => [...clients].filter((c) => c !== self && c.state === "joined");

  // Mirrors NVDA server.py Client.send: origin/clients/client only for protocol version > 1.
  function send(recipient: Client, message: Message, extras: Extras = {}): void {
    if (!recipient.socket.writable) return;
    const out: Message = { ...message };
    if (recipient.protocolVersion > 1) {
      if (extras.origin !== undefined) out.origin = extras.origin;
      if (extras.clients !== undefined && extras.clients.length > 0) out.clients = extras.clients;
      if (extras.client !== undefined) out.client = extras.client;
    }
    recipient.socket.write(`${JSON.stringify(out)}\n`);
  }

  function sendChannelJoined(client: Client): void {
    const members = joinedOthers(client);
    send(
      client,
      { type: "channel_joined", channel: opts.channel, user_ids: members.map((m) => m.id) },
      { clients: members.map(describe) },
    );
  }

  function handleJoin(client: Client, message: Message): void {
    clearTimeout(client.joinTimer);
    if (message.channel !== opts.channel) {
      send(client, { type: "error", message: "incorrect_password" });
      client.state = "closing";
      client.socket.end();
      return;
    }
    client.connectionType = message.connection_type;
    const isMaster = client.connectionType === "master";
    const hasFollower = [...clients].some((c) => c.state === "joined" && c.connectionType !== "master");
    if (isMaster && !hasFollower) {
      if (followerTimedOut) {
        client.state = "closing";
        client.socket.destroy();
        return;
      }
      // Guidepup treats channel_joined as "NVDA ready", so hold it until NVDA itself has joined.
      client.state = "pending";
      followerTimer ??= setTimeout(onFollowerTimeout, followerJoinTimeoutMs);
      return;
    }
    if (!isMaster) {
      clearTimeout(followerTimer);
      followerTimer = undefined;
      resolveFollowerJoined();
    }

    const previouslyJoined = joinedOthers(client);
    const released = isMaster ? [] : [...clients].filter((c) => c.state === "pending");
    const newcomers = [client, ...released];
    for (const c of newcomers) c.state = "joined";
    for (const c of newcomers) sendChannelJoined(c);
    for (const c of newcomers) {
      for (const other of previouslyJoined) {
        send(other, { type: "client_joined", user_id: c.id }, { origin: c.id, client: describe(c) });
      }
    }
  }

  // Same normalisation as guidepup NVDAClient, minus its empty parts.
  function recordSpeech(message: Message): void {
    if (message.type === "cancel") {
      speech = [];
    } else if (message.type === "speak" && Array.isArray(message.sequence)) {
      const parts = message.sequence
        .filter((part): part is string => typeof part === "string")
        .map((part) => part.trim().replaceAll(/\s\s+/g, " "))
        .filter((part) => part !== "");
      if (parts.length > 0) speech.push(parts.join(", "));
    }
  }

  function forward(sender: Client, message: Message): void {
    if (sender.connectionType !== "master") recordSpeech(message);
    const payload: Message = { ...message };
    delete payload.origin;
    for (const other of joinedOthers(sender)) send(other, payload, { origin: sender.id });
  }

  // Returns false when the line is not valid JSON.
  function handleLine(client: Client, line: string): boolean {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return false;
    }
    if (typeof message !== "object" || message === null || Array.isArray(message)) return true;
    const msg = message as Message;
    if (typeof msg.type !== "string") return true;

    if (client.state === "joined") {
      forward(client, msg);
    } else if (msg.type === "protocol_version") {
      if (typeof msg.version === "number" && msg.version) client.protocolVersion = msg.version;
    } else if (msg.type === "join" && client.state === "new") {
      handleJoin(client, msg);
    }
    return true;
  }

  function handleClose(client: Client): void {
    clients.delete(client);
    clearTimeout(client.joinTimer);
    if (client.state !== "joined") return;
    for (const other of joinedOthers(client)) {
      send(other, { type: "client_left", user_id: client.id }, { origin: client.id, client: describe(client) });
    }
  }

  const server = createServer({ cert: opts.certPem, key: opts.keyPem }, (socket) => {
    // A handshake finishing during close() would otherwise keep server.close() waiting forever.
    if (closing) {
      socket.destroy();
      return;
    }
    const client: Client = { id: nextId++, socket, state: "new", connectionType: undefined, protocolVersion: 1 };
    clients.add(client);
    client.joinTimer = setTimeout(() => socket.destroy(), JOIN_DEADLINE_MS);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("error", () => socket.destroy());
    socket.on("close", () => handleClose(client));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        if (client.state === "closing" || socket.destroyed) return;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!handleLine(client, line)) {
          socket.destroy();
          return;
        }
        newline = buffer.indexOf("\n");
      }
      if (buffer.length > MAX_LINE_LENGTH) socket.destroy();
    });
  });
  server.maxConnections = MAX_CONNECTIONS;

  const ping = setInterval(() => {
    for (const client of clients) {
      if (client.state !== "closing") send(client, { type: "ping" });
    }
  }, PING_INTERVAL_MS);
  ping.unref();

  return new Promise((resolvePromise, reject) => {
    const onListenError = (error: NodeJS.ErrnoException) => {
      clearInterval(ping);
      reject(
        error.code === "EADDRINUSE"
          ? new Error(
              `Port ${port} on ${HOST} is already in use: another NVDA instance or relay is running. Close it and retry.`,
              { cause: error },
            )
          : error,
      );
    };
    server.once("error", onListenError);
    server.listen(port, HOST, () => {
      server.off("error", onListenError);
      resolvePromise({
        address: () => server.address() as AddressInfo,
        followerJoined,
        takeSpeech: () => {
          const taken = speech;
          speech = [];
          return taken;
        },
        clearSpeech: () => {
          speech = [];
        },
        close: () =>
          new Promise<void>((done) => {
            closing = true;
            clearInterval(ping);
            clearTimeout(followerTimer);
            rejectFollowerJoined(new Error("The loopback relay closed before NVDA connected"));
            for (const client of clients) {
              clearTimeout(client.joinTimer);
              client.socket.destroy();
            }
            server.close(() => done());
          }),
      });
    });
  });
}

function normaliseFingerprint(fingerprint: string): string {
  return fingerprint.replaceAll(":", "").trim().toLowerCase();
}

// Same key format as NVDA _remoteClient/protocol.py hostPortToAddress (default port omitted).
function trustedCertificateKey(host: string, port: number): string {
  return port === NVDA_DEFAULT_PORT ? host : `${host}:${port}`;
}

export function nvdaLoopbackSettings(fingerprint: string, port = NVDA_DEFAULT_PORT): Record<string, unknown> {
  return {
    remote: {
      controlServer: { selfHosted: false, host: `${HOST}:${port}` },
      trustedCertificates: { [trustedCertificateKey(HOST, port)]: normaliseFingerprint(fingerprint) },
    },
  };
}

// Same location as guidepup's resolveCachePath + getNVDAInstallationPath.
function nvdaExtractedDir(): string {
  const override = process.env.GUIDEPUP_SCREEN_READERS_PATH;
  const cachePath = override
    ? resolve(override)
    : resolve(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "guidepup");
  return join(cachePath, "nvda", "all", nvda.version, "extracted");
}

export function nvdaExecutablePath(): string {
  return join(nvdaExtractedDir(), "nvda.exe");
}

function relayCertDir(): string {
  return join(nvdaExtractedDir(), "userConfig", "remoteAccess", "localRelay");
}

export function loadNvdaRelayCert(): NvdaRelayCert {
  const dir = relayCertDir();
  const paths = {
    cert: join(dir, "NvdaRemoteRelay.pem"),
    key: join(dir, "NvdaRemoteRelay.key"),
    fingerprint: join(dir, "NvdaRemoteRelay.fingerprint"),
  };
  const missing = Object.values(paths).filter((path) => !existsSync(path));
  if (missing.length > 0) {
    throw new Error(`NVDA relay certificate files are missing (run "npm run setup"): ${missing.join(", ")}`);
  }

  const certPem = readFileSync(paths.cert, "utf8");
  const keyPem = readFileSync(paths.key, "utf8");
  const fingerprint = normaliseFingerprint(readFileSync(paths.fingerprint, "utf8"));
  const cert = new X509Certificate(certPem);

  const validTo = new Date(cert.validTo);
  if (validTo.getTime() - Date.now() < MIN_CERT_VALIDITY_MS) {
    throw new Error(`NVDA relay certificate ${paths.cert} expires ${validTo.toISOString()}; reinstall NVDA via "npm run setup".`);
  }
  const actual = normaliseFingerprint(cert.fingerprint256);
  if (actual !== fingerprint) {
    throw new Error(`NVDA relay fingerprint file ${paths.fingerprint} (${fingerprint}) does not match certificate (${actual}).`);
  }
  return { certPem, keyPem, fingerprint };
}
