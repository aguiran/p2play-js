import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ReliableSendQueue, QueueChannel } from '../src/net/ReliableSendQueue';

class Channel implements QueueChannel {
  readyState = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onbufferedamountlow: ((ev: Event) => void) | null = null;
  sent: Array<string | ArrayBuffer> = [];
  /** When set, every send adds its size to bufferedAmount, like a real channel */
  accumulate = true;
  failNext = false;
  send(data: string | ArrayBuffer) {
    if (this.failNext) { this.failNext = false; throw new Error('send failed'); }
    this.sent.push(data);
    if (this.accumulate) this.bufferedAmount += typeof data === 'string' ? data.length : data.byteLength;
  }
  /** The network took `bytes` out of the buffer */
  drain(bytes: number) {
    const before = this.bufferedAmount;
    this.bufferedAmount = Math.max(0, this.bufferedAmount - bytes);
    if (before > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) {
      this.onbufferedamountlow?.({} as Event);
    }
  }
}

const settings = { highWaterMarkBytes: 100, lowWaterMarkBytes: 40, pollIntervalMs: 50 };
const buf = (n: number) => new ArrayBuffer(n);
const settled = async (p: Promise<void>) => {
  let state = 'pending';
  p.then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
  await Promise.resolve(); await Promise.resolve();
  return state;
};

