import { describe, expect, it } from "vitest";
import { createFrameReader, encodeFrame, FrameError, MAX_INCOMING_BYTES, MAX_OUTGOING_BYTES } from "./protocol.js";

const frame = (body: string) => {
  const b = Buffer.from(body, "utf8");
  const h = Buffer.alloc(4);
  h.writeUInt32LE(b.length, 0);
  return Buffer.concat([h, b]);
};

describe("native messaging framing", () => {
  it("encodes a little-endian length then UTF-8 JSON", () => {
    const out = encodeFrame({ type: "pong", text: "é" });
    const body = '{"type":"pong","text":"é"}';
    expect(out.readUInt32LE(0)).toBe(Buffer.byteLength(body));
    expect(out.subarray(4).toString("utf8")).toBe(body);
  });

  it("refuses outgoing messages over 1 MB", () => {
    expect(() => encodeFrame({ s: "x".repeat(MAX_OUTGOING_BYTES) })).toThrow(FrameError);
  });

  it("reads messages split across chunks and several in one chunk", () => {
    const got: unknown[] = [];
    const read = createFrameReader((m) => got.push(m));
    const a = frame('{"type":"ping"}');
    const b = frame('{"type":"run","id":"1"}');
    read(a.subarray(0, 2));
    read(a.subarray(2, 7));
    expect(got).toEqual([]);
    read(Buffer.concat([a.subarray(7), b]));
    expect(got).toEqual([{ type: "ping" }, { type: "run", id: "1" }]);
  });

  it("rejects oversized and non-JSON input", () => {
    const read = createFrameReader(() => undefined);
    const big = Buffer.alloc(4);
    big.writeUInt32LE(MAX_INCOMING_BYTES + 1, 0);
    expect(() => read(big)).toThrow(FrameError);
    expect(() => createFrameReader(() => undefined)(frame("{nope"))).toThrow(FrameError);
  });
});
