import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventBus } from '../src/events/EventBus';
import { PeerManager } from '../src/net/PeerManager';
import { StateManager } from '../src/sync/StateManager';
import { isSafePlayerId, isValidNetMessage } from '../src/net/netMessageGuards';
import { installFakeRTC, createMockSignaling } from './helpers/fakes';

const flush = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const POLLUTABLE = ['position', 'velocity', 'rotation'] as const;

describe('player ids that name inherited properties', () => {
  afterEach(() => {
    // Whatever a regression would leave on Object.prototype must not leak into other tests
    for (const key of POLLUTABLE) delete (Object.prototype as Record<string, unknown>)[key];
  });

  it('isSafePlayerId refuses them and accepts ordinary ids', () => {
    for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) expect(isSafePlayerId(id)).toBe(false);
    for (const id of ['A', 'player-1', '42', 'proto', '']) expect(isSafePlayerId(id)).toBe(true);
    expect(isSafePlayerId(42)).toBe(false);
  });

  it('messages from or to such an id are not valid', () => {
    expect(isValidNetMessage({ t: 'move', from: '__proto__', ts: 1, position: { x: 1, y: 2 } })).toBe(false);
    expect(isValidNetMessage({ t: 'transfer', from: 'A', to: '__proto__', ts: 1, item: { id: 'i', type: 't', quantity: 1 } })).toBe(false);
    expect(isValidNetMessage({ t: 'move', from: 'A', ts: 1, position: { x: 1, y: 2 } })).toBe(true);
  });

  it('a move from "__proto__" does not write on Object.prototype', () => {
    const bus = new EventBus();
    const state = new StateManager(bus, 'timestamp', () => 'A');
    state.handleNetMessage({ t: 'move', from: '__proto__', ts: 1, position: { x: 7, y: 8, hacked: true }, velocity: { x: 1, y: 1 } } as any);
    for (const key of POLLUTABLE) expect(({} as Record<string, unknown>)[key]).toBeUndefined();
    expect(Object.keys(state.getState().players)).toEqual([]);
  });

  it('a full state does not import entries under such keys', () => {
    const bus = new EventBus();
    const state = new StateManager(bus, 'timestamp', () => 'A');
    const incoming = JSON.parse('{"players":{"__proto__":{"id":"x","position":{"x":1,"y":1}},"B":{"id":"B","position":{"x":2,"y":2}}},"inventories":{"__proto__":[{"id":"i","type":"t","quantity":1}]},"objects":{},"tick":1}');
    state.handleNetMessage({ t: 'state_full', from: 'B', ts: 1, state: incoming } as any, { reliable: true });
    const st = state.getState();
    expect(Object.keys(st.players)).toEqual(['B']);
    expect(Object.getPrototypeOf(st.players)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(st.inventories)).toBe(Object.prototype);
  });

  describe('PeerManager', () => {
    beforeEach(() => { installFakeRTC(); });

    it('does not connect to such ids listed in the roster', async () => {
      const signaling = createMockSignaling('A');
      const pm = new PeerManager(new EventBus(), signaling as any);
      await pm.createOrJoin();
      signaling.__triggerRoster(['A', '__proto__', 'constructor']);
      await flush();
      expect((pm as any).pendingInitiators.size).toBe(0);
      expect(pm.getPeerIds()).toEqual([]);
      pm.dispose();
    });

    it('ignores offers from such ids', async () => {
      const signaling = createMockSignaling('zz');
      const pm = new PeerManager(new EventBus(), signaling as any);
      await pm.createOrJoin();
      await signaling.__triggerDesc({ type: 'offer', sdp: '' }, '__proto__');
      await flush();
      expect((pm as any).pendingResponders.size).toBe(0);
      expect(pm.getPeerIds()).toEqual([]);
      pm.dispose();
    });
  });
});
