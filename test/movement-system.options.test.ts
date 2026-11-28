import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MovementSystem, slideAgainstCircles } from '../src/game/MovementSystem';
import { EventBus } from '../src/events/EventBus';
import type { GlobalGameState, MovementOptions, PlayerState } from '../src/types';

let clock = 0;
beforeEach(() => { clock = 1000; vi.spyOn(performance, 'now').mockImplementation(() => clock); });
afterEach(() => { vi.restoreAllMocks(); });

function world(players: Record<string, Partial<PlayerState>>, cfg: MovementOptions, localId?: string) {
  const state = { players: {}, inventories: {}, objects: {}, tick: 0 } as GlobalGameState;
  for (const [id, p] of Object.entries(players)) state.players[id] = { id, position: { x: 0, y: 0 }, ...p } as PlayerState;
  const bus = new EventBus();
  const ms = new MovementSystem(bus, () => state, cfg, () => localId);
  /** What the library does when a move message arrives: update the state, then emit */
  const receive = (id: string, position: PlayerState['position'], velocity?: PlayerState['velocity']) => {
    const player = (state.players[id] ??= { id, position: { x: 0, y: 0 } });
    player.position = { ...player.position, ...position };
    if (velocity) player.velocity = velocity;
    bus.emit('playerMove', id, position);
  };
  return { state, bus, ms, receive };
}

describe('MovementSystem world box', () => {
  it('clamps to a box centred on zero, leaving unbounded axes free', () => {
    const { state, ms, receive } = world({}, { smoothing: 1, extrapolationMs: 10_000, maxSpeed: 1000, worldBox: { minX: -5, maxX: 5, minZ: -3, maxZ: 3 } });
    receive('A', { x: 0, y: 0, z: 0 }, { x: -100, y: 50, z: 100 });
    ms.interpolate(clock + 1000);
    expect(state.players.A.position).toEqual({ x: -5, y: 50, z: 3 });
  });

  it('takes precedence over worldBounds and ignoreWorldBounds', () => {
    const { state, ms, receive } = world({}, { smoothing: 1, extrapolationMs: 10_000, worldBounds: { width: 10, height: 10 }, ignoreWorldBounds: true, worldBox: { maxX: 2 } });
    receive('A', { x: 0, y: 0 }, { x: 100, y: -100 });
    ms.interpolate(clock + 1000);
    expect(state.players.A.position.x).toBe(2);
    expect(state.players.A.position.y).toBe(-100);
  });

  it('accepts a box per player, or none', () => {
    const boxes: Record<string, { minX: number; maxX: number } | undefined> = { A: { minX: -1, maxX: 1 }, B: undefined };
    const { state, ms, receive } = world({}, { smoothing: 1, extrapolationMs: 10_000, worldBox: (player) => boxes[player.id] });
    receive('A', { x: 0, y: 0 }, { x: 100, y: 0 });
    receive('B', { x: 0, y: 0 }, { x: 100, y: 0 });
    ms.interpolate(clock + 1000);
    expect(state.players.A.position.x).toBe(1);
    expect(state.players.B.position.x).toBe(100);
  });
});

