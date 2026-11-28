import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TransferManager } from '../src/transfer/TransferManager';
import { decodeTransferChunk, encodeTransferChunk, encodeTransferControl, frameKind, FRAME_TRANSFER_CHUNK } from '../src/net/frames';
import { installFakeRTC } from './helpers/fakes';
import { connectedPair, PairOptions, Side } from './helpers/pair';
import type { CompletedTransfer, FailedTransfer, IncomingTransferOffer, TransferOptions, TransferProgress } from '../src/types';

const pattern = (n: number) => { const u = new Uint8Array(n); for (let i = 0; i < n; i++) u[i] = (i * 13 + 5) & 255; return u; };
const tick = async (n = 20) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

interface Recorder {
  tm: TransferManager;
  offers: IncomingTransferOffer[];
  progress: TransferProgress[];
  complete: CompletedTransfer[];
  errors: FailedTransfer[];
}

function manager(side: Side, options?: TransferOptions): Recorder {
  const tm = new TransferManager(side.pm, side.bus, options);
  const r: Recorder = { tm, offers: [], progress: [], complete: [], errors: [] };
  tm.on('offer', (o) => r.offers.push(o));
  tm.on('progress', (p) => r.progress.push(p));
  tm.on('complete', (c) => r.complete.push(c));
  tm.on('error', (e) => r.errors.push(e));
  return r;
}

async function setup(pair: PairOptions = {}, sender?: TransferOptions, receiver?: TransferOptions) {
  const { a, b } = await connectedPair({ flowControl: { maxMessageBytes: 1000 }, ...pair });
  return { a, b, A: manager(a, sender), B: manager(b, receiver) };
}

const chunksOnWire = (side: Side) => side.wire.filter((m) => typeof m !== 'string' && frameKind(new Uint8Array(m)) === FRAME_TRANSFER_CHUNK);

