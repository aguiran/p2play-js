import { describe, it, expect } from 'vitest';
import { decodeRelayAck, decodeRelayFrame, decodeRelayLinks, decodeText, encodeRelayAck, encodeRelayFrame, encodeRelayLinks, frameKind, isFrame, relayOverheadBytes, FRAME_RELAY_ACK, FRAME_RELAY_DELIVER, FRAME_RELAY_LINKS, FRAME_RELAY_SEND, RELAY_FLAG_BULK, RELAY_FLAG_HANDOVER } from '../src/net/frames';

describe('relay frames', () => {
  it('carries a text message with the id of the other player', () => {
    const frame = encodeRelayFrame(FRAME_RELAY_SEND, 'joueur-é', '{"t":"move"}');
    expect(isFrame(frame)).toBe(true);
    expect(frameKind(frame)).toBe(FRAME_RELAY_SEND);
    const decoded = decodeRelayFrame(frame)!;
    expect(decoded.peerId).toBe('joueur-é');
    expect(decoded.isText).toBe(true);
    expect(decodeText(decoded.message)).toBe('{"t":"move"}');
    expect(frame.byteLength).toBe(relayOverheadBytes('joueur-é') + 12);
  });

  it('carries bytes untouched', () => {
    const bytes = new Uint8Array([0, 1, 2, 255]);
    const decoded = decodeRelayFrame(encodeRelayFrame(FRAME_RELAY_DELIVER, 'B', bytes))!;
    expect(decoded.isText).toBe(false);
    expect([...decoded.message]).toEqual([0, 1, 2, 255]);
  });

  it('carries the lane and the end-of-stream mark next to the message type', () => {
    const plain = decodeRelayFrame(encodeRelayFrame(FRAME_RELAY_SEND, 'B', 'x'))!;
    expect([plain.isText, plain.bulk, plain.handover]).toEqual([true, false, false]);
    const bulk = decodeRelayFrame(encodeRelayFrame(FRAME_RELAY_SEND, 'B', new Uint8Array([7]), RELAY_FLAG_BULK))!;
    expect([bulk.isText, bulk.bulk, bulk.handover]).toEqual([false, true, false]);
    const mark = decodeRelayFrame(encodeRelayFrame(FRAME_RELAY_DELIVER, 'B', new Uint8Array(0), RELAY_FLAG_HANDOVER))!;
    expect([mark.isText, mark.bulk, mark.handover, mark.message.byteLength]).toEqual([false, false, true, 0]);
    // The text flag cannot be forced on a binary message
    expect(decodeRelayFrame(encodeRelayFrame(FRAME_RELAY_SEND, 'B', new Uint8Array([7]), 1))!.isText).toBe(false);
  });

  it('confirms what was passed on: target, size and lane', () => {
    const frame = encodeRelayAck('joueur-é', 70_000, true);
    expect(frameKind(frame)).toBe(FRAME_RELAY_ACK);
    expect(decodeRelayAck(frame)).toEqual({ target: 'joueur-é', bytes: 70_000, bulk: true });
    expect(decodeRelayAck(encodeRelayAck('B', 1, false))).toEqual({ target: 'B', bytes: 1, bulk: false });
    expect(decodeRelayAck(frame.subarray(0, frame.byteLength - 1))).toBeNull();
    expect(decodeRelayAck(new Uint8Array([0, FRAME_RELAY_ACK]))).toBeNull();
  });

  it('refuses an empty id and truncated frames', () => {
    expect(() => encodeRelayFrame(FRAME_RELAY_SEND, '', 'x')).toThrow();
    const frame = encodeRelayFrame(FRAME_RELAY_SEND, 'player', 'x');
    expect(decodeRelayFrame(frame.subarray(0, 4))).toBeNull();
    expect(decodeRelayFrame(frame.subarray(0, 8))).toBeNull();
    expect(decodeRelayFrame(new Uint8Array([0, FRAME_RELAY_SEND, 0, 0, 0]))).toBeNull();
  });

  it('lists links, and keeps only ids from a malformed list', () => {
    const frame = encodeRelayLinks(['A', 'B']);
    expect(frameKind(frame)).toBe(FRAME_RELAY_LINKS);
    expect(decodeRelayLinks(frame)).toEqual(['A', 'B']);
    const enc = new TextEncoder();
    const raw = (text: string) => new Uint8Array([0, FRAME_RELAY_LINKS, ...enc.encode(text)]);
    expect(decodeRelayLinks(raw('["A",3,null,"B"]'))).toEqual(['A', 'B']);
    expect(decodeRelayLinks(raw('{"A":1}'))).toBeNull();
    expect(decodeRelayLinks(raw('not json'))).toBeNull();
  });
});
