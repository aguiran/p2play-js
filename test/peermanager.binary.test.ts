import { describe, it, expect, beforeEach, vi } from 'vitest';
import { installFakeRTC } from './helpers/fakes';
import { connectedPair } from './helpers/pair';
import { encodeBinaryFrame, encodeFragment } from '../src/net/frames';
import type { NetMessage } from '../src/types';

const sizeOf = (d: string | ArrayBuffer) => (typeof d === 'string' ? new TextEncoder().encode(d).byteLength : d.byteLength);
const pattern = (n: number) => { const u = new Uint8Array(n); for (let i = 0; i < n; i++) u[i] = (i * 31 + 7) & 255; return u; };

describe('PeerManager binary messages, flow control and large messages', () => {
  beforeEach(() => { installFakeRTC(); });

  it('delivers raw bytes as binaryPayload, with the sender taken from the connection', async () => {
    const { a, b } = await connectedPair();
    const got: Array<{ from: string; data: ArrayBuffer; channel?: string }> = [];
    b.bus.on('binaryPayload', (from, data, channel) => got.push({ from, data, channel }));

    await a.pm.sendBinary('B', new Uint8Array([0, 1, 2, 255]), 'paquet');
    await a.pm.sendBinary('B', new Uint8Array([9]));

    expect(got.length).toBe(2);
    expect(got[0].from).toBe('A');
    expect(got[0].channel).toBe('paquet');
    expect(got[0].data).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(got[0].data))).toEqual([0, 1, 2, 255]);
    expect(got[1].channel).toBeUndefined();
    // On the wire: one binary message each, a few bytes of framing, no base64
    expect(a.wire.length).toBe(2);
    expect((a.wire[0] as ArrayBuffer).byteLength).toBe(4 + 'paquet'.length + 4);
  });

  it('splits a message larger than the maximum message size and reassembles it', async () => {
    const { a, b } = await connectedPair({ flowControl: { maxMessageBytes: 1000 } });
    const got: ArrayBuffer[] = [];
    b.bus.on('binaryPayload', (_from, data) => got.push(data));
    const data = pattern(200_000);

    await a.pm.sendBinary('B', data, 'big');

    expect(a.wire.length).toBeGreaterThan(200);
    expect(a.wire.every((m) => sizeOf(m) <= 1000)).toBe(true);
    expect(got.length).toBe(1);
    expect(new Uint8Array(got[0])).toEqual(data);
    expect(a.pm.getMaxMessageBytes('B')).toBe(1000);
    expect(a.pm.getMaxMessageBytes('nobody')).toBe(1000);
  });

  it('respects the maximum message size reported by the connection', async () => {
    const { a, b } = await connectedPair();
    (a.rtc as any).sctp = { maxMessageSize: 500 };
    const got: ArrayBuffer[] = [];
    b.bus.on('binaryPayload', (_from, data) => got.push(data));

    await a.pm.sendBinary('B', pattern(3000));

    expect(a.pm.getMaxMessageBytes('B')).toBe(500);
    expect(a.wire.every((m) => sizeOf(m) <= 500)).toBe(true);
    expect(got[0].byteLength).toBe(3000);
    (a.rtc as any).sctp = { maxMessageSize: 0 };
    expect(a.pm.getMaxMessageBytes('B')).toBe(65536);
  });

  it.each(['json', 'binary-min'] as const)('sends a large game message through the queue (%s)', async (serialization) => {
    const { a, b } = await connectedPair({ flowControl: { maxMessageBytes: 2000 }, serialization });
    const got: Array<{ msg: NetMessage; reliable?: boolean }> = [];
    b.bus.on('netMessage', (msg, meta) => got.push({ msg, reliable: meta?.reliable }));
    const text = 'é'.repeat(20_000);

    await a.pm.sendMessageQueued('B', { t: 'payload', from: 'spoofed', ts: 1, seq: 1, payload: text, channel: 'c' });

    expect(a.wire.length).toBeGreaterThan(10);
    expect(a.wire.every((m) => sizeOf(m) <= 2000)).toBe(true);
    expect(got.length).toBe(1);
    expect(got[0].reliable).toBe(true);
    expect(got[0].msg.from).toBe('A');
    expect((got[0].msg as any).payload).toBe(text);
  });

  it('with flowControl.reliable, ordinary reliable sends and broadcasts use the queue', async () => {
    const debug: Array<{ type: string; delivered: number; queued: number }> = [];
    const { a, b } = await connectedPair({ flowControl: { reliable: true, maxMessageBytes: 1000 } });
    (a.pm as any).debug = { enabled: true, onSend: (i: any) => debug.push({ type: i.type, delivered: i.delivered, queued: i.queued }) };
    const got: NetMessage[] = [];
    b.bus.on('netMessage', (msg) => got.push(msg));
    const big = 'x'.repeat(5000);

    a.pm.send('B', { t: 'payload', from: 'A', ts: 1, payload: big });
    a.pm.broadcast({ t: 'payload', from: 'A', ts: 2, payload: 'small' });
    // Unreliable traffic is not queued
    a.pm.send('B', { t: 'move', from: 'A', ts: 3, position: { x: 1, y: 2 } });

    expect(a.wire.every((m) => sizeOf(m) <= 1000)).toBe(true);
    expect(got.map((m) => m.t)).toEqual(['payload', 'payload', 'move']);
    expect((got[0] as any).payload).toBe(big);
    expect(debug).toEqual([
      { type: 'send', delivered: 0, queued: 1 },
      { type: 'broadcast', delivered: 0, queued: 1 },
      { type: 'send', delivered: 1, queued: 0 },
    ]);
  });

  it('without flowControl.reliable, ordinary reliable sends go straight to the channel as before', async () => {
    const { a } = await connectedPair({ flowControl: { maxMessageBytes: 1000 } });
    a.pm.send('B', { t: 'payload', from: 'A', ts: 1, payload: 'x'.repeat(5000) });
    expect(a.wire.length).toBe(1);
    expect(sizeOf(a.wire[0])).toBeGreaterThan(5000);
  });

  it('holds data back while the channel is saturated and reports the backlog', async () => {
    const { a, b } = await connectedPair({ flowControl: { highWaterMarkBytes: 1000, lowWaterMarkBytes: 400 } });
    const got: ArrayBuffer[] = [];
    b.bus.on('binaryPayload', (_from, data) => got.push(data));
    a.reliable.bufferedAmount = 5000;

    let sent = false;
    const pending = a.pm.sendBinary('B', pattern(100)).then(() => { sent = true; });
    await Promise.resolve();

    expect(sent).toBe(false);
    expect(got.length).toBe(0);
    expect(a.pm.getReliableBacklog('B')).toBe(5000 + 104);
    expect(a.pm.getReliableBacklog('nobody')).toBe(0);

    a.reliable.bufferedAmount = 0;
    (a.reliable as any).onbufferedamountlow?.();
    await pending;

    expect(sent).toBe(true);
    expect(got.length).toBe(1);
    expect(a.pm.getReliableBacklog('B')).toBe(0);
  });

  it('queued data waits for the channel to open', async () => {
    const { a, b } = await connectedPair();
    const got: ArrayBuffer[] = [];
    b.bus.on('binaryPayload', (_from, data) => got.push(data));
    a.reliable.readyState = 'connecting';
    const pending = a.pm.sendBinary('B', pattern(10));
    expect(got.length).toBe(0);
    a.reliable.readyState = 'open';
    a.reliable.onopen?.();
    await pending;
    expect(got.length).toBe(1);
  });

  it('unreliable binary goes out at once on the unreliable channel, or not at all', async () => {
    const { a, b } = await connectedPair({ flowControl: { maxMessageBytes: 1000 } });
    const got: Array<{ data: ArrayBuffer; channel?: string }> = [];
    b.bus.on('binaryPayload', (_from, data, channel) => got.push({ data, channel }));

    await a.pm.sendBinary('B', pattern(16), 'pos', { unreliable: true });
    expect(a.unreliable.sent.length).toBe(1);
    expect(a.wire.length).toBe(0);
    expect(got.length).toBe(1);
    expect(got[0].channel).toBe('pos');

    await expect(a.pm.sendBinary('B', pattern(2000), 'pos', { unreliable: true })).rejects.toThrow('too large');
    // Channel closed: dropped silently, like any unreliable message
    a.unreliable.readyState = 'closed';
    await a.pm.sendBinary('B', pattern(16), 'pos', { unreliable: true });
    expect(got.length).toBe(1);
  });

  it('rejects for an unknown peer or an invalid channel name', async () => {
    const { a } = await connectedPair();
    await expect(a.pm.sendBinary('nobody', pattern(1))).rejects.toThrow('unknown peer "nobody"');
    await expect(a.pm.sendQueued('nobody', 'x')).rejects.toThrow('unknown peer');
    await expect(a.pm.sendBinary('B', pattern(1), 'x'.repeat(70_000))).rejects.toThrow('too long');
  });

  it('rejects a message that cannot be fragmented', async () => {
    const { a } = await connectedPair({ flowControl: { maxMessageBytes: 10 } });
    await expect(a.pm.sendBinary('B', pattern(100))).rejects.toThrow('too small');
  });

  it('broadcastBinary reaches every peer and only fails when the data cannot be sent at all', async () => {
    const { a, b } = await connectedPair();
    const got: ArrayBuffer[] = [];
    b.bus.on('binaryPayload', (_from, data) => got.push(data));
    await a.pm.broadcastBinary(pattern(8), 'c');
    expect(got.length).toBe(1);
    await expect(a.pm.broadcastBinary(pattern(8), 'x'.repeat(70_000))).rejects.toThrow('too long');
    // A peer leaving before its copy went out is given up, not an error
    a.reliable.bufferedAmount = 10_000_000;
    const pending = a.pm.broadcastBinary(pattern(8), 'c');
    a.signaling.__triggerRoster(['A']);
    await expect(pending).resolves.toBeUndefined();
    // Same for an unreliable copy that does not fit in one message
    const second = await connectedPair({ flowControl: { maxMessageBytes: 100 } });
    await expect(second.a.pm.broadcastBinary(pattern(500), 'c', { unreliable: true })).resolves.toBeUndefined();
    a.pm.dispose();
    await expect(a.pm.broadcastBinary(pattern(8))).resolves.toBeUndefined();
  });

  it('encodes a broadcast once: every peer queue shares the same bytes', async () => {
    const { a } = await connectedPair();
    const frames: unknown[] = [];
    const original = (a.pm as any).enqueueReliable.bind(a.pm);
    (a.pm as any).enqueueReliable = (peer: unknown, payload: unknown, lane: unknown) => { frames.push(payload); return original(peer, payload, lane); };
    // A second (not yet connected) entry in the peer table
    (a.pm as any).peers.set('C', { id: 'C', rtc: { close() {} }, pingMs: 0 });
    a.pm.broadcastBinary(pattern(8), 'c').catch(() => {});
    expect(frames.length).toBe(2);
    expect(frames[0]).toBe(frames[1]);
  });

  it('fails queued sends when the peer leaves', async () => {
    const { a } = await connectedPair();
    a.reliable.bufferedAmount = 10_000_000;
    const byRoster = a.pm.sendBinary('B', pattern(10));
    a.signaling.__triggerRoster(['A']);
    await expect(byRoster).rejects.toThrow('Peer "B" disconnected');

    const second = await connectedPair();
    second.a.reliable.bufferedAmount = 10_000_000;
    const byState = second.a.pm.sendBinary('B', pattern(10));
    second.a.rtc.connectionState = 'failed';
    second.a.rtc.onconnectionstatechange?.();
    await expect(byState).rejects.toThrow('disconnected');

    const third = await connectedPair();
    third.a.reliable.bufferedAmount = 10_000_000;
    const bySignaling = third.a.pm.sendBinary('B', pattern(10));
    third.a.pm.handleSignalingDisconnect();
    await expect(bySignaling).rejects.toThrow('disconnected');

    const fourth = await connectedPair();
    fourth.a.reliable.bufferedAmount = 10_000_000;
    const byDispose = fourth.a.pm.sendBinary('B', pattern(10));
    fourth.a.pm.dispose();
    await expect(byDispose).rejects.toThrow('disconnected');
  });

  it('drops malformed or abusive fragment sequences', async () => {
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const { a, b } = await connectedPair({ flowControl: { maxReassembledBytes: 100 }, debug: true });
    const got: unknown[] = [];
    b.bus.on('binaryPayload', (_from, data) => got.push(data));
    b.bus.on('netMessage', (m) => got.push(m));
    const feed = (frame: Uint8Array) => b.reliable.onmessage?.({ data: frame.buffer as ArrayBuffer });
    const part = new Uint8Array(10).fill(1);

    feed(encodeFragment(1, 1, 3, false, part));            // does not start at 0
    feed(encodeFragment(2, 0, 3, false, part));
    feed(encodeFragment(2, 2, 3, false, part));            // skipped index 1
    feed(encodeFragment(3, 0, 3, false, part));
    feed(encodeFragment(3, 1, 4, false, part));            // count changed
    feed(encodeFragment(4, 0, 2, false, part));
    feed(encodeFragment(4, 1, 2, false, new Uint8Array(0))); // empty part
    feed(encodeFragment(5, 0, 2, false, new Uint8Array(60)));
    feed(encodeFragment(5, 1, 2, false, new Uint8Array(60))); // over the reassembly limit
    feed(new Uint8Array([0, 2, 0]));                        // truncated header

    expect(got).toEqual([]);
    expect(spy).toHaveBeenCalledWith('[p2play] fragmented message dropped from', 'A');
    expect((b.pm.getPeer('A') as any).fragments.size).toBe(0);

    // From a connection that is not a peer: ignored
    (b.pm as any).onMessage('stranger', encodeFragment(1, 0, 1, false, part).buffer, 'reliable');
    expect(got).toEqual([]);
    spy.mockRestore();
  });

  it('bounds everything a peer has in reassembly at once, and ignores fragments on the unreliable channel', async () => {
    const { b } = await connectedPair({ flowControl: { maxReassembledBytes: 100 } });
    const got: ArrayBuffer[] = [];
    b.bus.on('binaryPayload', (_from, data) => got.push(data));
    const feed = (frame: Uint8Array, dc = b.reliable) => dc.onmessage?.({ data: frame.buffer as ArrayBuffer });
    const body = (n: number) => encodeBinaryFrame(undefined, new Uint8Array(n).fill(7));
    const half = (frame: Uint8Array, first: boolean) => frame.subarray(first ? 0 : frame.byteLength / 2, first ? frame.byteLength / 2 : undefined);

    // Two messages of 60 bytes each interleaved (normal and bulk lanes): 120 bytes held would exceed the limit
    const m1 = body(56);
    const m2 = body(56);
    feed(encodeFragment(1, 0, 2, false, half(m1, true)));
    feed(encodeFragment(2, 0, 2, false, half(m2, true)));
    feed(encodeFragment(1, 1, 2, false, half(m1, false)));   // completes message 1: 90 held at most
    expect(got.length).toBe(1);
    feed(encodeFragment(3, 0, 2, false, new Uint8Array(80))); // 30 + 80 > 100: dropped
    expect((b.pm.getPeer('A') as any).fragments.has(3)).toBe(false);
    feed(encodeFragment(2, 1, 2, false, half(m2, false)));   // message 2 was not affected
    expect(got.length).toBe(2);

    // The unreliable channel is unordered: nothing is reassembled from it
    feed(encodeFragment(9, 0, 1, false, body(4)), b.unreliable);
    expect(got.length).toBe(2);
    expect((b.pm.getPeer('A') as any).fragments.size).toBe(0);
  });

  it('routes other frame kinds to registered handlers and drops unknown ones', async () => {
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const { b } = await connectedPair({ debug: true });
    const seen: Array<{ from: string; kind: number }> = [];
    b.pm.registerFrameHandler(42, (from, frame) => seen.push({ from, kind: frame[1] }));
    b.reliable.onmessage?.({ data: new Uint8Array([0, 42, 1, 2, 3]).buffer });
    b.reliable.onmessage?.({ data: new Uint8Array([0, 43, 1]).buffer });
    b.reliable.onmessage?.({ data: new Uint8Array([0, 1, 0]).buffer }); // truncated binary frame
    expect(seen).toEqual([{ from: 'A', kind: 42 }]);
    expect(spy).toHaveBeenCalledWith('[p2play] parse dropped: invalid binary frame');
    spy.mockRestore();
  });

  it('with flowControl.reliable and binary serialization, messages are queued as binary', async () => {
    const { a, b } = await connectedPair({ flowControl: { reliable: true }, serialization: 'binary-min' });
    const got: NetMessage[] = [];
    b.bus.on('netMessage', (msg) => got.push(msg));
    a.pm.send('B', { t: 'payload', from: 'A', ts: 1, payload: 'bin' });
    expect(a.wire[0]).toBeInstanceOf(ArrayBuffer);
    expect((got[0] as any).payload).toBe('bin');
  });

  it('the backlog only counts the queue while the reliable channel does not exist yet', async () => {
    const { a } = await connectedPair();
    const peer = a.pm.getPeer('B')!;
    peer.dcReliable = undefined;
    a.pm.sendBinary('B', pattern(10)).catch(() => {});
    expect(a.pm.getReliableBacklog('B')).toBe(14);
  });

  it('counts the backlog in bytes, whatever the characters', async () => {
    const { a } = await connectedPair();
    a.reliable.bufferedAmount = 10_000_000; // saturated: everything stays in the queue
    a.pm.sendQueued('B', 'abc').catch(() => {});
    expect(a.pm.getReliableBacklog('B')).toBe(10_000_000 + 3);
    a.pm.sendQueued('B', 'é€😀\ud800').catch(() => {}); // 2 + 3 + 4 bytes, and a lone surrogate (3)
    expect(a.pm.getReliableBacklog('B')).toBe(10_000_000 + 3 + 12);
    expect(new TextEncoder().encode('é€😀').byteLength).toBe(9);
  });

  it('drops a broken fragment sequence quietly when debug is off', async () => {
    const { b } = await connectedPair();
    const got: unknown[] = [];
    b.bus.on('binaryPayload', (_from, data) => got.push(data));
    b.reliable.onmessage?.({ data: encodeFragment(1, 0, 2, false, new Uint8Array(4)).buffer as ArrayBuffer });
    b.reliable.onmessage?.({ data: encodeFragment(1, 0, 2, false, new Uint8Array(4)).buffer as ArrayBuffer });
    expect(got).toEqual([]);
  });
});
