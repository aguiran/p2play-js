import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { installFakeRTC, FakeRTCPeerConnection } from './helpers/fakes';
import { Room, flush } from './helpers/mesh';
import { StateManager } from '../src/sync/StateManager';
import { EventBus } from '../src/events/EventBus';
import { MovementSystem } from '../src/game/MovementSystem';

describe('cleanupOnPeerLeave when the leaving player is the host', () => {
  let room: Room;
  beforeEach(() => { installFakeRTC(); room = new Room(); });
  afterEach(() => { room.stop(); });

  async function threePlayers() {
    const a = await room.join('A', { cleanupOnPeerLeave: true });
    const b = await room.join('B', { cleanupOnPeerLeave: true });
    const c = await room.join('C', { cleanupOnPeerLeave: true });
    for (const p of [a, b, c]) {
      p.game.announcePresence(p.id, { x: 1, y: 1 });
      p.game.updateInventory(p.id, [{ id: 'coin', type: 'coin', quantity: 1 }]);
    }
    await flush();
    expect(Object.keys(c.game.getState().players).sort()).toEqual(['A', 'B', 'C']);
    return { a, b, c };
  }

  it('the newly elected host removes the entries of the host that left (roster)', async () => {
    const { a, b, c } = await threePlayers();
    b.sent.length = 0;
    await room.leave(a);

    expect(b.game.getHostId()).toBe('B');
    for (const p of [b, c]) {
      const state = p.game.getState();
      expect(Object.keys(state.players).sort()).toEqual(['B', 'C']);
      expect(Object.keys(state.inventories).sort()).toEqual(['B', 'C']);
    }
    // One delta from the new host; C, which was not elected, sent none
    const deltas = b.sent.filter((s) => s.msg.t === 'state_delta');
    expect(deltas.length).toBe(1);
    expect(deltas[0].msg.delta.changes.map((ch: any) => ch.path)).toEqual(['players.A', 'inventories.A']);
    expect(c.sent.filter((s) => s.msg.t === 'state_delta' && s.msg.delta.changes.some((ch: any) => ch.path === 'players.A'))).toEqual([]);
    // The state the new host broadcasts on election no longer lists the departed host
    const full = b.sent.filter((s) => s.msg.t === 'state_full');
    expect(full.length).toBeGreaterThan(0);
    expect(full.every((s) => s.msg.state.players.A === undefined)).toBe(true);
  });

  it('same when the host is lost through its connection', async () => {
    const { b, c } = await threePlayers();
    for (const p of [b, c]) {
      const rtc = p.pm.getPeer('A')!.rtc as unknown as FakeRTCPeerConnection;
      rtc.connectionState = 'failed';
      rtc.onconnectionstatechange?.();
    }
    await flush();
    expect(b.game.getHostId()).toBe('B');
    for (const p of [b, c]) expect(Object.keys(p.game.getState().players).sort()).toEqual(['B', 'C']);
  });

  it('a player that is not elected leaves the cleanup to the host and forgets it', async () => {
    const { a, c } = await threePlayers();
    // C loses its connection to host A only: B (smaller id) is the host from C's point of view
    const rtc = c.pm.getPeer('A')!.rtc as unknown as FakeRTCPeerConnection;
    rtc.connectionState = 'failed';
    rtc.onconnectionstatechange?.();
    await flush();
    expect(c.game.getHostId()).toBe('B');
    expect(c.game.getState().players.A).toBeDefined();
    expect((c.game as any).pendingCleanup.size).toBe(0);
    expect(a.game.getState().players.C).toBeDefined();
  });

  it('several players leaving with the host are all removed by the new host', async () => {
    const { a, b, c } = await threePlayers();
    const d = await room.join('D', { cleanupOnPeerLeave: true });
    d.game.announcePresence('D', { x: 2, y: 2 });
    // B and the host A disappear from the same roster: C is elected
    room.players.splice(room.players.indexOf(a), 1);
    room.players.splice(room.players.indexOf(b), 1);
    a.game.stop();
    b.game.stop();
    await room.roster();
    expect(c.game.getHostId()).toBe('C');
    for (const p of [c, d]) expect(Object.keys(p.game.getState().players).sort()).toEqual(['C', 'D']);
  });

  it('without the option, nothing is removed', async () => {
    const a = await room.join('A');
    const b = await room.join('B');
    a.game.announcePresence('A', { x: 1, y: 1 });
    await room.leave(a);
    expect(b.game.getState().players.A).toBeDefined();
  });
});

describe('a delta without a value removes the key', () => {
  it('on the peers that receive it (JSON drops undefined), so loops over players keep working', () => {
    const bus = new EventBus();
    const sm = new StateManager(bus, 'timestamp', () => 'me');
    sm.getState().players.B = { id: 'B', position: { x: 1, y: 1 }, velocity: { x: 1, y: 0 } };
    sm.getState().inventories.B = [];
    const wire = JSON.parse(JSON.stringify({ t: 'state_delta', from: 'H', ts: 1, delta: { tick: 1, changes: [{ path: 'players.B', value: undefined }, { path: 'inventories.B', value: undefined }, { path: 'objects.none.deep', value: undefined }] } }));
    sm.handleNetMessage(wire);
    expect('B' in sm.getState().players).toBe(false);
    expect('B' in sm.getState().inventories).toBe(false);
    expect(sm.getState().objects).toEqual({}); // nothing created on the way to a missing key
    const ms = new MovementSystem(bus, () => sm.getState(), {}, () => 'me');
    expect(() => { ms.interpolate(10); ms.resolveCollisions(); }).not.toThrow();
  });

  it('on the sender too: setPathsValues with undefined deletes, null is kept as a value', () => {
    const sm = new StateManager(new EventBus(), 'timestamp', () => 'me');
    sm.setPathsValues([{ path: 'objects.a', value: { id: 'a', kind: 'k', data: {} } }, { path: 'objects.b', value: null }]);
    sm.setPathsValues([{ path: 'objects.a', value: undefined }, { path: 'objects.a.__proto__.x', value: undefined }]);
    expect(Object.keys(sm.getState().objects)).toEqual(['b']);
    expect(sm.getState().objects.b).toBeNull();
    // Paths through a non-object are left alone
    sm.setPathsValues([{ path: 'tick.x.y', value: undefined }, { path: 'objects.b.c', value: undefined }]);
    expect(sm.getState().tick).toBe(0);
  });
});