describe('MovementSystem smooth remote motion', () => {
  const cfg: MovementOptions = { remoteMotion: 'smooth', smoothingTimeMs: 100, extrapolationMs: 250, maxSpeed: 8, ignoreWorldBounds: true };

  it('shows a newcomer where it is, then glides towards each new position', () => {
    const { state, ms, receive } = world({}, cfg, 'me');
    receive('A', { x: 10, y: 0 });
    expect(state.players.A.position).toEqual({ x: 10, y: 0 });
    ms.interpolate(clock);

    receive('A', { x: 12, y: 0 });
    // The state keeps the displayed position: no jump
    expect(state.players.A.position.x).toBe(10);
    clock += 100;
    ms.interpolate(clock);
    // One time constant later: ~63 % of the way
    expect(state.players.A.position.x).toBeCloseTo(10 + 2 * (1 - Math.exp(-1)), 5);
    clock += 2000;
    ms.interpolate(clock);
    expect(state.players.A.position.x).toBeCloseTo(12, 3);
    expect(state.players.A.position.z).toBeUndefined();
  });

  it('prolongs the target along the velocity, for a limited time and speed', () => {
    const { state, ms, receive } = world({}, cfg, 'me');
    receive('A', { x: 0, y: 0, z: 0 }, { x: 4, y: 0, z: 100 });
    ms.interpolate(clock);
    clock += 5000;
    ms.interpolate(clock);
    clock += 5000;
    ms.interpolate(clock);
    // 250 ms at 4 units/s on x; z speed capped to maxSpeed (8)
    expect(state.players.A.position.x).toBeCloseTo(1, 3);
    expect(state.players.A.position.z).toBeCloseTo(2, 3);
  });

  it('jumps when the new position is too far to glide', () => {
    const { state, ms, receive } = world({}, { ...cfg, snapDistance: 3 }, 'me');
    receive('A', { x: 0, y: 0 });
    ms.interpolate(clock);
    receive('A', { x: 2, y: 0 });
    expect(state.players.A.position.x).toBe(0);
    receive('A', { x: 50, y: 0 });
    expect(state.players.A.position.x).toBe(50);
  });

  it('never touches the local player and ignores unknown players', () => {
    const { state, bus, ms, receive } = world({ me: { position: { x: 1, y: 1 } } }, cfg, 'me');
    receive('me', { x: 5, y: 5 }, { x: 3, y: 0 });
    clock += 500;
    ms.interpolate(clock);
    expect(state.players.me.position).toEqual({ x: 5, y: 5 });
    bus.emit('playerMove', 'ghost', { x: 0, y: 0 });
    ms.interpolate(clock);
    expect(state.players.ghost).toBeUndefined();
  });

  it('applies the world box to the displayed position', () => {
    const { state, ms, receive } = world({}, { ...cfg, ignoreWorldBounds: false, worldBox: { minX: -1, maxX: 1 }, smoothingTimeMs: 0 }, 'me');
    receive('A', { x: 0, y: 0 });
    ms.interpolate(clock);
    receive('A', { x: 0.5, y: 0 }, { x: 8, y: 0 });
    clock += 250;
    ms.interpolate(clock);
    // smoothingTimeMs 0: straight to the target (0.5 + 8 * 0.25), clamped
    expect(state.players.A.position.x).toBe(1);
  });

  it('treats a state sync as a new position to glide to, and forgets players who leave', () => {
    const { state, bus, ms, receive } = world({}, cfg, 'me');
    receive('A', { x: 0, y: 0 });
    ms.interpolate(clock);
    // Host snapshot moves A; the display does not jump
    state.players.A.position = { x: 4, y: 0 };
    bus.emit('stateSync', state);
    expect(state.players.A.position.x).toBe(0);
    clock += 5000;
    ms.interpolate(clock);
    expect(state.players.A.position.x).toBeCloseTo(4, 3);
    // A snapshot that changes nothing keeps the current target
    bus.emit('stateSync', state);
    ms.interpolate(clock);
    expect(state.players.A.position.x).toBeCloseTo(4, 3);

    bus.emit('peerLeave', 'A');
    state.players.A.position = { x: 9, y: 9 };
    clock += 1000;
    ms.interpolate(clock);
    expect(state.players.A.position).toEqual({ x: 9, y: 9 });
    // Back again: shown where it is
    receive('A', { x: 20, y: 0 });
    expect(state.players.A.position.x).toBe(20);
    ms.dispose();
    bus.emit('stateSync', state);
  });

  it('skips players that vanished from the state', () => {
    const { state, ms, receive } = world({}, cfg, 'me');
    receive('A', { x: 0, y: 0 });
    delete state.players.A;
    expect(() => ms.interpolate(clock + 100)).not.toThrow();
  });

  it('the default mode does not listen to state syncs or departures', () => {
    const { state, bus, ms, receive } = world({}, { ignoreWorldBounds: true });
    receive('A', { x: 1, y: 0 });
    state.players.A.position = { x: 7, y: 0 };
    bus.emit('stateSync', state);
    bus.emit('peerLeave', 'A');
    ms.interpolate(clock + 100);
    expect(state.players.A.position.x).toBe(7);
  });
});

