import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { P2PGameLibrary } from '../src/game/GameLib';
import { WebSocketSignaling, SIGNALING_DUPLICATE_ID, SIGNALING_UNREACHABLE } from '../src/net/WebSocketSignaling';
import { installFakeRTC, createMockSignaling } from './helpers/fakes';
import { fakeCanvas, flush } from './helpers/mesh';
import type { ConnectionState, SignalingStatus } from '../src/types';

class FakeWebSocket {
  readyState = 0;
  private listeners: Record<string, Function[]> = {};
  sent: string[] = [];
  constructor(public url: string) {}
  addEventListener(event: string, cb: Function) { (this.listeners[event] ??= []).push(cb); }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 3; this.listeners['close']?.forEach((cb) => cb()); }
  _open() { this.readyState = 1; this.listeners['open']?.forEach((cb) => cb()); }
  _fail() { this.listeners['error']?.forEach((cb) => cb()); this.close(); }
  _receive(message: unknown) { this.listeners['message']?.forEach((cb) => cb({ data: JSON.stringify(message) })); }
}

const statuses = (states: ConnectionState[]) => states.map((s) => s.status);

describe('connectionState: one event for the status line of a game', () => {
  beforeEach(() => { installFakeRTC(); });

  function game(signaling: unknown) {
    const lib = new P2PGameLibrary({ signaling: signaling as never, pingOverlay: { canvas: fakeCanvas } });
    const states: ConnectionState[] = [];
    lib.on('connectionState', (s) => states.push(s));
    return { lib, states };
  }

  describe('with any signaling adapter', () => {
    it('goes from idle to connecting, alone, connected, and closed', async () => {
      const signaling = createMockSignaling('A');
      const { lib, states } = game(signaling);
      expect(lib.getConnectionState()).toEqual({ status: 'idle', signaling: 'idle', peers: [], relayed: [], pending: [] });

      await lib.start();
      // In the room, but the server has not said yet who is there
      expect(states.at(-1)).toEqual({ status: 'connecting', signaling: 'open', peers: [], relayed: [], pending: [] });

      signaling.__triggerRoster(['A']);
      expect(states.at(-1)).toMatchObject({ status: 'alone', pending: [] });

      signaling.__triggerRoster(['A', 'B']);
      await flush();
      expect(states.at(-1)).toEqual({ status: 'connected', signaling: 'open', peers: ['B'], relayed: [], pending: [] });

      signaling.__triggerRoster(['A']);
      expect(states.at(-1)).toMatchObject({ status: 'alone', peers: [] });

      lib.stop();
      expect(states.at(-1)).toMatchObject({ status: 'closed', signaling: 'closed' });
      expect(lib.getConnectionState().status).toBe('closed');
      // "connecting" three times: reaching the server, waiting for the roster, then connecting to B
      expect(statuses(states)).toEqual(['connecting', 'connecting', 'alone', 'connecting', 'connected', 'alone', 'closed']);
    });

    it('lists the players of the room that are not connected yet', async () => {
      installFakeRTC({ connectOnSetLocalDescription: false });
      const signaling = createMockSignaling('A');
      const { lib, states } = game(signaling);
      await lib.start();
      signaling.__triggerRoster(['A', 'B', 'C']);
      await flush();
      expect(states.at(-1)).toMatchObject({ status: 'connecting', peers: [], pending: ['B', 'C'] });
      lib.stop();
    });

    it('emits only when something changed', async () => {
      const signaling = createMockSignaling('A');
      const { lib, states } = game(signaling);
      await lib.start();
      signaling.__triggerRoster(['A']);
      const count = states.length;
      signaling.__triggerRoster(['A']);
      signaling.__triggerRoster(['A']);
      expect(states.length).toBe(count);
      lib.stop();
    });

    it('reports a start that fails', async () => {
      const signaling = { ...createMockSignaling('A'), register: async () => { throw new Error('down'); } };
      const { lib, states } = game(signaling);
      await expect(lib.start()).rejects.toThrow('down');
      expect(states.at(-1)).toMatchObject({ status: 'disconnected', signaling: 'closed' });
      lib.stop();
    });

    it('follows an adapter that only has reconnect callbacks', async () => {
      let lost = () => {};
      let back = () => {};
      const signaling = { ...createMockSignaling('A'), setReconnectCallbacks: (onDisconnect: () => void, onReconnect: () => void) => { lost = onDisconnect; back = onReconnect; } };
      const { lib, states } = game(signaling);
      await lib.start();
      signaling.__triggerRoster(['A', 'B']);
      await flush();
      expect(states.at(-1)).toMatchObject({ status: 'connected', peers: ['B'] });

      lost();
      expect(states.at(-1)).toEqual({ status: 'reconnecting', signaling: 'reconnecting', peers: [], relayed: [], pending: [] });
      back();
      expect(states.at(-1)).toMatchObject({ status: 'connecting', signaling: 'open' });
      signaling.__triggerRoster(['A', 'B']);
      await flush();
      expect(states.at(-1)).toMatchObject({ status: 'connected', peers: ['B'] });
      lib.stop();
    });
  });

  describe('with WebSocketSignaling', () => {
    let sockets: FakeWebSocket[];
    beforeEach(() => {
      sockets = [];
      (globalThis as any).WebSocket = class extends FakeWebSocket {
        constructor(url: string) { super(url); sockets.push(this); }
      };
    });
    afterEach(() => { delete (globalThis as any).WebSocket; });

    const roster = (ids: string[]) => sockets.at(-1)!._receive({ sys: 'roster', roomId: 'room', roster: ids });

    async function started(options?: ConstructorParameters<typeof WebSocketSignaling>[3]) {
      const signaling = new WebSocketSignaling('A', 'room', 'ws://fake', options);
      const { lib, states } = game(signaling);
      sockets[0]._open();
      await lib.start();
      return { lib, states, signaling };
    }

    it('signaling lost without reconnection: the players stay connected, and the application is told', async () => {
      const { lib, states } = await started();
      roster(['A', 'B']);
      await flush();
      expect(states.at(-1)).toMatchObject({ status: 'connected', signaling: 'open', peers: ['B'] });

      sockets[0].close();
      // Nobody can join any more, but B is still there
      expect(states.at(-1)).toEqual({ status: 'connected', signaling: 'closed', peers: ['B'], relayed: [], pending: [] });
      expect(lib.getPeerIds()).toEqual(['B']);
      lib.stop();
    });

    it('signaling lost without reconnection while alone: disconnected', async () => {
      const { lib, states } = await started();
      roster(['A']);
      expect(states.at(-1)).toMatchObject({ status: 'alone' });
      sockets[0]._fail(); // "error" then "close": reported once
      expect(states.at(-1)).toEqual({ status: 'disconnected', signaling: 'closed', peers: [], relayed: [], pending: [] });
      expect(statuses(states).filter((s) => s === 'disconnected').length).toBe(1);
      lib.stop();
    });

    it('signaling lost with reconnection: reconnecting, then back in the room', async () => {
      const { lib, states } = await started({ reconnect: true, reconnectOptions: { baseMs: 5, maxMs: 5 } });
      roster(['A', 'B']);
      await flush();
      expect(states.at(-1)).toMatchObject({ status: 'connected', peers: ['B'] });

      sockets[0].close();
      expect(states.at(-1)).toEqual({ status: 'reconnecting', signaling: 'reconnecting', peers: [], relayed: [], pending: [] });

      await new Promise((r) => setTimeout(r, 30));
      expect(sockets.length).toBe(2);
      sockets[1]._open();
      await flush();
      expect(states.at(-1)).toMatchObject({ status: 'connecting', signaling: 'open' });
      roster(['A', 'B']);
      await flush();
      expect(states.at(-1)).toMatchObject({ status: 'connected', signaling: 'open', peers: ['B'] });
      lib.stop();
    });

    it('server never reached, without reconnection: start() rejects and the state says why', async () => {
      const signaling = new WebSocketSignaling('A', 'room', 'ws://fake');
      const { lib, states } = game(signaling);
      const start = lib.start();
      sockets[0]._fail();
      await expect(start).rejects.toThrow('unreachable');
      expect(states.at(-1)).toEqual({ status: 'disconnected', signaling: 'closed', peers: [], relayed: [], pending: [], reason: SIGNALING_UNREACHABLE });
      lib.stop();
    });

    it('server never reached, with reconnection: still connecting, with the reason, until it answers', async () => {
      const signaling = new WebSocketSignaling('A', 'room', 'ws://fake', { reconnect: true, reconnectOptions: { baseMs: 5, maxMs: 5 } });
      const { lib, states } = game(signaling);
      const start = lib.start();
      sockets[0]._fail();
      expect(states.at(-1)).toMatchObject({ status: 'connecting', signaling: 'connecting', reason: SIGNALING_UNREACHABLE });
      await new Promise((r) => setTimeout(r, 30));
      sockets.at(-1)!._open();
      await start;
      expect(states.at(-1)).toEqual({ status: 'connecting', signaling: 'open', peers: [], relayed: [], pending: [] });
      roster(['A']);
      expect(states.at(-1)).toMatchObject({ status: 'alone' });
      lib.stop();
    });

    it('player id already in use: disconnected, with the reason', async () => {
      const { lib, states } = await started({ reconnect: true });
      sockets[0]._receive({ sys: 'error', code: SIGNALING_DUPLICATE_ID, roomId: 'room' });
      expect(states.at(-1)).toEqual({ status: 'disconnected', signaling: 'closed', peers: [], relayed: [], pending: [], reason: SIGNALING_DUPLICATE_ID });
      lib.stop();
    });

    it('registration refused by the server: the reason is passed on', async () => {
      const { lib, states } = await started();
      sockets[0]._receive({ sys: 'error', code: 'auth_required' });
      expect(states.at(-1)).toMatchObject({ status: 'connecting', signaling: 'open', reason: 'auth_required' });
      lib.stop();
    });

    it('registration refused, then the server closes: disconnected, and the reason stays', async () => {
      const { lib, states } = await started();
      sockets[0]._receive({ sys: 'error', code: 'auth_required' });
      sockets[0].close();
      expect(states.at(-1)).toEqual({ status: 'disconnected', signaling: 'closed', peers: [], relayed: [], pending: [], reason: 'auth_required' });
      lib.stop();
    });

    it('registration refused with reconnection: the reason stays until the link is established again', async () => {
      const { lib, states } = await started({ reconnect: true, reconnectOptions: { baseMs: 5, maxMs: 5 } });
      sockets[0]._receive({ sys: 'error', code: 'auth_required' });
      sockets[0].close();
      expect(states.at(-1)).toMatchObject({ status: 'reconnecting', signaling: 'reconnecting', reason: 'auth_required' });
      await new Promise((r) => setTimeout(r, 30));
      sockets.at(-1)!._open();
      await flush();
      expect(states.at(-1)).toEqual({ status: 'connecting', signaling: 'open', peers: [], relayed: [], pending: [] });
      lib.stop();
    });

    it('onStateChange gives the current state at once, then every change', async () => {
      const signaling = new WebSocketSignaling('A', 'room', 'ws://fake', { reconnect: true, reconnectOptions: { baseMs: 5, maxMs: 5 } });
      const seen: Array<[SignalingStatus, string | undefined]> = [];
      signaling.onStateChange((state, reason) => seen.push([state, reason]));
      sockets[0]._open();
      sockets[0]._fail();
      await new Promise((r) => setTimeout(r, 30));
      sockets.at(-1)!._open();
      signaling.close();
      expect(seen).toEqual([['connecting', undefined], ['open', undefined], ['reconnecting', undefined], ['open', undefined], ['closed', undefined]]);
    });
  });
});
