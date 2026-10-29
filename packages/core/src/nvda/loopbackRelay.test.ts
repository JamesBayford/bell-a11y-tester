import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type TLSSocket } from "node:tls";
import { nvda } from "@guidepup/guidepup";
import { generate } from "selfsigned";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadNvdaRelayCert, nvdaLoopbackSettings, startLoopbackRelay, type LoopbackRelay } from "./loopbackRelay.js";

type Message = Record<string, unknown>;

interface TestClient {
  socket: TLSSocket;
  closed: Promise<void>;
  received: Message[];
  send(message: unknown): void;
  next(): Promise<Message>;
}

const CHANNEL = "guidepup";
const SILENCE_MS = 150;
let cert: { cert: string; private: string };
const relays: LoopbackRelay[] = [];
const sockets: TLSSocket[] = [];

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function startRelay(followerJoinTimeoutMs?: number): Promise<LoopbackRelay> {
  const relay = await startLoopbackRelay({
    certPem: cert.cert,
    keyPem: cert.private,
    channel: CHANNEL,
    port: 0,
    followerJoinTimeoutMs,
  });
  relays.push(relay);
  return relay;
}

async function connectClient(relay: LoopbackRelay): Promise<TestClient> {
  const socket = connect({ host: "127.0.0.1", port: relay.address().port, rejectUnauthorized: false });
  sockets.push(socket);
  socket.on("error", () => undefined);
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  await once(socket, "secureConnect");
  socket.setEncoding("utf8");

  const received: Message[] = [];
  const queue: Message[] = [];
  const waiters: ((message: Message) => void)[] = [];
  let buffer = "";
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const message = JSON.parse(line) as Message;
      received.push(message);
      const waiter = waiters.shift();
      if (waiter) waiter(message);
      else queue.push(message);
    }
  });

  return {
    socket,
    closed,
    received,
    send: (message) => socket.write(`${JSON.stringify(message)}\n`),
    next: () => {
      const queued = queue.shift();
      return queued ? Promise.resolve(queued) : new Promise((resolve) => waiters.push(resolve));
    },
  };
}

async function joinMaster(relay: LoopbackRelay): Promise<TestClient> {
  const master = await connectClient(relay);
  // Same order as guidepup's NVDAClient: join first, then protocol_version.
  master.send({ type: "join", connection_type: "master", channel: CHANNEL });
  master.send({ type: "protocol_version", version: 2 });
  return master;
}

async function joinFollower(relay: LoopbackRelay): Promise<TestClient> {
  const follower = await connectClient(relay);
  follower.send({ type: "protocol_version", version: 2 });
  follower.send({ type: "join", connection_type: "slave", channel: CHANNEL });
  return follower;
}

beforeAll(async () => {
  cert = await generate([{ name: "commonName", value: "localhost" }], { keyType: "ec", algorithm: "sha256" });
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(relays.splice(0).map((relay) => relay.close()));
  vi.unstubAllEnvs();
});

