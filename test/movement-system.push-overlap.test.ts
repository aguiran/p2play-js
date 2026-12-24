import { describe, it, expect } from 'vitest';
import { MovementSystem } from '../src/game/MovementSystem';
import { EventBus } from '../src/events/EventBus';

const stacked = () => ({
  players: {
    A: { id: 'A', position: { x: 100, y: 100 } },
    B: { id: 'B', position: { x: 100, y: 100 } },
  },
  inventories: {}, objects: {}, tick: 0,
}) as any;

describe('MovementSystem — "push" collision of players standing exactly on the same point', () => {
  it('the two clients push their own player in opposite directions', () => {
    const onA = stacked();
    const onB = stacked();
    new MovementSystem(new EventBus(), () => onA, { playerRadius: 16 }, () => 'A').resolveCollisions();
    new MovementSystem(new EventBus(), () => onB, { playerRadius: 16 }, () => 'B').resolveCollisions();
    // Each client only moves its local player; once both moves are exchanged they stand apart
    const ax = onA.players.A.position.x;
    const bx = onB.players.B.position.x;
    expect(ax).not.toBe(bx);
    expect(Math.abs(ax - bx)).toBeGreaterThanOrEqual(32);
  });

  it('entries without a position are ignored instead of throwing', () => {
    const state = stacked();
    state.players.C = { score: 3 };
    state.players.D = null;
    const ms = new MovementSystem(new EventBus(), () => state, {}, () => 'A');
    expect(() => { ms.interpolate(performance.now()); ms.resolveCollisions(); }).not.toThrow();
  });
});