describe('slideAgainstCircles', () => {
  const r = 0.3; // discs touch at 0.6
  const d = (p: readonly number[], o: readonly number[] = [0, 0]) => Math.hypot(p[0] - o[0], p[1] - o[1]);

  it('stops at the edge when walking straight into someone', () => {
    const [x, y] = slideAgainstCircles([-1, 0], [-0.2, 0], [[0, 0]], r);
    expect(x).toBeCloseTo(-0.6);
    expect(y).toBeCloseTo(0);
  });

  it('slides along the disc when arriving at an angle', () => {
    const end = slideAgainstCircles([-0.7, 0.1], [-0.4, 0.3], [[0, 0]], r);
    expect(d(end)).toBeGreaterThanOrEqual(0.6 - 1e-9);
    expect(d(end)).toBeLessThan(0.65);
    expect(end[1]).toBeGreaterThan(0.2); // kept moving sideways
  });

  it('does not jump over someone with a long step', () => {
    const [x, y] = slideAgainstCircles([-1, 0], [1, 0], [[0, 0]], r);
    expect(x).toBeCloseTo(-0.6);
    expect(y).toBeCloseTo(0);
    // Same when aiming exactly at the centre
    expect(slideAgainstCircles([-1, 0], [0, 0], [[0, 0]], r)[0]).toBeCloseTo(-0.6);
  });

  it('leaves the mover alone when it is far, stops short, moves away, or does not move', () => {
    expect(slideAgainstCircles([0, 0], [1, 1], [[5, 5]], r)).toEqual([1, 1]);
    expect(slideAgainstCircles([-2, 0], [-1, 0], [[0, 0]], r)).toEqual([-1, 0]);
    expect(slideAgainstCircles([-1, 0], [-2, 0], [[0, 0]], r)).toEqual([-2, 0]);
    expect(slideAgainstCircles([-1, 0], [-1, 0], [[0, 0]], r)).toEqual([-1, 0]);
    expect(slideAgainstCircles([-1, 1], [1, 1], [[0, 0]], r)).toEqual([1, 1]);
  });

  it('does not push out a mover that already overlaps, but it can only part or circle', () => {
    // Getting closer: held at the same distance
    const closer = slideAgainstCircles([-0.3, 0], [-0.1, 0], [[0, 0]], r);
    expect(closer[0]).toBeCloseTo(-0.3);
    expect(closer[1]).toBeCloseTo(0);
    // Getting closer at an angle: the sideways part of the move is kept
    const angled = slideAgainstCircles([-0.3, 0], [-0.2, 0.1], [[0, 0]], r);
    expect(d(angled)).toBeGreaterThanOrEqual(0.3 - 1e-9);
    expect(angled[1]).toBeGreaterThan(0);
    // Parting or circling: free
    expect(slideAgainstCircles([-0.3, 0], [-0.5, 0], [[0, 0]], r)).toEqual([-0.5, 0]);
    expect(slideAgainstCircles([-0.3, 0], [0, 0.3], [[0, 0]], r)).toEqual([0, 0.3]);
    // Standing exactly on the centre: nothing sensible to hold on to
    expect(slideAgainstCircles([0, 0], [0.1, 0], [[0, 0]], r)).toEqual([0.1, 0]);
  });

  it('stays in place rather than squeezing between two players standing together', () => {
    // A gap too narrow to pass: avoiding one leads into the other
    const narrow: Array<[number, number]> = [[0, 0.5], [0, -0.5]];
    expect(slideAgainstCircles([-1, 0], [0, 0], narrow, r)).toEqual([-1, 0]);
    // Shoulder to shoulder: stopped in front of the pair, outside both discs
    const together: Array<[number, number]> = [[0, 0.35], [0, -0.35]];
    const end = slideAgainstCircles([-1, 0], [1, 0], together, r);
    expect(end[0]).toBeLessThan(-0.4);
    expect(Math.min(d(end, together[0]), d(end, together[1]))).toBeGreaterThanOrEqual(0.6 - 1e-9);
    // With room between them, it passes
    const apart: Array<[number, number]> = [[0, 0.7], [0, -0.7]];
    expect(slideAgainstCircles([-1, 0], [1, 0], apart, r)).toEqual([1, 0]);
  });
});

