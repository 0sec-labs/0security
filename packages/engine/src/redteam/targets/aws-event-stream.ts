/**
 * A reader for the AWS event stream encoding (`application/vnd.amazon.eventstream`), the binary framing Bedrock InvokeAgent answers
 * in. Written here with node:zlib's crc32 so the `bedrock-agent` target needs no AWS SDK.
 *
 * Each message is: total length (4 bytes, big-endian), headers length (4), CRC32 of those 8 bytes (4), the headers, the payload,
 * and a CRC32 of everything before it (4). A header is a 1-byte name length, the name, a 1-byte type and a typed value. Both CRCs
 * are checked; a short, oversized or corrupt message is an error, never a guess.
 */
import { crc32 } from "node:zlib";

export type EventStreamHeaderValue = string | number | bigint | boolean | Uint8Array | Date;
export interface EventStreamMessage { headers: Record<string, EventStreamHeaderValue>; payload: Uint8Array }

export class EventStreamError extends Error { override name = "EventStreamError"; }

const PRELUDE = 12;
const TRAILER = 4;
/** The protocol's own limit for one message (16 MiB). */
const MAX_MESSAGE = 16 * 1024 * 1024;

/** Splits a complete event stream body into messages. Throws EventStreamError on a truncated or corrupt message. */
export function parseEventStream(bytes: Uint8Array, limits: { maxMessages?: number } = {}): EventStreamMessage[] {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const messages: EventStreamMessage[] = [];
  const maxMessages = limits.maxMessages ?? 10_000;
  let offset = 0;
  while (offset < data.length) {
    if (messages.length >= maxMessages) throw new EventStreamError(`more than ${maxMessages} event stream messages`);
    if (data.length - offset < PRELUDE + TRAILER) throw new EventStreamError("truncated event stream message");
    const total = data.readUInt32BE(offset), headersLength = data.readUInt32BE(offset + 4);
    if (crc32(data.subarray(offset, offset + 8)) !== data.readUInt32BE(offset + 8)) throw new EventStreamError("event stream prelude checksum mismatch");
    if (total < PRELUDE + TRAILER || total > MAX_MESSAGE || headersLength > total - PRELUDE - TRAILER) throw new EventStreamError("event stream message has an invalid length");
    if (offset + total > data.length) throw new EventStreamError("truncated event stream message");
    const end = offset + total;
    if (crc32(data.subarray(offset, end - TRAILER)) !== data.readUInt32BE(end - TRAILER)) throw new EventStreamError("event stream message checksum mismatch");
    const headersStart = offset + PRELUDE;
    messages.push({ headers: readHeaders(data.subarray(headersStart, headersStart + headersLength)), payload: new Uint8Array(data.subarray(headersStart + headersLength, end - TRAILER)) });
    offset = end;
  }
  return messages;
}

function readHeaders(data: Buffer): Record<string, EventStreamHeaderValue> {
  const headers: Record<string, EventStreamHeaderValue> = {};
  let at = 0;
  const need = (n: number) => { if (at + n > data.length) throw new EventStreamError("truncated event stream header"); };
  while (at < data.length) {
    need(1); const nameLength = data.readUInt8(at); at += 1;
    need(nameLength + 1); const name = data.toString("utf8", at, at + nameLength); at += nameLength;
    const type = data.readUInt8(at); at += 1;
    let value: EventStreamHeaderValue;
    switch (type) {
      case 0: value = true; break;
      case 1: value = false; break;
      case 2: need(1); value = data.readInt8(at); at += 1; break;
      case 3: need(2); value = data.readInt16BE(at); at += 2; break;
      case 4: need(4); value = data.readInt32BE(at); at += 4; break;
      case 5: need(8); value = data.readBigInt64BE(at); at += 8; break;
      case 6: case 7: {
        need(2); const length = data.readUInt16BE(at); at += 2;
        need(length); value = type === 7 ? data.toString("utf8", at, at + length) : new Uint8Array(data.subarray(at, at + length)); at += length; break;
      }
      case 8: need(8); value = new Date(Number(data.readBigInt64BE(at))); at += 8; break;
      case 9: need(16); value = new Uint8Array(data.subarray(at, at + 16)); at += 16; break;
      default: throw new EventStreamError(`unknown event stream header type ${type}`);
    }
    headers[name] = value;
  }
  return headers;
}

/** Encodes messages with string headers only (tests and mock servers). */
export function encodeEventStream(messages: readonly { headers: Record<string, string>; payload: Uint8Array | string }[]): Uint8Array {
  return Buffer.concat(messages.map(message => {
    const headers = Buffer.concat(Object.entries(message.headers).map(([name, value]) => {
      const nameBytes = Buffer.from(name, "utf8"), valueBytes = Buffer.from(value, "utf8");
      const head = Buffer.alloc(1 + nameBytes.length + 3);
      head.writeUInt8(nameBytes.length, 0); nameBytes.copy(head, 1); head.writeUInt8(7, 1 + nameBytes.length); head.writeUInt16BE(valueBytes.length, 2 + nameBytes.length);
      return Buffer.concat([head, valueBytes]);
    }));
    const payload = typeof message.payload === "string" ? Buffer.from(message.payload, "utf8") : Buffer.from(message.payload);
    const total = PRELUDE + headers.length + payload.length + TRAILER;
    const prelude = Buffer.alloc(PRELUDE);
    prelude.writeUInt32BE(total, 0); prelude.writeUInt32BE(headers.length, 4); prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
    const body = Buffer.concat([prelude, headers, payload]);
    const trailer = Buffer.alloc(TRAILER); trailer.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([body, trailer]);
  }));
}
