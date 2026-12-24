import { describe, it, expect, vi } from 'vitest';
import { EventBus } from '../src/events/EventBus';
import { StateManager } from '../src/sync/StateManager';
import { isValidNetMessage } from '../src/net/netMessageGuards';

function setup() {
  const bus = new EventBus();
  const state = new StateManager(bus, 'timestamp', () => 'A');
  const onSync = vi.fn();
  const onDelta = vi.fn();
  bus.on('stateSync', onSync);
  bus.on('stateDelta', onDelta);
  return { bus, state, onSync, onDelta };
}
const reliable = { reliable: true };

describe('malformed state messages from a peer', () => {
  it('a full state without its collections is rejected as a whole', () => {
    const { state, onSync } = setup();
    for (const bad of [{}, { players: {}, inventories: {} }, { players: [], inventories: {}, objects: {} }, { players: {}, inventories: {}, objects: null }]) {
      expect(isValidNetMessage({ t: 'state_full', from: 'B', ts: 1, state: bad })).toBe(false);
      state.handleNetMessage({ t: 'state_full', from: 'B', ts: 1, state: bad } as any, reliable);
    }
    expect(onSync).not.toHaveBeenCalled();
    expect(state.getState()).toEqual({ players: {}, inventories: {}, objects: {}, tick: 0 });
  });

  it('a full state without a numeric tick leaves the tick usable', () => {
    const { state, onSync } = setup();
    state.handleNetMessage({ t: 'state_full', from: 'B', ts: 1, state: { players: { B: { id: 'B', position: { x: 1, y: 1 } } }, inventories: {}, objects: {} } } as any, reliable);
    expect(onSync).toHaveBeenCalledTimes(1);
    expect(state.getState().tick).toBe(0);
    expect(state.buildDeltaFromPaths(['players.B']).tick).toBe(1);
  });

  it('bad entries of a full state are skipped, the rest is applied', () => {
    const { state } = setup();
    state.handleNetMessage({
      t: 'state_full', from: 'B', ts: 1,
      state: {
        players: { B: { id: 'B', position: { x: 1, y: 1 } }, C: null, D: 5 },
        inventories: { B: [{ id: 'i', type: 't', quantity: 1 }], C: 'nope' },
        objects: { o: { id: 'o', kind: 'k', data: {} } },
        tick: 3,
      },
    } as any, reliable);
    const st = state.getState();
    expect(Object.keys(st.players)).toEqual(['B']);
    expect(Object.keys(st.inventories)).toEqual(['B']);
    expect(st.objects.o.kind).toBe('k');
    expect(st.tick).toBe(3);
  });

  it('a delta whose changes are not a list of { path } is rejected', () => {
    const { state, onDelta } = setup();
    for (const delta of [{ tick: 1 }, { tick: 1, changes: 'x' }, { tick: 1, changes: [null] }, { tick: 1, changes: [{ path: 5, value: 1 }] }]) {
      expect(isValidNetMessage({ t: 'state_delta', from: 'B', ts: 1, delta })).toBe(false);
      state.handleNetMessage({ t: 'state_delta', from: 'B', ts: 1, delta } as any, reliable);
    }
    expect(onDelta).not.toHaveBeenCalled();
    expect(state.getState().tick).toBe(0);
  });

  it('a delta without a numeric tick does not break the tick', () => {
    const { state } = setup();
    state.handleNetMessage({ t: 'state_delta', from: 'B', ts: 1, delta: { changes: [{ path: 'objects.o', value: { id: 'o', kind: 'k', data: {} } }] } } as any, reliable);
    expect(state.getState().objects.o.kind).toBe('k');
    expect(state.getState().tick).toBe(0);
  });

  it('a delta that removes or replaces a root collection does not break the state', () => {
    const { state } = setup();
    state.handleNetMessage({ t: 'state_delta', from: 'B', ts: 1, delta: { tick: 1, changes: [{ path: 'players' }, { path: 'inventories', value: 3 }, { path: 'objects', value: null }, { path: 'tick', value: 'x' }] } } as any, reliable);
    expect(state.getState()).toEqual({ players: {}, inventories: {}, objects: {}, tick: 0 });
    // The state is still usable afterwards
    state.handleNetMessage({ t: 'move', from: 'B', ts: 2, seq: 1, position: { x: 4, y: 5 } } as any);
    expect(state.getState().players.B.position).toEqual({ x: 4, y: 5 });
  });

  it('the same holds for local changes (setPathsValues)', () => {
    const { state } = setup();
    state.setPathsValues([{ path: 'objects', value: 5 }, { path: 'players', value: undefined }]);
    expect(state.getState().objects).toEqual({});
    expect(state.getState().players).toEqual({});
  });
});
