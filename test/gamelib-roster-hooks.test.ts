import { describe, it, expect, beforeEach } from 'vitest';
import { P2PGameLibrary } from '../src/game/GameLib';
import { installFakeRTC, createMockSignaling, FakeRTCPeerConnection } from './helpers/fakes';

const fakeCanvas = {
  width: 220, height: 120, style: {}, parentNode: null, remove() {},
  getContext: () => ({ clearRect: () => {}, fillText: () => {} }),
} as unknown as HTMLCanvasElement;
const flush = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

describe('P2PGameLibrary room and connection introspection', () => {
  // Connections stay pending until the test connects them
  beforeEach(() => { installFakeRTC({ connectOnSetLocalDescription: false }); });

  async function start(localId: string, maxPlayers = 4) {
    const signaling = createMockSignaling(localId);
    const game = new P2PGameLibrary({ signaling: signaling as never, maxPlayers, pingOverlay: { canvas: fakeCanvas } });
    const rosters: string[][] = [];
    game.on('roster', (r) => rosters.push(r));
    await game.start();
    return { game, signaling, rosters };
  }

  it('reports the roster, the connected peers and the state of each connection', async () => {
    const { game, signaling, rosters } = await start('B');
    expect(game.getRoster()).toEqual([]);
    expect(game.getPeerIds()).toEqual([]);

    signaling.__triggerRoster(['A', 'B', 'C']);
    await flush();
    expect(rosters).toEqual([['A', 'B', 'C']]);
    expect(game.getRoster()).toEqual(['A', 'B', 'C']);
    // B offers to C (bigger id) and waits for A's offer
    expect(game.getPeerConnectionStatus('C')).toBe('connecting');
    expect(game.getPeerConnectionStatus('A')).toBe('none');
    expect(game.getPeerIds()).toEqual([]);

    signaling.__triggerDesc({ type: 'answer', sdp: '' }, 'C');
    await flush();
    expect(game.getPeerConnectionStatus('C')).toBe('connecting');
    const peers = (game as any).peers;
    const rtc = peers.getPeer('C').rtc as FakeRTCPeerConnection;
    rtc.connectionState = 'connected';
    rtc.onconnectionstatechange?.();
    expect(game.getPeerConnectionStatus('C')).toBe('connected');
    expect(game.getPeerIds()).toEqual(['C']);

    signaling.__triggerRoster(['A', 'B']);
    expect(game.getPeerIds()).toEqual([]);
    expect(game.getPeerConnectionStatus('C')).toBe('none');
    expect(rosters.at(-1)).toEqual(['A', 'B']);
    game.stop();
  });

  it('lets a refused newcomer see that the room is over capacity', async () => {
    // Scenario for 3 players, a fourth one arrives with the largest id: nobody offers to it
    // and it has nobody to offer to, so no maxCapacityReached fires on its side.
    const { game, signaling } = await start('D', 3);
    let full = 0;
    game.on('maxCapacityReached', () => full++);
    signaling.__triggerRoster(['A', 'B', 'C', 'D']);
    await flush();
    expect(full).toBe(0);
    expect(game.getPeerIds()).toEqual([]);
    // The roster tells what the events do not
    expect(game.getRoster().length).toBeGreaterThan(3);
    game.stop();
  });

  it('the roster handed to listeners is a copy, and the new methods throw after stop()', async () => {
    const { game, signaling, rosters } = await start('A');
    signaling.__triggerRoster(['A', 'B']);
    rosters[0].push('X');
    game.getRoster().push('Y');
    expect(game.getRoster()).toEqual(['A', 'B']);
    game.stop();
    expect(() => game.getRoster()).toThrow('disposed');
    expect(() => game.getPeerIds()).toThrow('disposed');
    expect(() => game.getPeerConnectionStatus('B')).toThrow('disposed');
  });
});
