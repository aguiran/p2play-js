import { describe, it, expect } from 'vitest';
import { ConflictResolver } from '../src/sync/ConflictResolver';
import type { GlobalGameState, NetMessage } from '../src/types';

const transfer = (quantity: number): NetMessage =>
  ({ t: 'transfer', from: 'A', to: 'B', ts: 1, item: { id: 'gold', type: 'coin', quantity } }) as NetMessage;

function stateWithGold(a: number, b: number): GlobalGameState {
  return {
    players: {},
    inventories: {
      A: [{ id: 'gold', type: 'coin', quantity: a }],
      B: [{ id: 'gold', type: 'coin', quantity: b }],
    },
    objects: {},
    tick: 0,
  };
}

describe('ConflictResolver.resolveTransfer — quantity', () => {
  const resolver = new ConflictResolver('timestamp');

  it('refuses a negative quantity (it would take items from the receiver)', () => {
    const state = stateWithGold(1, 10);
    expect(resolver.resolveTransfer(state, transfer(-5))).toBe(false);
    expect(state.inventories.A[0].quantity).toBe(1);
    expect(state.inventories.B[0].quantity).toBe(10);
  });

  it('refuses a zero quantity (no empty entry is left at the receiver)', () => {
    const state: GlobalGameState = { players: {}, inventories: { A: [{ id: 'gold', type: 'coin', quantity: 3 }] }, objects: {}, tick: 0 };
    expect(resolver.resolveTransfer(state, transfer(0))).toBe(false);
    expect(state.inventories.B).toBeUndefined();
    expect(state.inventories.A[0].quantity).toBe(3);
  });

  it('refuses a quantity that is not a finite number', () => {
    for (const quantity of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const state = stateWithGold(4, 0);
      expect(resolver.resolveTransfer(state, transfer(quantity))).toBe(false);
      expect(state.inventories.A[0].quantity).toBe(4);
    }
  });

  it('still moves a valid quantity', () => {
    const state = stateWithGold(4, 1);
    expect(resolver.resolveTransfer(state, transfer(3))).toBe(true);
    expect(state.inventories.A[0].quantity).toBe(1);
    expect(state.inventories.B[0].quantity).toBe(4);
  });

  it('refuses a transfer when the sender has no inventory or a broken stock', () => {
    const none: GlobalGameState = { players: {}, inventories: {}, objects: {}, tick: 0 };
    expect(resolver.resolveTransfer(none, transfer(1))).toBe(false);
    const broken = { players: {}, inventories: { A: [{ id: 'gold', type: 'coin' }] }, objects: {}, tick: 0 } as unknown as GlobalGameState;
    expect(resolver.resolveTransfer(broken, transfer(1))).toBe(false);
    expect(broken.inventories.B).toBeUndefined();
  });
});
