import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventBus } from '../src/events/EventBus';
import { PeerManager } from '../src/net/PeerManager';
import { installFakeRTC, createMockSignaling } from './helpers/fakes';
import { ICE_BUFFER_PER_PLAYER, ICE_BUFFER_UNKNOWN_PLAYERS, ICE_CANDIDATE_MAX_CHARS } from '../src/defaults';

const buffered = (pm: PeerManager) => (pm as unknown as { bufferedRemoteIce: Map<string, RTCIceCandidateInit[]> }).bufferedRemoteIce;

describe('PeerManager: ICE candidates kept until they can be applied', () => {
  let signaling: ReturnType<typeof createMockSignaling>;
  let pm: PeerManager;

  beforeEach(async () => {
    installFakeRTC({ connectOnSetLocalDescription: false });
    signaling = createMockSignaling('Z');
    pm = new PeerManager(new EventBus(), signaling as any);
    await pm.createOrJoin();
  });
  afterEach(() => { pm.dispose(); });

  it('are limited per player', () => {
    for (let i = 0; i < ICE_BUFFER_PER_PLAYER + 50; i++) signaling.__triggerIce({ candidate: `c${i}`, sdpMid: '0' }, 'A');
    expect(buffered(pm).get('A')!.length).toBe(ICE_BUFFER_PER_PLAYER);
    expect(buffered(pm).get('A')![0]).toEqual({ candidate: 'c0', sdpMid: '0' });
  });

  it('are limited in number of unknown players, without shutting out those of the room', () => {
    signaling.__triggerRoster(['A', 'Z']);
    for (let i = 0; i < ICE_BUFFER_UNKNOWN_PLAYERS + 50; i++) signaling.__triggerIce({ candidate: 'c' }, `fake-${i}`);
    expect(buffered(pm).size).toBe(ICE_BUFFER_UNKNOWN_PLAYERS);
    signaling.__triggerIce({ candidate: 'real' }, 'A');
    expect(buffered(pm).get('A')).toEqual([{ candidate: 'real' }]);
  });

  it('are forgotten when the roster does not list the player', () => {
    signaling.__triggerIce({ candidate: 'c' }, 'fake');
    signaling.__triggerIce({ candidate: 'c' }, 'A');
    signaling.__triggerRoster(['A', 'Z']);
    expect([...buffered(pm).keys()]).toEqual(['A']);
  });

  it('are limited in size, and keep nothing but the fields of a candidate', () => {
    signaling.__triggerIce({ candidate: 'x'.repeat(ICE_CANDIDATE_MAX_CHARS + 1) }, 'A');
    signaling.__triggerIce(null as any, 'A');
    signaling.__triggerIce('text' as any, 'A');
    expect(buffered(pm).has('A')).toBe(false);
    signaling.__triggerIce({ candidate: 'c', sdpMid: null, sdpMLineIndex: 0, usernameFragment: 'u', junk: 'x'.repeat(10_000) } as any, 'A');
    expect(buffered(pm).get('A')).toEqual([{ candidate: 'c', sdpMid: null, sdpMLineIndex: 0, usernameFragment: 'u' }]);
  });
});
