/**
 * Binary frames carried on the DataChannels next to the JSON game messages.
 *
 * A frame starts with a 0x00 marker byte, which can never begin a JSON text, so
 * frames and "binary-min" messages (UTF-8 JSON in an ArrayBuffer) share the same
 * channel without ambiguity. Peers running a version that does not know frames
 * fail to parse them as JSON and drop them.
 *
 *   [0x00][kind u8][kind-specific header][body]
 */

export const FRAME_MARKER = 0x00;

/** Application bytes: [channelLen u16][channel utf8][bytes] */
export const FRAME_BINARY = 1;
/** One part of a message too large for a single send: [flags u8][messageId u32][index u32][count u32][part] */
export const FRAME_FRAGMENT = 2;
/** Transfer data: [idLen u8][id utf8][offset f64][bytes] */
export const FRAME_TRANSFER_CHUNK = 3;
/** Transfer control message: [UTF-8 JSON] */
export const FRAME_TRANSFER_CONTROL = 4;

/**
 * Message for a player the sender has no direct connection to, handed to a common peer:
 * [targetLen u16][target utf8][flags u8][message]. The common peer passes it on as a
 * FRAME_RELAY_DELIVER, once: a relayed message is never relayed again.
 */
export const FRAME_RELAY_SEND = 5;
/** Message passed on by a common peer: [sourceLen u16][source utf8][flags u8][message] */
export const FRAME_RELAY_DELIVER = 6;
/** Players the sender is directly connected to and relays for: [UTF-8 JSON array of ids] */
export const FRAME_RELAY_LINKS = 7;

/**
 * From the common peer to the sender: a FRAME_RELAY_SEND was handed to the target's channel.
 * [targetLen u16][target utf8][flags u8][bytes u32], `bytes` being the size of that frame.
 */
export const FRAME_RELAY_ACK = 8;

/** Relay flag: the carried message is a text (JSON string) message, not a binary one. */
export const RELAY_FLAG_TEXT = 1;
/** Relay flag: the message travels in the "bulk" lane (transfers), behind the game messages, on both hops. */
export const RELAY_FLAG_BULK = 2;
/**
 * Relay flag: last frame of its sender through the relay, the direct connection takes over.
 * It carries no message; what the sender sends directly afterwards comes after everything
 * it sent through the relay.
 */
export const RELAY_FLAG_HANDOVER = 4;

/** Fragment flag: the reassembled message is a text (JSON string) message, not a binary one. */
export const FRAGMENT_FLAG_TEXT = 1;

export const FRAGMENT_HEADER_BYTES = 2 + 1 + 4 + 4 + 4;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** View any binary input as bytes without copying. */
export function toBytes(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(data);
}

/** A standalone ArrayBuffer holding exactly these bytes (what RTCDataChannel.send and listeners get). */
export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/** The bytes as an ArrayBuffer, without copying when the view already covers its whole buffer. */
export function exactBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) return bytes.buffer;
  return toArrayBuffer(bytes);
}

export function isFrame(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 2 && bytes[0] === FRAME_MARKER;
}

export function frameKind(bytes: Uint8Array): number {
  return bytes[1];
}

function allocate(kind: number, headerBytes: number, body: Uint8Array): { out: Uint8Array; view: DataView } {
  const out = new Uint8Array(2 + headerBytes + body.byteLength);
  out[0] = FRAME_MARKER;
  out[1] = kind;
  out.set(body, 2 + headerBytes);
  return { out, view: new DataView(out.buffer) };
}

export function encodeBinaryFrame(channel: string | undefined, data: Uint8Array): Uint8Array {
  const name = encoder.encode(channel ?? "");
  if (name.byteLength > 0xffff) throw new Error("Binary channel name is too long");
  const { out, view } = allocate(FRAME_BINARY, 2 + name.byteLength, data);
  view.setUint16(2, name.byteLength);
  out.set(name, 4);
  return out;
}

export function decodeBinaryFrame(bytes: Uint8Array): { channel: string | undefined; data: Uint8Array } | null {
  if (bytes.byteLength < 4) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nameLength = view.getUint16(2);
  if (bytes.byteLength < 4 + nameLength) return null;
  const channel = nameLength ? decoder.decode(bytes.subarray(4, 4 + nameLength)) : undefined;
  return { channel, data: bytes.subarray(4 + nameLength) };
}

export function encodeFragment(messageId: number, index: number, count: number, isText: boolean, part: Uint8Array): Uint8Array {
  const { out, view } = allocate(FRAME_FRAGMENT, FRAGMENT_HEADER_BYTES - 2, part);
  view.setUint8(2, isText ? FRAGMENT_FLAG_TEXT : 0);
  view.setUint32(3, messageId);
  view.setUint32(7, index);
  view.setUint32(11, count);
  return out;
}

export function decodeFragment(bytes: Uint8Array): { messageId: number; index: number; count: number; isText: boolean; part: Uint8Array } | null {
  if (bytes.byteLength < FRAGMENT_HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    isText: (view.getUint8(2) & FRAGMENT_FLAG_TEXT) !== 0,
    messageId: view.getUint32(3),
    index: view.getUint32(7),
    count: view.getUint32(11),
    part: bytes.subarray(FRAGMENT_HEADER_BYTES),
  };
}

/** Header size of a transfer chunk frame for a given transfer id. */
export function transferChunkHeaderBytes(id: string): number {
  return 2 + 1 + encoder.encode(id).byteLength + 8;
}