describe("startLoopbackRelay", () => {
  it("listens on 127.0.0.1 only", async () => {
    const relay = await startRelay();
    expect(relay.address()).toMatchObject({ address: "127.0.0.1", family: "IPv4" });
  });

  it("rejects a second relay on a busy port", async () => {
    const relay = await startRelay();
    await expect(
      startLoopbackRelay({ certPem: cert.cert, keyPem: cert.private, channel: CHANNEL, port: relay.address().port }),
    ).rejects.toThrow(/already in use: another NVDA instance or relay is running/);
  });

  it("sends incorrect_password and closes on a wrong channel", async () => {
    const relay = await startRelay();
    const client = await connectClient(relay);
    client.send({ type: "join", connection_type: "master", channel: "wrong" });
    expect(await client.next()).toEqual({ type: "error", message: "incorrect_password" });
    await client.closed;
  });

  it("holds the master's channel_joined until a follower joins", async () => {
    const relay = await startRelay();
    const master = await joinMaster(relay);
    await delay(SILENCE_MS);
    expect(master.received).toEqual([]);

    const follower = await joinFollower(relay);
    const followerJoined = await follower.next();
    expect(followerJoined).toMatchObject({ type: "channel_joined", channel: CHANNEL });
    expect(followerJoined.clients).toEqual([{ id: expect.any(Number), connection_type: "master" }]);
    const masterId = (followerJoined.clients as { id: number }[])[0]?.id;
    expect(followerJoined.user_ids).toEqual([masterId]);

    const masterJoined = await master.next();
    expect(masterJoined).toMatchObject({ type: "channel_joined", channel: CHANNEL });
    expect(masterJoined.clients).toEqual([{ id: expect.any(Number), connection_type: "slave" }]);
    const followerId = (masterJoined.clients as { id: number }[])[0]?.id;
    expect(masterJoined.user_ids).toEqual([followerId]);
    expect(followerId).not.toBe(masterId);
  });

  it("joins the master immediately when the follower joined first", async () => {
    const relay = await startRelay();
    const follower = await joinFollower(relay);
    expect(await follower.next()).toEqual({ type: "channel_joined", channel: CHANNEL, user_ids: [] });
    await expect(relay.followerJoined).resolves.toBeUndefined();

    const master = await joinMaster(relay);
    const masterJoined = await master.next();
    // The master is still protocol 1 when it joins (join is sent before protocol_version), so no clients list.
    expect(masterJoined).toEqual({ type: "channel_joined", channel: CHANNEL, user_ids: [expect.any(Number)] });
    const followerId = (masterJoined.user_ids as number[])[0];

    const clientJoined = await follower.next();
    const masterId = clientJoined.user_id;
    expect(clientJoined).toEqual({
      type: "client_joined",
      user_id: expect.any(Number),
      origin: masterId,
      client: { id: masterId, connection_type: "master" },
    });
    expect(masterId).not.toBe(followerId);
  });

  it("forwards messages to the other clients with origin", async () => {
    const relay = await startRelay();
    const master = await joinMaster(relay);
    const follower = await joinFollower(relay);
    const followerJoined = await follower.next();
    const masterJoined = await master.next();
    const masterId = (followerJoined.user_ids as number[])[0];
    const followerId = (masterJoined.user_ids as number[])[0];

    master.send({ type: "key", vk_code: 9, pressed: true });
    expect(await follower.next()).toEqual({ type: "key", vk_code: 9, pressed: true, origin: masterId });

    follower.send({ type: "speak", sequence: ["Smoke button"] });
    expect(await master.next()).toEqual({ type: "speak", sequence: ["Smoke button"], origin: followerId });
  });

  it("forwards messages without origin to a protocol version 1 client", async () => {
    const relay = await startRelay();
    const legacy = await connectClient(relay);
    legacy.send({ type: "join", connection_type: "master", channel: CHANNEL });
    const follower = await joinFollower(relay);
    await follower.next();
    expect(await legacy.next()).toMatchObject({ type: "channel_joined", channel: CHANNEL });

    follower.send({ type: "speak", sequence: ["Smoke button"] });
    expect(await legacy.next()).toEqual({ type: "speak", sequence: ["Smoke button"] });
  });

  it("sends client_left when an authenticated client disconnects", async () => {
    const relay = await startRelay();
    const master = await joinMaster(relay);
    const follower = await joinFollower(relay);
    const followerJoined = await follower.next();
    await master.next();
    const masterId = (followerJoined.user_ids as number[])[0];

    master.socket.destroy();
    expect(await follower.next()).toEqual({
      type: "client_left",
      user_id: masterId,
      origin: masterId,
      client: { id: masterId, connection_type: "master" },
    });
  });

  it("closes a waiting master and rejects followerJoined when no follower joins in time", async () => {
    const relay = await startRelay(100);
    const master = await joinMaster(relay);
    await expect(relay.followerJoined).rejects.toThrow("NVDA did not connect to the loopback relay within 0.1s");
    await master.closed;
    expect(master.received).toEqual([]);
  });

  it("times out a new master that waits after the follower has left", async () => {
    const relay = await startRelay(100);
    const firstMaster = await joinMaster(relay);
    const follower = await joinFollower(relay);
    await follower.next();
    await firstMaster.next();
    follower.socket.destroy();
    await follower.closed;
    firstMaster.socket.destroy();
    await firstMaster.closed;

    const master = await joinMaster(relay);
    await master.closed;
    expect(master.received).toEqual([]);
  }, 2000);

  it("does not raise an unhandled rejection when nobody awaits followerJoined", async () => {
    const onUnhandled = vi.fn();
    process.on("unhandledRejection", onUnhandled);
    try {
      const relay = await startRelay(50);
      const master = await joinMaster(relay);
      await master.closed;
      await delay(SILENCE_MS);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(onUnhandled).not.toHaveBeenCalled();
  });

  it("rejects a pending followerJoined on close", async () => {
    const relay = await startRelay();
    await joinMaster(relay);
    await relay.close();
    await expect(relay.followerJoined).rejects.toThrow("The loopback relay closed before NVDA connected");
  });

  it("records one normalised entry per follower speak message until cancel", async () => {
    const relay = await startRelay();
    const master = await joinMaster(relay);
    const follower = await joinFollower(relay);
    await follower.next();
    await master.next();

    follower.send({ type: "speak", sequence: ["stale"] });
    follower.send({ type: "cancel" });
    follower.send({ type: "speak", sequence: ["  heading  ", { type: "pitch" }, "   ", "level   1"] });
    follower.send({ type: "speak", sequence: ["Smoke button", "button"] });
    follower.send({ type: "speak", sequence: [" ", 5] });
    master.send({ type: "speak", sequence: ["from master"] });
    for (let i = 0; i < 5; i++) await master.next();
    await follower.next();

    expect(relay.takeSpeech()).toEqual(["heading, level 1", "Smoke button, button"]);
    expect(relay.takeSpeech()).toEqual([]);
  });

  it("clearSpeech drops recorded speech", async () => {
    const relay = await startRelay();
    const master = await joinMaster(relay);
    const follower = await joinFollower(relay);
    await follower.next();
    await master.next();

    follower.send({ type: "speak", sequence: ["Smoke button"] });
    await master.next();
    relay.clearSpeech();
    expect(relay.takeSpeech()).toEqual([]);
  });

  it("closes the connection on invalid JSON", async () => {
    const relay = await startRelay();
    const client = await connectClient(relay);
    client.socket.write("not json\n");
    await client.closed;
  });

  it("closes the connection when a line exceeds the buffer cap", async () => {
    const relay = await startRelay();
    const client = await connectClient(relay);
    client.socket.write("x".repeat(1024 * 1024 + 1));
    await client.closed;
  });

  it("destroys a TLS connection whose handshake finishes during close()", async () => {
    const relay = await startRelay();
    const raw = netConnect({ host: "127.0.0.1", port: relay.address().port });
    raw.on("error", () => undefined);
    await once(raw, "connect");
    // Let Node accept the TCP socket; a backlog connection would just be reset by server.close().
    await delay(SILENCE_MS);
    const closing = relay.close();
    const socket = connect({ socket: raw, rejectUnauthorized: false });
    sockets.push(socket);
    socket.on("error", () => undefined);
    await new Promise<void>((resolve) => socket.once("close", () => resolve()));
    await closing;
  }, 2000);
});

describe("nvdaLoopbackSettings", () => {
  it("points NVDA at the IPv4 relay and pins the fingerprint", () => {
    expect(nvdaLoopbackSettings("AB:CD:EF")).toEqual({
      remote: {
        controlServer: { selfHosted: false, host: "127.0.0.1:6837" },
        trustedCertificates: { "127.0.0.1": "abcdef" },
      },
    });
  });

  it("keys trustedCertificates with the port when it is not 6837", () => {
    expect(nvdaLoopbackSettings("abcdef", 7000)).toEqual({
      remote: {
        controlServer: { selfHosted: false, host: "127.0.0.1:7000" },
        trustedCertificates: { "127.0.0.1:7000": "abcdef" },
      },
    });
  });
});

describe("loadNvdaRelayCert", () => {
  let cacheDir: string;

  function writeRelayFiles(files: { pem: string; key: string; fingerprint: string }): void {
    cacheDir = mkdtempSync(join(tmpdir(), "bell-a11y-relay-"));
    vi.stubEnv("GUIDEPUP_SCREEN_READERS_PATH", cacheDir);
    const dir = join(cacheDir, "nvda", "all", nvda.version, "extracted", "userConfig", "remoteAccess", "localRelay");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "NvdaRemoteRelay.pem"), files.pem);
    writeFileSync(join(dir, "NvdaRemoteRelay.key"), files.key);
    writeFileSync(join(dir, "NvdaRemoteRelay.fingerprint"), files.fingerprint);
  }

  afterEach(() => {
    if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
  });

  it("returns the cert, key and normalised fingerprint", () => {
    const sha256Hex = new X509Certificate(cert.cert).fingerprint256.replaceAll(":", "").toLowerCase();
    writeRelayFiles({ pem: cert.cert, key: cert.private, fingerprint: `${sha256Hex.toUpperCase()}\r\n` });
    expect(loadNvdaRelayCert()).toEqual({ certPem: cert.cert, keyPem: cert.private, fingerprint: sha256Hex });
  });

  it("throws when the fingerprint file does not match the certificate", () => {
    writeRelayFiles({ pem: cert.cert, key: cert.private, fingerprint: "00".repeat(32) });
    expect(() => loadNvdaRelayCert()).toThrow(/does not match certificate/);
  });

  it("throws when files are missing", () => {
    cacheDir = mkdtempSync(join(tmpdir(), "bell-a11y-relay-"));
    vi.stubEnv("GUIDEPUP_SCREEN_READERS_PATH", cacheDir);
    expect(() => loadNvdaRelayCert()).toThrow(/certificate files are missing/);
  });

  it("throws when the certificate expires within a day", async () => {
    const expiring = await generate([{ name: "commonName", value: "localhost" }], {
      keyType: "ec",
      algorithm: "sha256",
      notAfterDate: new Date(Date.now() + 60 * 60 * 1000),
    });
    writeRelayFiles({ pem: expiring.cert, key: expiring.private, fingerprint: expiring.fingerprint });
    expect(() => loadNvdaRelayCert()).toThrow(/expires/);
  });
});