describe('MovementSystem collision options', () => {
  const players = () => ({ me: { position: { x: 0, y: 0, z: 0 } }, B: { position: { x: 10, y: 0, z: 0 } } });

  it('"off" disables player-player collisions', () => {
    const { state, ms } = world(players(), { playerRadius: 8, collision: { mode: 'off' } }, 'me');
    ms.resolveCollisions();
    expect(state.players.me.position).toEqual({ x: 0, y: 0, z: 0 });
  });

  it('"slide" stops the local player at the edge, in the x/y plane by default', () => {
    const { state, ms } = world({ me: { position: { x: -30, y: 0 } }, B: { position: { x: 0, y: 0 } } }, { playerRadius: 8, collision: { mode: 'slide' } }, 'me');
    ms.resolveCollisions(); // remembers where the player stands
    state.players.me.position = { x: -5, y: 0 };
    ms.resolveCollisions();
    expect(state.players.me.position.x).toBeCloseTo(-16);
    expect(state.players.me.position.y).toBeCloseTo(0);
    expect(state.players.B.position).toEqual({ x: 0, y: 0 });
  });

  it('"slide" works on the x/z ground, and the filter leaves out players on another floor', () => {
    const sameFloor = (a: PlayerState, b: PlayerState) => Math.abs(a.position.y - b.position.y) <= 1;
    const cfg: MovementOptions = { playerRadius: 0.3, groundAxes: 'xz', collision: { mode: 'slide', filter: sameFloor } };
    const { state, ms } = world({ me: { position: { x: -2, y: 0, z: 0 } }, B: { position: { x: 0, y: 0, z: 0 } }, upstairs: { position: { x: -1, y: 3, z: 0 } } }, cfg, 'me');
    ms.resolveCollisions();
    state.players.me.position = { x: -0.2, y: 0, z: 0 };
    ms.resolveCollisions();
    // Walked under "upstairs" untouched, stopped by B
    expect(state.players.me.position.x).toBeCloseTo(-0.6);
    expect(state.players.me.position.y).toBe(0);
    expect(state.players.me.position.z).toBeCloseTo(0);
  });

  it('"slide" does not sweep a step longer than snapDistance (teleport)', () => {
    const cfg: MovementOptions = { playerRadius: 8, snapDistance: 50, collision: { mode: 'slide' } };
    const { state, ms } = world({ me: { position: { x: -100, y: 0 } }, B: { position: { x: 0, y: 0 } } }, cfg, 'me');
    ms.resolveCollisions();
    // Teleported to the other side of B: B is not "on the way"
    state.players.me.position = { x: 100, y: 0 };
    ms.resolveCollisions();
    expect(state.players.me.position).toEqual({ x: 100, y: 0 });
    // A walk from there is swept again
    state.players.me.position = { x: 60, y: 0 };
    ms.resolveCollisions();
    state.players.me.position = { x: 10, y: 0 };
    ms.resolveCollisions();
    expect(state.players.me.position.x).toBeCloseTo(16);
  });

  it('"slide" without a z coordinate treats the ground as z = 0', () => {
    const { state, ms } = world({ me: { position: { x: -2, y: 0 } }, B: { position: { x: 0, y: 0 } } }, { playerRadius: 0.3, groundAxes: 'xz', collision: { mode: 'slide' } }, 'me');
    ms.resolveCollisions();
    state.players.me.position = { x: -0.2, y: 0 };
    ms.resolveCollisions();
    expect(state.players.me.position.x).toBeCloseTo(-0.6);
    expect(state.players.me.position.z).toBeCloseTo(0);
  });

  it('filter excludes pairs that must not collide', () => {
    const { state, ms } = world(players(), { playerRadius: 8, collision: { filter: (_local, other) => other.id !== 'B' } }, 'me');
    ms.resolveCollisions();
    expect(state.players.me.position.x).toBe(0);
  });

  it('validatePosition can accept, replace or refuse the corrected position', () => {
    const calls: Array<{ candidate: unknown; previous: unknown; id: string }> = [];
    let verdict: unknown;
    const cfg: MovementOptions = { playerRadius: 8, collision: { validatePosition: (candidate, ctx) => { calls.push({ candidate, previous: ctx.previous, id: ctx.player.id }); return verdict as never; } } };

    // Accepted (nothing returned): the push stands
    let w = world(players(), cfg, 'me');
    verdict = undefined;
    w.ms.resolveCollisions();
    expect(w.state.players.me.position.x).toBe(-6);
    expect(calls[0]).toEqual({ candidate: { x: -6, y: 0, z: 0 }, previous: { x: 0, y: 0, z: 0 }, id: 'me' });

    // true: accepted too
    w = world(players(), cfg, 'me');
    verdict = true;
    w.ms.resolveCollisions();
    expect(w.state.players.me.position.x).toBe(-6);

    // Replaced by the application (e.g. slid along a wall)
    w = world(players(), cfg, 'me');
    verdict = { x: -1, y: 2, z: 0 };
    w.ms.resolveCollisions();
    expect(w.state.players.me.position).toEqual({ x: -1, y: 2, z: 0 });

    // Refused: back to the previous position
    for (const refusal of [false, null]) {
      w = world({ me: { position: { x: -30, y: 0, z: 0 } }, B: { position: { x: 10, y: 0, z: 0 } } }, cfg, 'me');
      w.ms.resolveCollisions(); // no contact: remembered as previous
      w.state.players.me.position = { x: 0, y: 0, z: 0 };
      verdict = refusal;
      w.ms.resolveCollisions();
      expect(w.state.players.me.position).toEqual({ x: -30, y: 0, z: 0 });
    }
  });

  it('validatePosition is not called when no collision moved the player', () => {
    let called = 0;
    const { ms } = world({ me: { position: { x: -100, y: 0 } }, B: { position: { x: 10, y: 0 } } }, { playerRadius: 8, collision: { validatePosition: () => { called++; } } }, 'me');
    ms.resolveCollisions();
    expect(called).toBe(0);
  });

  it('does nothing without a local player', () => {
    const { state, ms } = world(players(), { collision: { mode: 'slide' } });
    ms.resolveCollisions();
    expect(state.players.me.position.x).toBe(0);
  });
});
