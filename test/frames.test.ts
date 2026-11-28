import { describe, it, expect } from 'vitest';
import {
  byteLengthOf, decodeBinaryFrame, decodeFragment, decodeText, decodeTransferChunk, decodeTransferControl,
  encodeBinaryFrame, encodeFragment, encodeTransferChunk, encodeTransferControl, exactBuffer, fragmentMessage,
  frameKind, isFrame, toArrayBuffer, toBytes, transferChunkHeaderBytes,
  FRAME_BINARY, FRAME_FRAGMENT, FRAME_TRANSFER_CHUNK, FRAME_TRANSFER_CONTROL, FRAGMENT_HEADER_BYTES,
} from '../src/net/frames';

const bytes = (...v: number[]) => new Uint8Array(v);

describe('binary frames', () => {
  it('views any binary input as bytes and copies only when asked', () => {
    const u8 = bytes(1, 2, 3);
    expect(toBytes(u8)).toBe(u8);
    expect(Array.from(toBytes(u8.buffer))).toEqual([1, 2, 3]);
    const view = new DataView(bytes(9, 8, 7, 6).buffer, 1, 2);
    expect(Array.from(toBytes(view))).toEqual([8, 7]);
    const copy = toArrayBuffer(u8.subarray(1));
    expect(Array.from(new Uint8Array(copy))).toEqual([2, 3]);
    expect(exactBuffer(u8)).toBe(u8.buffer);
    expect(exactBuffer(u8.subarray(1))).not.toBe(u8.buffer);
    expect(Array.from(new Uint8Array(exactBuffer(u8.subarray(1))))).toEqual([2, 3]);
  });

  it('never looks like JSON', () => {
    const frame = encodeBinaryFrame('c', bytes(1));
    expect(isFrame(frame)).toBe(true);
    expect(frameKind(frame)).toBe(FRAME_BINARY);
    expect(isFrame(new TextEncoder().encode('{"t":"move"}'))).toBe(false);
    expect(isFrame(bytes(0))).toBe(false);
  });

  it('round-trips application bytes with and without a channel', () => {
    const data = bytes(0, 255, 1, 2);
    const named = decodeBinaryFrame(encodeBinaryFrame('pièce', data))!;
    expect(named.channel).toBe('pièce');
    expect(Array.from(named.data)).toEqual([0, 255, 1, 2]);
    const anonymous = decodeBinaryFrame(encodeBinaryFrame(undefined, data))!;
    expect(anonymous.channel).toBeUndefined();
    expect(Array.from(anonymous.data)).toEqual([0, 255, 1, 2]);
    expect(decodeBinaryFrame(encodeBinaryFrame('c', bytes()))!.data.byteLength).toBe(0);
  });

  it('rejects malformed binary frames and oversized channel names', () => {
    expect(decodeBinaryFrame(bytes(0, 1, 0))).toBeNull();
    expect(decodeBinaryFrame(bytes(0, 1, 0, 5, 65))).toBeNull();
    expect(() => encodeBinaryFrame('x'.repeat(70_000), bytes(1))).toThrow('too long');
  });

  it('round-trips fragments', () => {
    const frame = encodeFragment(7, 2, 5, true, bytes(4, 5));
    expect(frameKind(frame)).toBe(FRAME_FRAGMENT);
    expect(frame.byteLength).toBe(FRAGMENT_HEADER_BYTES + 2);
    const f = decodeFragment(frame)!;
    expect(f).toMatchObject({ messageId: 7, index: 2, count: 5, isText: true });
    expect(Array.from(f.part)).toEqual([4, 5]);
    expect(decodeFragment(encodeFragment(1, 0, 1, false, bytes(1)))!.isText).toBe(false);
    expect(decodeFragment(bytes(0, 2, 0))).toBeNull();
  });

  it('splits text and binary messages into frames under the limit', () => {
    const text = 'é'.repeat(100); // 200 bytes
    const frames = fragmentMessage(text, 3, FRAGMENT_HEADER_BYTES + 64);
    expect(frames.length).toBe(4);
    expect(frames.every((f) => f.byteLength <= FRAGMENT_HEADER_BYTES + 64)).toBe(true);
    const parts = frames.map((f) => decodeFragment(f)!);
    expect(parts.map((p) => p.index)).toEqual([0, 1, 2, 3]);
    expect(parts.every((p) => p.count === 4 && p.isText && p.messageId === 3)).toBe(true);
    const whole = new Uint8Array(parts.reduce((n, p) => n + p.part.byteLength, 0));
    let o = 0;
    for (const p of parts) { whole.set(p.part, o); o += p.part.byteLength; }
    expect(decodeText(whole)).toBe(text);

    const binary = fragmentMessage(new Uint8Array(100).fill(9), 1, FRAGMENT_HEADER_BYTES + 60);
    expect(binary.length).toBe(2);
    expect(decodeFragment(binary[0])!.isText).toBe(false);
    expect(() => fragmentMessage('abc', 1, FRAGMENT_HEADER_BYTES)).toThrow('too small');
  });

  it('round-trips transfer chunks and control messages', () => {
    const chunk = encodeTransferChunk('paquet-é', 5_000_000_000, bytes(1, 2, 3));
    expect(frameKind(chunk)).toBe(FRAME_TRANSFER_CHUNK);
    expect(chunk.byteLength).toBe(transferChunkHeaderBytes('paquet-é') + 3);
    const c = decodeTransferChunk(chunk)!;
    expect(c.id).toBe('paquet-é');
    expect(c.offset).toBe(5_000_000_000);
    expect(Array.from(c.data)).toEqual([1, 2, 3]);

    const control = encodeTransferControl({ t: 'offer', id: 'a' });
    expect(frameKind(control)).toBe(FRAME_TRANSFER_CONTROL);
    expect(decodeTransferControl(control)).toEqual({ t: 'offer', id: 'a' });
    expect(decodeTransferControl(bytes(0, 4, 123))).toBeNull();
  });

  it('rejects malformed transfer chunks and ids', () => {
    expect(() => encodeTransferChunk('', 0, bytes(1))).toThrow('1 to 255');
    expect(() => encodeTransferChunk('x'.repeat(300), 0, bytes(1))).toThrow('1 to 255');
    expect(decodeTransferChunk(bytes(0, 3))).toBeNull();
    expect(decodeTransferChunk(bytes(0, 3, 0, 1, 2, 3, 4, 5, 6, 7, 8))).toBeNull();
    expect(decodeTransferChunk(bytes(0, 3, 4, 65))).toBeNull();
    const negative = encodeTransferChunk('a', 0, bytes(1));
    new DataView(negative.buffer).setFloat64(4, -1);
    expect(decodeTransferChunk(negative)).toBeNull();
    new DataView(negative.buffer).setFloat64(4, 1.5);
    expect(decodeTransferChunk(negative)).toBeNull();
  });

  it('measures payloads in bytes', () => {
    expect(byteLengthOf('é')).toBe(2);
    expect(byteLengthOf(bytes(1, 2, 3))).toBe(3);
    expect(byteLengthOf(new ArrayBuffer(5))).toBe(5);
  });
});
