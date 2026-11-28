import { describe, it, expect, beforeEach } from 'vitest';
import { P2PGameLibrary } from '../src/game/GameLib';
import { StateManager } from '../src/sync/StateManager';
import { EventBus } from '../src/events/EventBus';
import { installFakeRTC, createMockSignaling } from './helpers/fakes';
import type { NetMessage } from '../src/types';

const fakeCanvas = {
  width: 220, height: 120, style: {}, parentNode: null, remove() {},
  getContext: () => ({ clearRect: () => {}, fillText: () => {} }),
} as unknown as HTMLCanvasElement;

const payload = (from: string, seq: number, value: string): NetMessage =>
  ({ t: 'payload', from, ts: seq, seq, payload: value, channel: 'chat' });

describe('per-sender sequence across sessions of the same player id', () => {
  beforeEach(() => { installFakeRTC(); });

  it('StateManager.resetPeerSequence lets a restarted counter through', () => {
    const bus = new EventBus();
    const got: unknown[] = [];
    bus.on('sharedPayload', (_from: string, p: unknown) => got.push(p));
    const sm = new StateManager(bus, 'timestamp', () => 'A');

    sm.handleNetMessage(payload('B', 5, 'old-5'));
    sm.handleNetMessage(payload('B', 1, 'dropped'));
    expect(got).toEqual(['old-5']);

    sm.resetPeerSequence('B');
    sm.handleNetMessage(payload('B', 1, 'new-1'));
    sm.handleNetMessage(payload('B', 1, 'duplicate'));
    sm.handleNetMessage(payload('B', 2, 'new-2'));
    expect(got).toEqual(['old-5', 'new-1', 'new-2']);
  });

  async function startGame() {
    const signaling = createMockSignaling('A');
    const game = new P2PGameLibrary({ signaling: signaling as never, pingOverlay: { canvas: fakeCanvas } });
    await game.start();
    const got: unknown[] = [];
    game.on('sharedPayload', (_from, p) => got.push(p));
    const bus = (game as unknown as { bus: EventBus }).bus;
    return { game, got, bus };
  }

  it('the first message of a player who reloaded and rejoined under the same id is delivered', async () => {
    const { game, got, bus } = await startGame();
    bus.emit('peerJoin', 'B');
    for (let seq = 1; seq <= 3; seq++) bus.emit('netMessage', payload('B', seq, `before-${seq}`));

    // B reloads its page: it leaves, comes back, and its counter starts again at 1
    bus.emit('peerLeave', 'B');
    bus.emit('peerJoin', 'B');
    bus.emit('netMessage', payload('B', 1, 'after-1'));
    bus.emit('netMessage', payload('B', 2, 'after-2'));

    expect(got).toEqual(['before-1', 'before-2', 'before-3', 'after-1', 'after-2']);
    game.stop();
  });

  it('also when the departure was never seen (new connection replaces the old one)', async () => {
    const { game, got, bus } = await startGame();
    bus.emit('peerJoin', 'B');
    for (let seq = 1; seq <= 3; seq++) bus.emit('netMessage', payload('B', seq, `before-${seq}`));

    bus.emit('peerJoin', 'B');
    bus.emit('netMessage', payload('B', 1, 'after-1'));

    expect(got).toEqual(['before-1', 'before-2', 'before-3', 'after-1']);
    game.stop();
  });

  it('other senders keep their sequence', async () => {
    const { game, got, bus } = await startGame();
    bus.emit('peerJoin', 'B');
    bus.emit('peerJoin', 'C');
    bus.emit('netMessage', payload('C', 4, 'c-4'));

    bus.emit('peerLeave', 'B');
    bus.emit('peerJoin', 'B');
    bus.emit('netMessage', payload('C', 2, 'c-stale'));

    expect(got).toEqual(['c-4']);
    game.stop();
  });
});