describe('ReliableSendQueue', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('sends immediately while the channel has room and resolves once handed over', async () => {
    const dc = new Channel();
    const q = new ReliableSendQueue(() => dc, settings);
    const p = q.enqueue(['hello']);
    expect(dc.sent).toEqual(['hello']);
    expect(await settled(p)).toBe('resolved');
    expect(q.pendingBytes).toBe(0);
    expect(dc.bufferedAmountLowThreshold).toBe(20);
  });

  it('holds messages back above the high water mark and resumes when the buffer drains', async () => {
    const dc = new Channel();
    const q = new ReliableSendQueue(() => dc, settings);
    const first = q.enqueue([buf(60)]);
    const second = q.enqueue([buf(60)]);
    const third = q.enqueue([buf(10)]);
    // 60 then 120 buffered: the third waits
    expect(dc.sent.length).toBe(2);
    expect(await settled(first)).toBe('resolved');
    expect(await settled(second)).toBe('resolved');
    expect(await settled(third)).toBe('pending');
    expect(q.pendingBytes).toBe(10);

    dc.drain(110); // 10 left: under the low threshold, the channel signals it
    expect(dc.sent.length).toBe(3);
    expect(await settled(third)).toBe('resolved');
    expect(q.pendingBytes).toBe(0);
  });

  it('falls back to polling when the channel never signals that it drained', async () => {
    const dc = new Channel();
    const q = new ReliableSendQueue(() => dc, settings);
    q.enqueue([buf(120)]);
    const waiting = q.enqueue([buf(5)]);
    expect(dc.sent.length).toBe(1);
    dc.bufferedAmount = 0; // drained silently
    await vi.advanceTimersByTimeAsync(49);
    expect(dc.sent.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(dc.sent.length).toBe(2);
    expect(await settled(waiting)).toBe('resolved');
  });

  it('keeps polling while the channel stays full', async () => {
    const dc = new Channel();
    const q = new ReliableSendQueue(() => dc, settings);
    dc.bufferedAmount = 500;
    q.enqueue([buf(5)]);
    await vi.advanceTimersByTimeAsync(200);
    expect(dc.sent.length).toBe(0);
    dc.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(50);
    expect(dc.sent.length).toBe(1);
  });

  it('sends the parts of a message in order and resolves after the last one', async () => {
    const dc = new Channel();
    const q = new ReliableSendQueue(() => dc, settings);
    const p = q.enqueue([buf(60), buf(60), buf(60)]);
    expect(dc.sent.length).toBe(2);
    expect(await settled(p)).toBe('pending');
    expect(q.pendingBytes).toBe(60);
    dc.drain(120);
    expect(dc.sent.length).toBe(3);
    expect(await settled(p)).toBe('resolved');
  });

  it('bulk data only goes out under the low water mark and never before waiting messages', async () => {
    const dc = new Channel();
    const q = new ReliableSendQueue(() => dc, settings);
    const bulk1 = q.enqueue([buf(30)], 'bulk');
    const bulk2 = q.enqueue([buf(30)], 'bulk');
    const bulk3 = q.enqueue([buf(30)], 'bulk');
    // 30 buffered (< 40) then 60: the third chunk waits although the high mark (100) is far
    expect(dc.sent.length).toBe(2);
    expect(await settled(bulk3)).toBe('pending');

    // A game message still fits under the high water mark and jumps the bulk queue
    const message = q.enqueue(['sync']);
    expect(dc.sent[2]).toBe('sync');
    expect(await settled(message)).toBe('resolved');
    expect(await settled(bulk3)).toBe('pending');

    dc.drain(64);
    expect(dc.sent.length).toBe(4);
    expect(await settled(bulk1)).toBe('resolved');
    expect(await settled(bulk2)).toBe('resolved');
    expect(await settled(bulk3)).toBe('resolved');
  });

  it('bulk data waits behind game messages that are themselves waiting', async () => {
    const dc = new Channel();
    const q = new ReliableSendQueue(() => dc, settings);
    dc.bufferedAmount = 200;
    q.enqueue([buf(10)], 'bulk');
    q.enqueue(['message']);
    expect(dc.sent).toEqual([]);
    dc.accumulate = false;
    dc.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(50);
    expect(dc.sent[0]).toBe('message');
    expect(dc.sent.length).toBe(2);
  });

  it('waits for the channel to exist and to open', async () => {
    let dc: Channel | undefined;
    const q = new ReliableSendQueue(() => dc, settings);
    const p = q.enqueue(['early']);
    expect(await settled(p)).toBe('pending');
    dc = new Channel();
    dc.readyState = 'connecting';
    q.pump();
    expect(dc.sent).toEqual([]);
    dc.readyState = 'open';
    q.pump(); // what the channel's "open" handler does
    expect(dc.sent).toEqual(['early']);
    expect(await settled(p)).toBe('resolved');
  });

  it('re-wires the drain signal when the channel is replaced', () => {
    let dc = new Channel();
    const q = new ReliableSendQueue(() => dc, settings);
    q.enqueue(['a']);
    const first = dc;
    dc = new Channel();
    q.enqueue(['b']);
    expect(first.sent).toEqual(['a']);
    expect(dc.sent).toEqual(['b']);
    expect(typeof dc.onbufferedamountlow).toBe('function');
  });

  it('rejects a message the channel refuses and goes on with the next', async () => {
    const dc = new Channel();
    const q = new ReliableSendQueue(() => dc, settings);
    dc.failNext = true;
    const bad = q.enqueue([buf(10), buf(10)]);
    const good = q.enqueue(['ok']);
    await expect(bad).rejects.toThrow('send failed');
    expect(await settled(good)).toBe('resolved');
    expect(dc.sent).toEqual(['ok']);
    expect(q.pendingBytes).toBe(0);
  });

  it('wraps non-Error failures', async () => {
    const dc = new Channel();
    dc.send = () => { throw 'boom'; };
    const q = new ReliableSendQueue(() => dc, settings);
    await expect(q.enqueue(['x'])).rejects.toThrow('boom');
  });

  it('fail() rejects everything still queued', async () => {
    const dc = new Channel();
    const q = new ReliableSendQueue(() => dc, settings);
    dc.bufferedAmount = 500;
    const a = q.enqueue(['a']);
    const b = q.enqueue([buf(4)], 'bulk');
    q.fail(new Error('peer gone'));
    await expect(a).rejects.toThrow('peer gone');
    await expect(b).rejects.toThrow('peer gone');
    expect(q.pendingBytes).toBe(0);
    dc.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(200);
    expect(dc.sent).toEqual([]);
  });
});
