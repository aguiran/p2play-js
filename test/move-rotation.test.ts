import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { P2PGameLibrary } from '../src/game/GameLib';
import { PeerManager } from '../src/net/PeerManager';
import { MovementSystem, shortestAngleDelta } from '../src/game/MovementSystem';
import { ConflictResolver } from '../src/sync/ConflictResolver';
import { StateManager } from '../src/sync/StateManager';
import { EventBus } from '../src/events/EventBus';
import { readRotation } from '../src/net/netMessageGuards';
import type { GlobalGameState, MovementOptions, NetMessage, PlayerState } from '../src/types';
import { installFakeRTC, createMockSignaling, FakeDataChannel } from './helpers/fakes';

const flush = () => new Promise((r) => setImmediate(r));

async function gameWithPeer(movement?: MovementOptions) {
  const signaling = createMockSignaling('A');
  const game = new P2PGameLibrary({ signaling: signaling as never, movement });
  await game.start();
  signaling.__triggerRoster(['A', 'B']);
  await flush();
  const peerB = ((game as any).peers as PeerManager).getPeer('B')!;
  const unreliable = peerB.dcUnreliable as unknown as FakeDataChannel;
  const sent = () => unreliable.sent.map((s) => (typeof s === 'string' ? JSON.parse(s) : s)).filter((m) => m.t === 'move');
  /** A message arriving from B on the unreliable channel */
  const receive = (msg: Record<string, unknown>) => unreliable.onmessage?.({ data: JSON.stringify({ t: 'move', ts: 1, ...msg }) });
  return { game, sent, receive };
}

