import { describe, it, expect, afterEach } from 'vitest';
import { EventBus } from '../src/events/EventBus';
import { StateManager } from '../src/sync/StateManager';
import { applyAtPath, getAtPath } from '../src/sync/pathUtils';

const reliable = { reliable: true };
const setup = () => new StateManager(new EventBus(), 'timestamp');
const delta = (changes: unknown[]) => ({ t: 'state_delta', from: 'M', ts: 1, delta: { tick: 1, changes } }) as any;

describe('state paths received from other players', () => {
  const nativeCall = Object.prototype.hasOwnProperty.call;
  afterEach(() => {
    // Were a test to fail, the functions of the whole test process must not stay modified
    delete (Object.prototype.hasOwnProperty as any).call;
    delete (Object.prototype.toString as any).polluted;
  });

  it('never reach the functions shared by the whole page', () => {
    const state = setup();
    state.handleNetMessage(delta([
      { path: 'players.hasOwnProperty.call', value: 1 },
      { path: 'objects.toString.polluted', value: 'x' },
      { path: 'objects.valueOf', value: 'x' },
    ]), reliable);
    expect(Object.prototype.hasOwnProperty.call).toBe(nativeCall);
    expect((Object.prototype.toString as any).polluted).toBeUndefined();
    expect(state.getState()).toEqual({ players: {}, inventories: {}, objects: {}, tick: 1 });
  });

  it('do not read inherited properties either (a delta built from one could not be cloned)', () => {
    const state = setup();
    expect(getAtPath(state.getState() as any, 'players.toString')).toBeUndefined();
    expect(() => state.buildDeltaFromPaths(['objects.hasOwnProperty'])).not.toThrow();
  });

  it('that go through something else than an object are ignored, the other changes apply', () => {
    const state = setup();
    state.handleNetMessage(delta([
      { path: 'players', value: null },
      { path: 'tick.a', value: 1 },
      { path: 'tick.a.b', value: 1 },
      { path: 'objects.o', value: { id: 'o', kind: 'k', data: {} } },
    ]), reliable);
    expect(state.getState()).toEqual({ players: {}, inventories: {}, objects: { o: { id: 'o', kind: 'k', data: {} } }, tick: 1 });
    // The next message of any player is processed normally
    state.handleNetMessage({ t: 'move', from: 'B', ts: 2, seq: 1, position: { x: 1, y: 2 } } as any);
    expect(state.getState().players.B.position).toEqual({ x: 1, y: 2 });
  });

  it('the same holds for local changes, even when one of them throws', () => {
    const state = setup();
    expect(() => state.setPathsValues([{ path: 'players', value: null }, { path: 'tick.a', value: 1 }])).not.toThrow();
    // A function cannot be cloned: the error is the caller's, the state stays usable
    expect(() => state.setPathsValues([{ path: 'objects', value: null }, { path: 'x', value: () => {} }])).toThrow();
    expect(state.getState()).toMatchObject({ players: {}, inventories: {}, objects: {} });
  });

  it('ordinary paths keep working: missing parents, lists, removal', () => {
    const obj: any = { list: [{ n: 1 }], gone: null };
    applyAtPath(obj, 'a.b.c', 1);
    applyAtPath(obj, 'gone.x', 2);
    applyAtPath(obj, 'list.0.n', 5);
    applyAtPath(obj, 'a.b.missing', undefined);
    expect(obj).toEqual({ a: { b: { c: 1 } }, gone: { x: 2 }, list: [{ n: 5 }] });
    applyAtPath(obj, 'a.b', undefined);
    expect(obj.a).toEqual({});
    expect(getAtPath(obj, 'list.length')).toBe(1);
  });
});