export function encodeTransferChunk(id: string, offset: number, data: Uint8Array): Uint8Array {
  const idBytes = encoder.encode(id);
  if (idBytes.byteLength === 0 || idBytes.byteLength > 0xff) throw new Error("Transfer id must be 1 to 255 bytes long");
  const { out, view } = allocate(FRAME_TRANSFER_CHUNK, 1 + idBytes.byteLength + 8, data);
  view.setUint8(2, idBytes.byteLength);
  out.set(idBytes, 3);
  view.setFloat64(3 + idBytes.byteLength, offset);
  return out;
}

export function decodeTransferChunk(bytes: Uint8Array): { id: string; offset: number; data: Uint8Array } | null {
  if (bytes.byteLength < 3) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const idLength = view.getUint8(2);
  const headerEnd = 3 + idLength + 8;
  if (idLength === 0 || bytes.byteLength < headerEnd) return null;
  const offset = view.getFloat64(3 + idLength);
  if (!Number.isSafeInteger(offset) || offset < 0) return null;
  return { id: decoder.decode(bytes.subarray(3, 3 + idLength)), offset, data: bytes.subarray(headerEnd) };
}

export function encodeTransferControl(message: unknown): Uint8Array {
  return allocate(FRAME_TRANSFER_CONTROL, 0, encoder.encode(JSON.stringify(message))).out;
}

export function decodeTransferControl(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(bytes.subarray(2)));
  } catch {
    return null;
  }
}

/** Bytes a relay frame adds around the message it carries, for a given player id. */
export function relayOverheadBytes(peerId: string): number {
  return 2 + 2 + encoder.encode(peerId).byteLength + 1;
}

/**
 * `peerId` is the target of a FRAME_RELAY_SEND, the source of a FRAME_RELAY_DELIVER.
 * `flags`: RELAY_FLAG_BULK and/or RELAY_FLAG_HANDOVER (the text flag follows the message type).
 */
export function encodeRelayFrame(kind: typeof FRAME_RELAY_SEND | typeof FRAME_RELAY_DELIVER | typeof FRAME_RELAY_ACK, peerId: string, message: string | Uint8Array, flags = 0): Uint8Array {
  const id = encoder.encode(peerId);
  if (id.byteLength === 0 || id.byteLength > 0xffff) throw new Error("Player id cannot be carried by a relay frame");
  const isText = typeof message === "string";
  const { out, view } = allocate(kind, 2 + id.byteLength + 1, isText ? encoder.encode(message) : message);
  view.setUint16(2, id.byteLength);
  out.set(id, 4);
  view.setUint8(4 + id.byteLength, (flags & ~RELAY_FLAG_TEXT & 0xff) | (isText ? RELAY_FLAG_TEXT : 0));
  return out;
}

export function decodeRelayFrame(bytes: Uint8Array): { peerId: string; isText: boolean; bulk: boolean; handover: boolean; message: Uint8Array } | null {
  if (bytes.byteLength < 5) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const idLength = view.getUint16(2);
  const headerEnd = 4 + idLength + 1;
  if (idLength === 0 || bytes.byteLength < headerEnd) return null;
  const flags = view.getUint8(4 + idLength);
  return {
    peerId: decoder.decode(bytes.subarray(4, 4 + idLength)),
    isText: (flags & RELAY_FLAG_TEXT) !== 0,
    bulk: (flags & RELAY_FLAG_BULK) !== 0,
    handover: (flags & RELAY_FLAG_HANDOVER) !== 0,
    message: bytes.subarray(headerEnd),
  };
}

export function encodeRelayAck(target: string, bytes: number, bulk: boolean): Uint8Array {
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, bytes);
  return encodeRelayFrame(FRAME_RELAY_ACK, target, count, bulk ? RELAY_FLAG_BULK : 0);
}

export function decodeRelayAck(bytes: Uint8Array): { target: string; bytes: number; bulk: boolean } | null {
  const frame = decodeRelayFrame(bytes);
  if (!frame || frame.message.byteLength !== 4) return null;
  const count = new DataView(frame.message.buffer, frame.message.byteOffset, 4).getUint32(0);
  return { target: frame.peerId, bytes: count, bulk: frame.bulk };
}

export function encodeRelayLinks(peerIds: string[]): Uint8Array {
  return allocate(FRAME_RELAY_LINKS, 0, encoder.encode(JSON.stringify(peerIds))).out;
}

export function decodeRelayLinks(bytes: Uint8Array): string[] | null {
  try {
    const list: unknown = JSON.parse(decoder.decode(bytes.subarray(2)));
    return Array.isArray(list) ? list.filter((id): id is string => typeof id === "string") : null;
  } catch {
    return null;
  }
}

/**
 * Split an encoded message into fragment frames no larger than `maxFrameBytes`.
 * `messageId` must be unique per sender connection while the message is in flight.
 */
export function fragmentMessage(payload: string | Uint8Array, messageId: number, maxFrameBytes: number): Uint8Array[] {
  const isText = typeof payload === "string";
  const bytes = isText ? encoder.encode(payload) : payload;
  const partBytes = maxFrameBytes - FRAGMENT_HEADER_BYTES;
  if (partBytes <= 0) throw new Error("maxMessageBytes is too small to carry fragments");
  const count = Math.ceil(bytes.byteLength / partBytes);
  const frames: Uint8Array[] = [];
  for (let index = 0; index < count; index++) {
    frames.push(encodeFragment(messageId, index, count, isText, bytes.subarray(index * partBytes, (index + 1) * partBytes)));
  }
  return frames;
}

export function decodeText(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

export function byteLengthOf(payload: string | ArrayBuffer | Uint8Array): number {
  return typeof payload === "string" ? encoder.encode(payload).byteLength : payload.byteLength;
}