describe('move rotation: sending and receiving', () => {
  beforeEach(() => { installFakeRTC(); });

  it('broadcastMove sends the rotation and applies it locally', async () => {
    const { game, sent } = await gameWithPeer();
    game.broadcastMove('A', { x: 1, y: 2 }, { x: 0, y: 0 }, { x: 0, y: 1.5, z: 0 });
    expect(sent().at(-1).rotation).toEqual({ x: 0, y: 1.5, z: 0 });
    expect(game.getState().players.A.rotation).toEqual({ x: 0, y: 1.5, z: 0 });
    game.stop();
  });

  it('a move without rotation has no rotation field until the player has one, then carries the last one', async () => {
    const { game, sent } = await gameWithPeer();
    game.broadcastMove('A', { x: 1, y: 2 }, { x: 1, y: 0 });
    expect('rotation' in sent().at(-1)).toBe(false);
    expect(game.getState().players.A.rotation).toBeUndefined();
    game.broadcastMove('A', { x: 1, y: 2 }, undefined, { x: 0, y: 1, z: 0 });
    game.broadcastMove('A', { x: 3, y: 2 });
    expect(sent().at(-1).rotation).toEqual({ x: 0, y: 1, z: 0 });
    expect(game.getState().players.A.rotation).toEqual({ x: 0, y: 1, z: 0 });
    game.stop();
  });

  it('a queued move that replaces another (coalesce-moves) keeps the rotation', async () => {
    const { game } = await gameWithPeer();
    const peerB = ((game as any).peers as PeerManager).getPeer('B')!;
    (peerB.dcUnreliable as unknown as FakeDataChannel).bufferedAmount = 10_000_000;
    game.broadcastMove('A', { x: 1, y: 0 }, undefined, { x: 0, y: 1.5, z: 0 });
    game.broadcastMove('A', { x: 2, y: 0 });
    const queued = ((peerB as any).outboxUnreliable as string[]).map((s) => JSON.parse(s)).filter((m) => m.t === 'move');
    expect(queued).toHaveLength(1);
    expect(queued[0].position).toEqual({ x: 2, y: 0 });
    expect(queued[0].rotation).toEqual({ x: 0, y: 1.5, z: 0 });
    game.stop();
  });

  it('announcePresence carries the last rotation once the player has one', async () => {
    const { game, sent } = await gameWithPeer();
    game.announcePresence('A', { x: 0, y: 0 });
    expect('rotation' in sent().at(-1)).toBe(false);
    game.broadcastMove('A', { x: 1, y: 0 }, undefined, { x: 0, y: -2, z: 0 });
    game.announcePresence('A', { x: 1, y: 0 });
    expect(sent().at(-1).rotation).toEqual({ x: 0, y: -2, z: 0 });
    game.stop();
  });

  it('a null or malformed rotation given to broadcastMove counts as none', async () => {
    const { game, sent } = await gameWithPeer();
    expect(() => game.broadcastMove('A', { x: 1, y: 0 }, undefined, null)).not.toThrow();
    expect('rotation' in sent().at(-1)).toBe(false);
    game.broadcastMove('A', { x: 1, y: 0 }, undefined, { x: 0, y: 0.5, z: 0 });
    game.broadcastMove('A', { x: 1, y: 0 }, undefined, { x: 0, y: Number.NaN, z: 0 });
    expect(sent().at(-1).rotation).toEqual({ x: 0, y: 0.5, z: 0 });
    expect(game.getState().players.A.rotation).toEqual({ x: 0, y: 0.5, z: 0 });
    game.stop();
  });

  it('applies a received rotation to the sender, and passes it to playerMove', async () => {
    const { game, receive } = await gameWithPeer();
    const moves: unknown[][] = [];
    game.on('playerMove', (...args) => moves.push(args));
    receive({ seq: 1, position: { x: 4, y: 5 }, rotation: { x: 0.1, y: -2, z: 0 } });
    expect(game.getState().players.B.rotation).toEqual({ x: 0.1, y: -2, z: 0 });
    expect(moves.at(-1)).toEqual(['B', { x: 4, y: 5 }, { x: 0.1, y: -2, z: 0 }]);
    receive({ seq: 2, position: { x: 5, y: 5 } });
    expect(moves.at(-1)).toHaveLength(2); // no rotation argument when the move had none
    expect(game.getState().players.B.rotation).toEqual({ x: 0.1, y: -2, z: 0 });
    game.stop();
  });

  it('a rotation-only update at the same position goes through', async () => {
    const { game, sent, receive } = await gameWithPeer();
    game.broadcastMove('A', { x: 1, y: 1 }, { x: 0, y: 0 }, { x: 0, y: 0, z: 0 });
    game.broadcastMove('A', { x: 1, y: 1 }, { x: 0, y: 0 }, { x: 0, y: 0.7, z: 0 });
    expect(sent().map((m) => m.rotation.y)).toEqual([0, 0.7]);
    expect(game.getState().players.A.rotation).toEqual({ x: 0, y: 0.7, z: 0 });
    receive({ seq: 1, position: { x: 2, y: 2 }, rotation: { x: 0, y: 0, z: 0 } });
    receive({ seq: 2, position: { x: 2, y: 2 }, rotation: { x: 0, y: 3, z: 0 } });
    expect(game.getState().players.B).toMatchObject({ position: { x: 2, y: 2 }, rotation: { x: 0, y: 3, z: 0 } });
    game.stop();
  });

  it('ignores a malformed rotation but still applies the position', async () => {
    const { game, receive } = await gameWithPeer();
    receive({ seq: 1, position: { x: 1, y: 1 }, rotation: { x: 0, y: 1, z: 0 } });
    const bad = [{ x: 0, y: 'nope', z: 0 }, { x: 0, y: 2 }, { x: 0, y: null, z: 0 }, 'north', 42, null, [0, 1, 0]];
    let seq = 2;
    for (const rotation of bad) {
      receive({ seq, position: { x: seq, y: 0 }, rotation });
      expect(game.getState().players.B.position).toEqual({ x: seq, y: 0 });
      expect(game.getState().players.B.rotation).toEqual({ x: 0, y: 1, z: 0 });
      seq++;
    }
    game.stop();
  });

  it('only the sender\'s own player is turned (transport identity wins)', async () => {
    const { game, receive } = await gameWithPeer();
    game.broadcastMove('A', { x: 0, y: 0 }, undefined, { x: 0, y: 1, z: 0 });
    receive({ from: 'A', seq: 1, position: { x: 9, y: 9 }, rotation: { x: 0, y: -1, z: 0 } });
    expect(game.getState().players.A.rotation).toEqual({ x: 0, y: 1, z: 0 });
    expect(game.getState().players.B.rotation).toEqual({ x: 0, y: -1, z: 0 });
    game.stop();
  });
});

