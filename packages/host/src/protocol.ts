// Chrome native messaging framing: 4-byte little-endian length, then UTF-8 JSON.
// https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging

/** Chrome rejects host -> extension messages over 1 MB. */
export const MAX_OUTGOING_BYTES = 1024 * 1024;
/** Requests can carry a copied login (cookies and local storage); anything larger is not from our extension. */
export const MAX_INCOMING_BYTES = 4 * 1024 * 1024;

export class FrameError extends Error {}

export function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  if (body.length > MAX_OUTGOING_BYTES) throw new FrameError(`Message too large (${body.length} bytes).`);
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

/** Feed stdin chunks in; complete messages come out. Throws FrameError on oversize or invalid JSON. */
export function createFrameReader(onMessage: (message: unknown) => void): (chunk: Buffer) => void {
  let pending = Buffer.alloc(0);
  return (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4) {
      const size = pending.readUInt32LE(0);
      if (size > MAX_INCOMING_BYTES) throw new FrameError(`Incoming message too large (${size} bytes).`);
      if (pending.length < 4 + size) return;
      const body = pending.subarray(4, 4 + size).toString("utf8");
      pending = pending.subarray(4 + size);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        throw new FrameError("Incoming message is not valid JSON.");
      }
      onMessage(parsed);
    }
  };
}