describe('TransferManager', () => {
  beforeEach(() => { installFakeRTC(); });
  afterEach(() => { vi.useRealTimers(); });

  it('sends bytes to a peer in chunks, with progress on both sides', async () => {
    const { a, A, B } = await setup();
    const data = pattern(10_000);

    const transfer = A.tm.send('B', data, { id: 'pack-1', name: 'level.pack', type: 'application/zip', meta: { v: 2 } });
    await transfer.done;

    expect(transfer).toMatchObject({ id: 'pack-1', peerId: 'B', size: 10_000, sentBytes: 10_000 });
    expect(B.offers.length).toBe(1);
    expect(B.offers[0]).toMatchObject({ id: 'pack-1', peerId: 'A', direction: 'receive', size: 10_000, name: 'level.pack', type: 'application/zip', meta: { v: 2 }, receivedBytes: 0 });
    expect(B.complete.length).toBe(1);
    expect(B.complete[0].data).toEqual(data);
    expect(B.complete[0]).toMatchObject({ id: 'pack-1', peerId: 'A', direction: 'receive', size: 10_000, name: 'level.pack' });
    expect(A.complete).toEqual([{ id: 'pack-1', peerId: 'B', direction: 'send', size: 10_000, name: 'level.pack', type: 'application/zip', meta: { v: 2 } }]);
    // Raw binary chunks, each within the message size limit
    const chunks = chunksOnWire(a);
    expect(chunks.length).toBeGreaterThan(10);
    expect(chunks.every((m) => (m as ArrayBuffer).byteLength <= 1000)).toBe(true);
    expect(B.progress.map((p) => p.transferredBytes).at(-1)).toBe(10_000);
    expect(A.progress.map((p) => p.transferredBytes).at(-1)).toBe(10_000);
    expect(B.progress.every((p, i, all) => i === 0 || p.transferredBytes > all[i - 1].transferredBytes)).toBe(true);
    expect(A.errors).toEqual([]);
    expect(B.tm.getReceivedBytes('pack-1')).toBe(0);
  });

  it('accepts ArrayBuffer, typed array views and Blob sources, and generates ids', async () => {
    const { A, B } = await setup({}, { chunkBytes: 300 });
    const data = pattern(1000);
    const t1 = A.tm.send('B', data.buffer.slice(0));
    const t2 = A.tm.send('B', new DataView(data.buffer, 100, 50));
    const t3 = A.tm.send('B', new Blob([data], { type: 'image/png' }), { name: 'a.png' });
    const t4 = A.tm.send('B', new Blob([data]), { type: 'text/plain' });
    await Promise.all([t1.done, t2.done, t3.done, t4.done]);
    expect(new Set([t1.id, t2.id, t3.id, t4.id]).size).toBe(4);
    const byId = new Map(B.complete.map((c) => [c.id, c]));
    expect(byId.get(t1.id)!.data).toEqual(data);
    expect(byId.get(t2.id)!.data).toEqual(data.subarray(100, 150));
    expect(byId.get(t3.id)!.data).toEqual(data);
    expect(byId.get(t3.id)!.type).toBe('image/png');
    expect(byId.get(t4.id)!.type).toBe('text/plain');
    expect(byId.get(t1.id)!.type).toBeUndefined();
  });

  it('sends an empty file', async () => {
    const { A, B } = await setup();
    await A.tm.send('B', new Uint8Array(0), { id: 'empty' }).done;
    expect(B.complete[0].data!.byteLength).toBe(0);
  });

  it('lets the application decide: accept later or reject', async () => {
    const { A, B } = await setup({}, undefined, { autoAccept: false });
    const kept = A.tm.send('B', pattern(500), { id: 'wanted' });
    const refused = A.tm.send('B', pattern(500), { id: 'cached' });
    await tick();
    expect(B.offers.map((o) => o.id)).toEqual(['wanted', 'cached']);
    expect(B.complete).toEqual([]);

    B.offers[1].reject('already-have');
    B.offers[1].accept(); // too late: ignored
    await expect(refused.done).rejects.toThrow('rejected: already-have');
    expect(A.errors.map((e) => [e.id, e.reason])).toEqual([['cached', 'rejected: already-have']]);

    B.offers[0].accept();
    B.offers[0].accept(); // second call ignored
    B.offers[0].reject(); // ignored
    await kept.done;
    expect(B.complete.map((c) => c.id)).toEqual(['wanted']);

    const plain = A.tm.send('B', pattern(10), { id: 'no-reason' });
    await tick();
    B.offers[2].reject();
    await expect(plain.done).rejects.toThrow('rejected: rejected');
  });

  it('refuses transfers that are too large or malformed', async () => {
    const { a, b, A, B } = await setup({}, undefined, { maxSizeBytes: 100 });
    await expect(A.tm.send('B', pattern(101), { id: 'big' }).done).rejects.toThrow('rejected: too-large');
    expect(B.offers).toEqual([]);
    // Hand-made invalid offers and noise are ignored
    for (const bad of [{ t: 'offer', id: '', size: 1 }, { t: 'offer', id: 'x', size: -1 }, { t: 'offer', id: 'x', size: 1.5 }, { t: 'offer', id: 7, size: 1 }, null, 'text', { t: 'done', id: 'unknown' }]) {
      b.reliable.onmessage?.({ data: encodeTransferControl(bad).buffer as ArrayBuffer });
    }
    b.reliable.onmessage?.({ data: new Uint8Array([0, 4, 123]).buffer });
    b.reliable.onmessage?.({ data: new Uint8Array([0, 3]).buffer });
    b.reliable.onmessage?.({ data: encodeTransferChunk('unknown', 0, pattern(4)).buffer as ArrayBuffer });
    expect(B.offers).toEqual([]);
    expect(B.errors).toEqual([]);
    expect(() => A.tm.send('B', pattern(1), { id: '' })).toThrow('non-empty');
    expect(() => A.tm.send('B', pattern(1), { id: 'x'.repeat(300) })).toThrow('255 bytes');
    expect(a.pm.getPeerIds()).toEqual(['B']);
  });

  it('bounds what unfinished incoming transfers can hold, making room with interrupted ones first', async () => {
    // Room for 250 announced bytes in all; each transfer may be 100 at most
    const { a, b, A, B } = await setup({}, { chunkBytes: 50 }, { autoAccept: false, maxSizeBytes: 100, maxTotalBytes: 250 });
    const t1 = A.tm.send('B', pattern(100), { id: 't1' });
    const t2 = A.tm.send('B', pattern(100), { id: 't2' });
    await tick();
    // A third one does not fit while the first two are pending
    await expect(A.tm.send('B', pattern(100), { id: 't3' }).done).rejects.toThrow('rejected: busy');
    expect(B.offers.map((o) => o.id)).toEqual(['t1', 't2']);
    // Offering a known transfer again is not counted twice
    b.reliable.onmessage?.({ data: encodeTransferControl({ t: 'offer', id: 't2', size: 100 }).buffer as ArrayBuffer });
    expect(B.offers.map((o) => o.id)).toEqual(['t1', 't2', 't2']);

    // The sender goes away: both stay as interrupted transfers kept for a resume...
    a.bus.emit('peerLeave', 'B');
    b.bus.emit('peerLeave', 'A');
    await expect(t1.done).rejects.toThrow('peer-left');
    await expect(t2.done).rejects.toThrow('peer-left');
    // ...and the oldest is forgotten when a new transfer needs the room
    const t4 = A.tm.send('B', pattern(100), { id: 't4' });
    await tick();
    expect(B.offers.at(-1)!.id).toBe('t4');
    expect([...(B.tm as any).incoming.keys()]).toEqual(['t2', 't4']);
    B.offers.at(-1)!.accept();
    await t4.done;
    expect(B.complete.map((c) => c.id)).toEqual(['t4']);
  });

  it('the total bound is never lower than the size of one transfer, and defaults to four of them', async () => {
    const { b } = await setup();
    expect((new TransferManager(b.pm, b.bus, { maxSizeBytes: 100, maxTotalBytes: 10 }) as any).options.maxTotalBytes).toBe(100);
    expect((new TransferManager(b.pm, b.bus, { maxSizeBytes: 100 }) as any).options.maxTotalBytes).toBe(400);
  });

  it('refuses the same transfer twice at the same time', async () => {
    const { A } = await setup({}, undefined, { autoAccept: false });
    A.tm.send('B', pattern(10), { id: 'same' });
    expect(() => A.tm.send('B', pattern(10), { id: 'same' })).toThrow('already in progress');
  });

  it('fails when the peer is unknown or never answers', async () => {
    const { A } = await setup({ deliver: false }, { offerTimeoutMs: 5000 });
    vi.useFakeTimers();
    const nobody = A.tm.send('nobody', pattern(10));
    await expect(nobody.done).rejects.toThrow('peer-left');

    const silent = A.tm.send('B', pattern(10), { id: 'silent' });
    const outcome = silent.done.then(() => 'ok', (e) => String(e.message));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await outcome).toContain('timeout');
    expect(A.errors.map((e) => e.reason)).toEqual(['peer-left', 'timeout']);
  });

  it('can be cancelled by the sender; the receiver is told', async () => {
    const { a, A, B } = await setup({}, { chunkBytes: 100 });
    a.reliable.bufferedAmount = 10_000_000; // nothing leaves yet
    const transfer = A.tm.send('B', pattern(1000), { id: 'c' });
    a.reliable.bufferedAmount = 0;
    (a.reliable as any).onbufferedamountlow?.();
    await tick(4);
    transfer.cancel();
    transfer.cancel();
    await expect(transfer.done).rejects.toThrow('cancelled');
    await tick();
    expect(A.errors.map((e) => e.reason)).toEqual(['cancelled']);
    expect(B.errors.map((e) => [e.id, e.reason])).toEqual([['c', 'cancelled']]);
    expect(B.complete).toEqual([]);
    expect(B.tm.getReceivedBytes('c')).toBe(0);
  });

  it('can be dropped by the receiver; the sender is told', async () => {
    const { A, B } = await setup({}, undefined, { autoAccept: false });
    const transfer = A.tm.send('B', pattern(1000), { id: 'd' });
    await tick();
    B.tm.discard('d');
    B.tm.discard('unknown');
    await expect(transfer.done).rejects.toThrow('cancelled');
    expect(B.tm.getReceivedBytes('d')).toBe(0);
  });

  it('keeps the bytes of a transfer broken on the way, and another sender can resume it', async () => {
    const data = pattern(5000);
    const { a, b, A, B } = await setup({}, { chunkBytes: 500 });
    // The channel refuses the 5th chunk
    let passed = 0;
    const deliver = a.reliable.send.bind(a.reliable);
    a.reliable.send = (m) => {
      const isChunk = typeof m !== 'string' && frameKind(new Uint8Array(m)) === FRAME_TRANSFER_CHUNK;
      if (isChunk && ++passed > 4) throw new Error('link down');
      deliver(m);
    };
    const broken = A.tm.send('B', data, { id: 'sha-abc' });
    await expect(broken.done).rejects.toThrow('send-failed');
    expect(B.errors.map((e) => [e.reason, e.transferredBytes])).toEqual([['send-failed', 2000]]);
    expect(B.tm.getReceivedBytes('sha-abc')).toBe(2000);

    // Another peer (the new host) offers the same content: only the rest is requested
    (B.tm as any).handleControl('C', { t: 'offer', id: 'sha-abc', size: 5000 });
    expect(B.offers.at(-1)).toMatchObject({ peerId: 'C', receivedBytes: 2000 });
    (B.tm as any).handleChunk('C', encodeTransferChunk('sha-abc', 2000, data.subarray(2000, 5000)));
    expect(B.complete.at(-1)!.data).toEqual(data);
    expect(B.complete.at(-1)!.peerId).toBe('C');
    expect(b.pm.getPeerIds()).toEqual(['A']);
  });

  it('keeps the received bytes when the sender disappears and resumes with the next offer', async () => {
    const data = pattern(5000);
    const { a, b, A, B } = await setup({}, { chunkBytes: 500 });
    // Stop delivering after 4 chunks without telling anyone (connection dying)
    let passed = 0;
    const deliver = a.reliable.send.bind(a.reliable);
    a.reliable.send = (m) => {
      const isChunk = typeof m !== 'string' && frameKind(new Uint8Array(m)) === FRAME_TRANSFER_CHUNK;
      if (isChunk && ++passed > 4) return;
      deliver(m);
    };
    const first = A.tm.send('B', data, { id: 'sha-abc' });
    await tick(60);
    expect(B.tm.getReceivedBytes('sha-abc')).toBe(2000);

    // Both sides see the other leave
    a.bus.emit('peerLeave', 'B');
    b.bus.emit('peerLeave', 'A');
    await expect(first.done).rejects.toThrow('peer-left');
    expect(B.errors.map((e) => [e.reason, e.transferredBytes])).toEqual([['peer-left', 2000]]);
    expect(B.tm.getReceivedBytes('sha-abc')).toBe(2000);

    // Same content offered again: only the missing part travels
    a.reliable.send = deliver;
    a.wire.length = 0;
    const second = A.tm.send('B', data, { id: 'sha-abc' });
    await second.done;

    expect(B.offers.at(-1)!.receivedBytes).toBe(2000);
    const offsets = chunksOnWire(a).map((m) => decodeTransferChunk(new Uint8Array(m as ArrayBuffer))!.offset);
    expect(offsets[0]).toBe(2000);
    expect(offsets.length).toBe(6);
    expect(B.complete.at(-1)!.data).toEqual(data);
    expect(A.progress.filter((p) => p.id === 'sha-abc').at(-1)!.transferredBytes).toBe(5000);
  });

  it('does not reuse kept bytes when the announced size differs, and forgets them after a while', async () => {
    const { a, b, A, B } = await setup({}, { chunkBytes: 500 }, { keepPartialMs: 1000 });
    vi.useFakeTimers();
    let passed = 0;
    const deliver = a.reliable.send.bind(a.reliable);
    const lossy = (m: string | ArrayBuffer) => {
      const isChunk = typeof m !== 'string' && frameKind(new Uint8Array(m)) === FRAME_TRANSFER_CHUNK;
      if (isChunk && ++passed > 2) return;
      deliver(m);
    };
    a.reliable.send = lossy;
    A.tm.send('B', pattern(3000), { id: 'x' }).done.catch(() => {});
    await vi.advanceTimersByTimeAsync(10);
    a.bus.emit('peerLeave', 'B');
    b.bus.emit('peerLeave', 'A');
    b.bus.emit('peerLeave', 'A'); // already paused: nothing more
    expect(B.tm.getReceivedBytes('x')).toBe(1000);
    expect(B.errors.length).toBe(1);

    // Different size under the same id: start from zero
    a.reliable.send = deliver;
    const other = pattern(2000);
    await A.tm.send('B', other, { id: 'x' }).done;
    expect(B.offers.at(-1)!.receivedBytes).toBe(0);
    expect(B.complete.at(-1)!.data).toEqual(other);

    // Kept bytes expire
    passed = 0;
    a.reliable.send = lossy;
    A.tm.send('B', pattern(3000), { id: 'y' }).done.catch(() => {});
    await vi.advanceTimersByTimeAsync(10);
    b.bus.emit('peerLeave', 'A');
    expect(B.tm.getReceivedBytes('y')).toBe(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(B.tm.getReceivedBytes('y')).toBe(0);
  });

  it('an offer left unanswered is forgotten when its sender leaves, and its accept() does nothing afterwards', async () => {
    const { b, A, B } = await setup({}, undefined, { autoAccept: false });
    A.tm.send('B', pattern(100), { id: 'late' }).done.catch(() => {});
    await tick();
    b.bus.emit('peerLeave', 'A');
    expect(B.errors).toEqual([]);
    const wireBefore = b.wire.length;
    B.offers[0].accept();
    B.offers[0].reject();
    expect(b.wire.length).toBe(wireBefore);
    B.tm.discard('late');
    expect(b.wire.length).toBe(wireBefore);
  });

  it('refuses a second sender while a transfer with the same id is being received', async () => {
    const { b, B } = await setup({}, undefined, { autoAccept: false });
    const offer = (from: string) => (B.tm as any).handleControl(from, { t: 'offer', id: 'shared', size: 10 });
    offer('A');
    const before = b.wire.length;
    offer('C');
    expect(B.offers.length).toBe(1);
    // Rejected towards C (unknown peer here, so nothing on A's wire)
    expect(b.wire.length).toBe(before);
    // The same sender offering again simply replaces its previous offer
    offer('A');
    expect(B.offers.length).toBe(2);
    B.offers[0].accept(); // stale offer object: ignored
    expect(B.tm.getReceivedBytes('shared')).toBe(0);
    B.offers[1].accept();
    expect(b.wire.length).toBe(before + 1);
  });

  it('ignores chunks that are not the next expected bytes and asks again after a gap', async () => {
    const { b, A, B } = await setup({ deliver: false }, undefined, undefined);
    (B.tm as any).handleControl('A', { t: 'offer', id: 'g', size: 300 });
    const feed = (offset: number, n: number, from = 'A') => (B.tm as any).handleChunk(from, encodeTransferChunk('g', offset, pattern(n)));
    b.wire.length = 0;
    feed(0, 100);
    feed(0, 100);         // duplicate: ignored
    feed(100, 100, 'C');  // wrong sender: ignored
    feed(150, 100);       // gap: ask again from 100
    feed(100, 500);       // beyond the announced size: ignored
    expect(B.tm.getReceivedBytes('g')).toBe(100);
    expect(b.wire.length).toBe(1);
    feed(100, 200);
    expect(B.complete.length).toBe(1);
    expect(A.errors).toEqual([]);
  });

  it('restarts from the offset the receiver asks for, and ignores invalid requests', async () => {
    const { a, A } = await setup({ deliver: false }, { chunkBytes: 100 });
    const transfer = A.tm.send('B', pattern(400), { id: 'r' });
    const control = (m: unknown) => (A.tm as any).handleControl('B', m);
    control({ t: 'accept', id: 'r', offset: -1 });
    control({ t: 'accept', id: 'r', offset: 9999 });
    control({ t: 'accept', id: 'r', offset: 1.5 });
    await tick();
    expect(chunksOnWire(a).length).toBe(0);
    control({ t: 'accept', id: 'r', offset: 0 });
    control({ t: 'accept', id: 'r', offset: 200 }); // supersedes the first run
    await tick(40);
    const offsets = chunksOnWire(a).map((m) => decodeTransferChunk(new Uint8Array(m as ArrayBuffer))!.offset);
    expect(offsets.slice(-2)).toEqual([200, 300]);
    control({ t: 'done', id: 'r' });
    await transfer.done;
    expect(transfer.sentBytes).toBe(400);
  });

  it('a transfer cancelled by the receiver stops the sender', async () => {
    const { A } = await setup({ deliver: false });
    const transfer = A.tm.send('B', pattern(400), { id: 'k' });
    (A.tm as any).handleControl('B', { t: 'cancel', id: 'k' });
    await expect(transfer.done).rejects.toThrow('cancelled');
    const again = A.tm.send('B', pattern(400), { id: 'k2' });
    (A.tm as any).handleControl('B', { t: 'reject', id: 'k2' });
    await expect(again.done).rejects.toThrow('rejected: rejected');
  });

  it('listeners can be removed, and a throwing listener does not break a transfer', async () => {
    const { A, B } = await setup();
    const seen: string[] = [];
    const off = B.tm.on('complete', (c) => seen.push(c.id));
    B.tm.on('complete', () => { throw new Error('listener bug'); });
    await A.tm.send('B', pattern(10), { id: 'one' }).done;
    off();
    await A.tm.send('B', pattern(10), { id: 'two' }).done;
    expect(seen).toEqual(['one']);
  });

  it('dispose() fails what is in progress and refuses new transfers', async () => {
    const { b, A, B } = await setup({}, undefined, { autoAccept: false });
    const transfer = A.tm.send('B', pattern(100), { id: 'z' });
    await tick();
    A.tm.dispose();
    A.tm.dispose();
    await expect(transfer.done).rejects.toThrow('disposed');
    expect(() => A.tm.send('B', pattern(1))).toThrow('disposed');
    B.tm.dispose();
    expect(B.tm.getReceivedBytes('z')).toBe(0);
    // Late control messages after dispose are ignored
    (B.tm as any).handleControl('A', { t: 'offer', id: 'after', size: 1 });
    expect(B.offers.length).toBe(1);
    expect(b.pm.getPeerIds()).toEqual(['A']);
  });

  it('stops reading a Blob once the transfer is cancelled', async () => {
    const { a, A } = await setup({ deliver: false }, { chunkBytes: 100 });
    const transfer = A.tm.send('B', new Blob([pattern(1000)]), { id: 'blob' });
    (A.tm as any).handleControl('B', { t: 'accept', id: 'blob', offset: 0 });
    transfer.cancel(); // while the first slice is being read
    await expect(transfer.done).rejects.toThrow('cancelled');
    await tick(40);
    expect(chunksOnWire(a).length).toBe(0);
  });

  it('a peer leaving while chunks are queued fails the transfer as "peer-left"', async () => {
    const { a, A } = await setup({ deliver: false }, { chunkBytes: 100 });
    const toB = A.tm.send('B', pattern(1000), { id: 'q' });
    a.reliable.bufferedAmount = 10_000_000;
    (A.tm as any).handleControl('B', { t: 'accept', id: 'q', offset: 0 });
    // Someone else leaving changes nothing
    a.bus.emit('peerLeave', 'C');
    expect(A.errors).toEqual([]);
    a.signaling.__triggerRoster(['A']);
    await expect(toB.done).rejects.toThrow('peer-left');
    await tick();
    expect(A.errors.map((e) => e.reason)).toEqual(['peer-left']);
  });

  it('ignores control messages it does not know and cancels without a reason', async () => {
    const { A, B } = await setup({ deliver: false }, undefined, { autoAccept: false });
    const transfer = A.tm.send('B', pattern(10), { id: 'u' });
    (A.tm as any).handleControl('B', { t: 'weird', id: 'u' });
    expect(A.errors).toEqual([]);
    transfer.cancel();
    await expect(transfer.done).rejects.toThrow('cancelled');

    (B.tm as any).handleControl('A', { t: 'offer', id: 'v', size: 10 });
    (B.tm as any).handleControl('A', { t: 'cancel', id: 'v' });
    expect(B.errors.map((e) => [e.id, e.reason])).toEqual([['v', 'cancelled']]);
    // A cancel for a transfer that is paused, unknown or from someone else is ignored
    (B.tm as any).handleControl('A', { t: 'cancel', id: 'v' });
    (B.tm as any).handleControl('A', { t: 'offer', id: 'w', size: 10 });
    (B.tm as any).handleControl('C', { t: 'cancel', id: 'w' });
    expect(B.errors.length).toBe(1);
  });
});