describe('move rotation: validation and resolver', () => {
  it('readRotation keeps only three finite numbers', () => {
    expect(readRotation({ x: 1, y: 2, z: 3 })).toEqual({ x: 1, y: 2, z: 3 });
    expect(readRotation({ x: 1, y: 2, z: 3, w: 4 })).toEqual({ x: 1, y: 2, z: 3 });
    for (const bad of [undefined, null, 1, 'x', {}, { x: 1, y: 2 }, { x: NaN, y: 0, z: 0 }, { x: 0, y: Infinity, z: 0 }, { x: 0, y: 0, z: '1' }]) {
      expect(readRotation(bad)).toBeUndefined();
    }
  });

  it('resolveMove turns msg.from only, and drops non-finite angles (NaN does not survive JSON)', () => {
    const r = new ConflictResolver('timestamp');
    const st: GlobalGameState = { players: { P2: { id: 'P2', position: { x: 0, y: 0 }, rotation: { x: 0, y: 2, z: 0 } } }, inventories: {}, objects: {}, tick: 0 };
    expect(r.resolveMove(st, { t: 'move', from: 'P1', ts: 1, position: { x: 1, y: 1 }, rotation: { x: 0, y: 1, z: 0 } } as NetMessage)).toBe(true);
    expect(st.players.P1.rotation).toEqual({ x: 0, y: 1, z: 0 });
    expect(st.players.P2.rotation).toEqual({ x: 0, y: 2, z: 0 });
    r.resolveMove(st, { t: 'move', from: 'P1', ts: 2, position: { x: 2, y: 1 }, rotation: { x: 0, y: NaN, z: 0 } } as NetMessage);
    expect(st.players.P1).toMatchObject({ position: { x: 2, y: 1 }, rotation: { x: 0, y: 1, z: 0 } });
  });

  it('StateManager emits playerMove with the validated rotation only', () => {
    const bus = new EventBus();
    const sm = new StateManager(bus, 'timestamp', () => 'me');
    const calls: unknown[][] = [];
    bus.on('playerMove', (...args: unknown[]) => calls.push(args));
    sm.handleNetMessage({ t: 'move', from: 'P1', ts: 1, seq: 1, position: { x: 0, y: 0 }, rotation: { x: 0, y: 1, z: 0, extra: 1 } } as NetMessage);
    sm.handleNetMessage({ t: 'move', from: 'P1', ts: 2, seq: 2, position: { x: 1, y: 0 }, rotation: { x: 0, y: 'a', z: 0 } } as unknown as NetMessage);
    expect(calls).toEqual([['P1', { x: 0, y: 0 }, { x: 0, y: 1, z: 0 }], ['P1', { x: 1, y: 0 }]]);
  });
});

