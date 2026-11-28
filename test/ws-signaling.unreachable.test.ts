import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { WebSocketSignaling, SIGNALING_UNREACHABLE } from '../src/net/WebSocketSignaling';
import { P2PGameLibrary } from '../src/game/GameLib';
import { installFakeRTC } from './helpers/fakes';

class FakeWebSocket {
  readyState = 0;
  private listeners: Record<string, Function[]> = {};
  sent: string[] = [];
  constructor(public url: string) {}
  addEventListener(event: string, cb: Function) { (this.listeners[event] ??= []).push(cb); }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 3; this.listeners['close']?.forEach((cb) => cb()); }
  _open() { this.readyState = 1; this.listeners['open']?.forEach((cb) => cb()); }
  /** Connection failure as browsers report it: "error" then "close" */
  _fail() {
    this.readyState = 3;
    this.listeners['error']?.forEach((cb) => cb());
    this.listeners['close']?.forEach((cb) => cb());
  }
}

const registers = (ws: FakeWebSocket) => ws.sent.filter((s) => JSON.parse(s).kind === 'register').length;

describe('WebSocketSignaling when the server cannot be reached', () => {
  let instances: FakeWebSocket[];

  beforeEach(() => {
    instances = [];
    (globalThis as any).WebSocket = class extends FakeWebSocket {
      constructor(url: string) { super(url); instances.push(this); }
    };
  });
  afterEach(() => { delete (globalThis as any).WebSocket; vi.useRealTimers(); });

  it('register() rejects and onError is called once when the socket never opens', async () => {
    const onError = vi.fn();
    const sig = new WebSocketSignaling('P1', 'room', 'ws://localhost:1', { onError });
    const pending = sig.register();

    instances[0]._fail();

    await expect(pending).rejects.toThrow('Signaling server unreachable: ws://localhost:1');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(SIGNALING_UNREACHABLE);
    expect(SIGNALING_UNREACHABLE).toBe('signaling_unreachable');
    // Later calls fail the same way instead of hanging
    await expect(sig.register()).rejects.toThrow('unreachable');
    await expect(sig.announce({ type: 'offer', sdp: '' }, 'P2')).rejects.toThrow('unreachable');
    await expect(sig.sendIceCandidate({ candidate: 'c' }, 'P2')).rejects.toThrow('unreachable');
    expect(instances.length).toBe(1);
    expect(instances[0].sent).toEqual([]);
  });

  it('works without an onError callback', async () => {
    const sig = new WebSocketSignaling('P1', 'room', 'ws://localhost:1');
    instances[0]._fail();
    await expect(sig.register()).rejects.toThrow('unreachable');
  });

  it('P2PGameLibrary.start() rejects instead of waiting forever', async () => {
    installFakeRTC();
    const sig = new WebSocketSignaling('P1', 'room', 'ws://localhost:1');
    const fakeCanvas = { width: 220, height: 120, style: {}, parentNode: null, remove() {}, getContext: () => ({ clearRect: () => {}, fillText: () => {} }) } as unknown as HTMLCanvasElement;
    const game = new P2PGameLibrary({ signaling: sig, pingOverlay: { canvas: fakeCanvas } });
    const started = game.start();

    instances[0]._fail();

    await expect(started).rejects.toThrow('Signaling server unreachable');
    game.stop();
  });

  it('a socket that opened and then closes is not reported as unreachable', async () => {
    const onError = vi.fn();
    const sig = new WebSocketSignaling('P1', 'room', 'ws://fake', { onError });
    instances[0]._open();
    await sig.register();

    instances[0]._fail();

    expect(onError).not.toHaveBeenCalled();
    await expect(sig.register()).resolves.toBeUndefined();
  });

  it('closing on purpose before the socket opens is not an error', async () => {
    const onError = vi.fn();
    const sig = new WebSocketSignaling('P1', 'room', 'ws://fake', { onError });
    sig.close();
    expect(onError).not.toHaveBeenCalled();
  });

  it('with reconnect, reports once, keeps trying, and the pending register() goes through when the server comes up', async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const onDisconnect = vi.fn();
    const onReconnect = vi.fn();
    const sig = new WebSocketSignaling('P1', 'room', 'ws://fake', { reconnect: true, onError, reconnectOptions: { baseMs: 100, maxMs: 100 } });
    sig.setReconnectCallbacks(onDisconnect, onReconnect);
    let registered = false;
    const pending = sig.register().then(() => { registered = true; });

    instances[0]._fail();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(SIGNALING_UNREACHABLE);
    expect(onDisconnect).toHaveBeenCalledTimes(1);

    // Second attempt fails too: no second report, still pending
    await vi.advanceTimersByTimeAsync(200);
    expect(instances.length).toBe(2);
    instances[1]._fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(registered).toBe(false);

    // Third attempt succeeds
    await vi.advanceTimersByTimeAsync(200);
    expect(instances.length).toBe(3);
    instances[2]._open();
    await pending;

    expect(registered).toBe(true);
    expect(registers(instances[2])).toBe(1);
    expect(onReconnect).toHaveBeenCalledTimes(1);

    // A later drop goes through the usual reconnect path (automatic re-register)
    instances[2]._fail();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onDisconnect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(instances.length).toBe(4);
    instances[3]._open();
    await vi.advanceTimersByTimeAsync(0);
    expect(registers(instances[3])).toBe(1);
    expect(onReconnect).toHaveBeenCalledTimes(2);
    sig.close();
  });

  it('with reconnect, a first connection that opens after close() does not call back', async () => {
    vi.useFakeTimers();
    const onReconnect = vi.fn();
    const sig = new WebSocketSignaling('P1', 'room', 'ws://fake', { reconnect: true, reconnectOptions: { baseMs: 100, maxMs: 100 } });
    sig.setReconnectCallbacks(undefined, onReconnect);
    instances[0]._fail();
    await vi.advanceTimersByTimeAsync(200);
    expect(instances.length).toBe(2);
    sig.close();
    instances[1]._open();
    expect(onReconnect).not.toHaveBeenCalled();
  });

  it('with reconnect, closing right after a reconnection opens skips the reconnect callback', async () => {
    vi.useFakeTimers();
    const onReconnect = vi.fn();
    const sig = new WebSocketSignaling('P1', 'room', 'ws://fake', { reconnect: true, reconnectOptions: { baseMs: 100, maxMs: 100 } });
    sig.setReconnectCallbacks(undefined, onReconnect);
    instances[0]._open();
    instances[0]._fail();
    await vi.advanceTimersByTimeAsync(200);
    expect(instances.length).toBe(2);

    instances[1]._open();
    sig.close();
    await vi.advanceTimersByTimeAsync(0);

    expect(onReconnect).not.toHaveBeenCalled();
  });
});
