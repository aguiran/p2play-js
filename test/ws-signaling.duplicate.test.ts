import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { WebSocketSignaling, SIGNALING_DUPLICATE_ID } from '../src/net/WebSocketSignaling';

class FakeWebSocket {
  readyState = 0;
  private listeners: Record<string, Function[]> = {};
  sent: string[] = [];
  closeCalls = 0;
  constructor(public url: string) {}
  addEventListener(event: string, cb: Function) { (this.listeners[event] ??= []).push(cb); }
  send(data: string) { this.sent.push(data); }
  close() { this.closeCalls++; if (this.readyState === 3) return; this.readyState = 3; this.listeners['close']?.forEach((cb) => cb()); }
  _open() { this.readyState = 1; this.listeners['open']?.forEach((cb) => cb()); }
  _receive(msg: unknown) { this.listeners['message']?.forEach((cb) => cb({ data: JSON.stringify(msg) })); }
  _error() { this.listeners['error']?.forEach((cb) => cb()); }
}

describe('WebSocketSignaling: duplicate player id and server errors', () => {
  let instances: FakeWebSocket[];

  beforeEach(() => {
    instances = [];
    (globalThis as any).WebSocket = class extends FakeWebSocket {
      constructor(url: string) { super(url); instances.push(this); }
    };
  });
  afterEach(() => { delete (globalThis as any).WebSocket; vi.useRealTimers(); });

  it('exports the code as a constant', () => {
    expect(SIGNALING_DUPLICATE_ID).toBe('duplicate_id');
  });

  it('reports a duplicate id through onError, then stops for good', async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const sig = new WebSocketSignaling('P1', 'room', 'ws://fake', { reconnect: true, onError, reconnectOptions: { baseMs: 50, maxMs: 50 } });
    const rosters: string[][] = [];
    sig.onRoster((r) => rosters.push(r));
    instances[0]._open();
    await sig.register();

    instances[0]._receive({ sys: 'error', roomId: 'room', code: 'duplicate_id' });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(SIGNALING_DUPLICATE_ID);
    expect(instances[0].readyState).toBe(3);

    // The roster a lenient server still sends is not acted upon, and no reconnection is attempted
    instances[0]._receive({ sys: 'roster', roomId: 'room', roster: ['P1', 'P2'] });
    expect(rosters).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(instances.length).toBe(1);
    expect(sig.isReconnecting).toBe(false);
  });

  it('works without an onError callback', async () => {
    const sig = new WebSocketSignaling('P1', 'room', 'ws://fake');
    instances[0]._open();
    await sig.register();
    expect(() => instances[0]._receive({ sys: 'error', roomId: 'room', code: 'duplicate_id' })).not.toThrow();
    expect(instances[0].readyState).toBe(3);
  });

  it('delivers server errors that do not name a room, and ignores those of another room', async () => {
    const onError = vi.fn();
    const sig = new WebSocketSignaling('P1', 'room', 'ws://fake', { onError });
    instances[0]._open();
    await sig.register();
    instances[0]._receive({ sys: 'error', code: 'auth_required' });
    expect(onError).toHaveBeenCalledWith('auth_required');
    instances[0]._receive(null);
    instances[0]._receive({ sys: 'error', roomId: 'elsewhere', code: 'invalid_envelope' });
    instances[0]._receive({ sys: 'error', roomId: 'room' });
    expect(onError).toHaveBeenCalledTimes(1);
    // Other errors do not stop signaling
    expect(instances[0].readyState).toBe(1);
  });

  it('never keeps two sockets open: the previous one is closed when reconnecting, and its late events are ignored', async () => {
    vi.useFakeTimers();
    const onDisconnect = vi.fn();
    const sig = new WebSocketSignaling('P1', 'room', 'ws://fake', { reconnect: true, reconnectOptions: { baseMs: 50, maxMs: 50 } });
    sig.setReconnectCallbacks(onDisconnect, () => {});
    instances[0]._open();
    await sig.register();

    // An error that is not followed by a close: the socket would stay open
    instances[0]._error();
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(instances.length).toBe(2);
    expect(instances[0].closeCalls).toBe(1);
    expect(instances[0].readyState).toBe(3);

    instances[1]._open();
    await vi.advanceTimersByTimeAsync(0);
    // Late events of the replaced socket neither notify nor start another reconnection
    instances[0]._error();
    await vi.advanceTimersByTimeAsync(500);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    expect(instances.length).toBe(2);
    sig.close();
  });
});