describe('move rotation: remote display', () => {
  let clock = 0;
  beforeEach(() => { clock = 1000; vi.spyOn(performance, 'now').mockImplementation(() => clock); });
  afterEach(() => { vi.restoreAllMocks(); });

  function world(cfg: MovementOptions, localId = 'me') {
    const state = { players: {}, inventories: {}, objects: {}, tick: 0 } as GlobalGameState;
    const bus = new EventBus();
    const ms = new MovementSystem(bus, () => state, cfg, () => localId);
    /** What the library does when a move arrives: the resolver updates the state, then playerMove */
    const receive = (id: string, position: PlayerState['position'], rotation?: PlayerState['rotation']) => {
      const player = (state.players[id] ??= { id, position: { x: 0, y: 0 } });
      player.position = { ...player.position, ...position };
      if (rotation) {
        player.rotation = { ...rotation };
        bus.emit('playerMove', id, position, rotation);
      } else {
        bus.emit('playerMove', id, position);
      }
    };
    return { state, bus, ms, receive };
  }
  const smooth: MovementOptions = { remoteMotion: 'smooth', smoothingTimeMs: 100, extrapolationMs: 250, ignoreWorldBounds: true };

  it('shortestAngleDelta wraps across ±π', () => {
    expect(shortestAngleDelta(0, 1)).toBeCloseTo(1);
    expect(shortestAngleDelta(3, -3)).toBeCloseTo(2 * Math.PI - 6);
    expect(shortestAngleDelta(-3, 3)).toBeCloseTo(6 - 2 * Math.PI);
    expect(shortestAngleDelta(0, 4 * Math.PI + 0.5)).toBeCloseTo(0.5);
    expect(Math.abs(shortestAngleDelta(0, Math.PI))).toBeCloseTo(Math.PI);
  });

  it('default mode: the received rotation is shown at once', () => {
    const { state, ms, receive } = world({});
    receive('A', { x: 0, y: 0 }, { x: 0, y: 0, z: 0 });
    receive('A', { x: 0, y: 0 }, { x: 0, y: 2, z: 0 });
    ms.interpolate(clock + 16);
    expect(state.players.A.rotation).toEqual({ x: 0, y: 2, z: 0 });
  });

  it('smooth mode: a newcomer is shown turned as received, then glides towards each new angle', () => {
    const { state, ms, receive } = world(smooth);
    receive('A', { x: 0, y: 0 }, { x: 0, y: 1, z: 0 });
    expect(state.players.A.rotation).toEqual({ x: 0, y: 1, z: 0 });
    ms.interpolate(clock);
    receive('A', { x: 0, y: 0 }, { x: 0, y: 2, z: 0 });
    expect(state.players.A.rotation).toEqual({ x: 0, y: 1, z: 0 }); // still shown where it was
    clock += 100;
    ms.interpolate(clock);
    const expected = 2 - (2 - 1) * Math.exp(-1);
    expect(state.players.A.rotation!.y).toBeCloseTo(expected);
    clock += 2000;
    ms.interpolate(clock);
    expect(state.players.A.rotation).toEqual({ x: 0, y: 2, z: 0 });
    expect(state.players.A.position).toEqual({ x: 0, y: 0 });
  });

  it('smooth mode: turns the short way across ±π, and settles on the received value', () => {
    const { state, ms, receive } = world(smooth);
    receive('A', { x: 0, y: 0 }, { x: 0, y: 3, z: -3 });
    ms.interpolate(clock);
    receive('A', { x: 0, y: 0 }, { x: 0, y: -3, z: 3 });
    const shortWay = 2 * Math.PI - 6; // ≈ 0.283 rad
    clock += 50;
    ms.interpolate(clock);
    const rot = state.players.A.rotation!;
    const turned = shortWay * (1 - Math.exp(-0.5));
    // y went up from 3 through +π (equivalently -3 - remaining), never down through 0
    expect(shortestAngleDelta(3, rot.y)).toBeCloseTo(turned);
    expect(shortestAngleDelta(-3, rot.z)).toBeCloseTo(-turned);
    expect(Math.abs(rot.y)).toBeGreaterThan(3);
    clock += 3000;
    ms.interpolate(clock);
    expect(state.players.A.rotation).toEqual({ x: 0, y: -3, z: 3 });
  });

  it('smooth mode: a rotation-only update glides while the position stays put', () => {
    const { state, ms, receive } = world(smooth);
    receive('A', { x: 5, y: 5 }, { x: 0, y: 0, z: 0 });
    ms.interpolate(clock);
    receive('A', { x: 5, y: 5 }, { x: 0, y: 1, z: 0 });
    clock += 100;
    ms.interpolate(clock);
    expect(state.players.A.position).toEqual({ x: 5, y: 5 });
    expect(state.players.A.rotation!.y).toBeCloseTo(1 - Math.exp(-1));
  });

  it('smooth mode: a move without rotation does not stop the turn', () => {
    const { state, ms, receive } = world(smooth);
    receive('A', { x: 0, y: 0 }, { x: 0, y: 0, z: 0 });
    ms.interpolate(clock);
    receive('A', { x: 0, y: 0 }, { x: 0, y: 1, z: 0 });
    clock += 50;
    ms.interpolate(clock);
    receive('A', { x: 0.1, y: 0 });
    clock += 5000;
    ms.interpolate(clock);
    expect(state.players.A.rotation).toEqual({ x: 0, y: 1, z: 0 });
  });

  it('smooth mode: a teleport (beyond snapDistance) turns the player at once too', () => {
    const { state, ms, receive } = world({ ...smooth, snapDistance: 3 });
    receive('A', { x: 0, y: 0 }, { x: 0, y: 0, z: 0 });
    ms.interpolate(clock);
    receive('A', { x: 10, y: 0 }, { x: 0, y: 2, z: 0 });
    expect(state.players.A.position).toEqual({ x: 10, y: 0 });
    expect(state.players.A.rotation).toEqual({ x: 0, y: 2, z: 0 });
  });

  it('smooth mode: the local player is never turned by the smoothing', () => {
    const { state, ms, receive } = world(smooth, 'me');
    receive('me', { x: 0, y: 0 }, { x: 0, y: 0, z: 0 });
    receive('me', { x: 0, y: 0 }, { x: 0, y: 2, z: 0 });
    clock += 16;
    ms.interpolate(clock);
    expect(state.players.me.rotation).toEqual({ x: 0, y: 2, z: 0 });
  });

  it('smooth mode: a state sync carrying a new rotation is glided to, one that did not change is ignored', () => {
    const { state, bus, ms, receive } = world(smooth);
    receive('A', { x: 0, y: 0 }, { x: 0, y: 0, z: 0 });
    ms.interpolate(clock);
    state.players.A = { id: 'A', position: { x: 0, y: 0 }, rotation: { x: 0, y: 1, z: 0 } };
    bus.emit('stateSync', state);
    expect(state.players.A.rotation).toEqual({ x: 0, y: 0, z: 0 });
    clock += 100;
    ms.interpolate(clock);
    const midway = state.players.A.rotation!.y;
    expect(midway).toBeCloseTo(1 - Math.exp(-1));
    state.players.A = { id: 'A', position: { x: 0, y: 0 }, rotation: { x: 0, y: midway, z: 0 } };
    bus.emit('stateSync', state);
    clock += 5000;
    ms.interpolate(clock);
    expect(state.players.A.rotation).toEqual({ x: 0, y: 1, z: 0 });
  });

  it('smooth mode: players that never send a rotation get none', () => {
    const { state, ms, receive } = world(smooth);
    receive('A', { x: 0, y: 0 });
    ms.interpolate(clock);
    receive('A', { x: 1, y: 0 });
    clock += 100;
    ms.interpolate(clock);
    expect(state.players.A.rotation).toBeUndefined();
    expect('rotation' in state.players.A).toBe(false);
  });

  it('smooth mode: getState() exposes the displayed rotation of remote players', async () => {
    vi.restoreAllMocks();
    installFakeRTC();
    const { game, receive } = await gameWithPeer({ ...smooth, smoothingTimeMs: 100 });
    let now = 5000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    receive({ seq: 1, position: { x: 0, y: 0 }, rotation: { x: 0, y: 0, z: 0 } });
    game.tick(now);
    receive({ seq: 2, position: { x: 0, y: 0 }, rotation: { x: 0, y: 1, z: 0 } });
    now += 100;
    game.tick(now);
    expect(game.getState().players.B.rotation!.y).toBeCloseTo(1 - Math.exp(-1));
    game.stop();
  });
});
