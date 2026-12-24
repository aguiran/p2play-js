import { describe, it, expect, beforeEach } from 'vitest';
import { EventBus } from '../src/events/EventBus';
import { PeerManager } from '../src/net/PeerManager';
import { VoiceManager } from '../src/voice/VoiceManager';
import { installFakeRTC, installFakeGetUserMedia, createMockSignaling, linkMockSignalings, FakeRTCPeerConnection } from './helpers/fakes';

const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

async function setupPair() {
  const sigs = ['A', 'B'].map((id) => createMockSignaling(id));
  linkMockSignalings(sigs);
  const nodes = sigs.map((sig) => {
    const bus = new EventBus();
    const pm = new PeerManager(bus, sig as any);
    return { sig, pm, voice: new VoiceManager(pm, bus) };
  });
  for (const n of nodes) await n.pm.createOrJoin();
  for (const n of nodes) n.sig.__triggerRoster(['A', 'B']);
  await flush();
  return nodes;
}

describe('VoiceManager — start() requested while another negotiation is in flight', () => {
  beforeEach(() => { installFakeRTC(); });

  it('waits for its own negotiation instead of being judged on the one that was already running', async () => {
    installFakeGetUserMedia();
    const [a] = await setupPair();
    await a.voice.start('B', { mode: 'listen' });
    const rtcA = a.pm.getPeer('B')!.rtc as unknown as FakeRTCPeerConnection;

    // stop(): renegotiation #1 leaves with the link inactive, and that is what it negotiates,
    // whatever is asked for while it is in flight (the fake has to be told so)
    a.voice.stop('B');
    rtcA.negotiatedDirectionOverride = 'inactive';
    const announce = a.sig.announce;
    let offers = 0;
    a.sig.announce = async (desc, to) => {
      // Renegotiation #2 (the queued one) carries the direction start() asked for
      if (desc.type === 'offer' && ++offers === 2) rtcA.negotiatedDirectionOverride = null;
      return announce(desc, to);
    };
    const states: string[] = [];
    a.voice.on('state', (_peer, state) => states.push(state));

    const started = a.voice.start('B', { mode: 'listen' });
    await expect(started).resolves.toBeUndefined();
    await flush();

    expect(offers).toBe(2);
    expect(a.voice.getActiveLinks()).toEqual([{ peerId: 'B', mode: 'listen', state: 'connected' }]);
    expect(states).not.toContain('failed');
  });

  it('a start() that the remote really turns down is still rejected', async () => {
    installFakeGetUserMedia();
    const [a] = await setupPair();
    const rtcA = a.pm.getPeer('B')!.rtc as unknown as FakeRTCPeerConnection;
    rtcA.negotiatedDirectionOverride = 'inactive';
    await expect(a.voice.start('B', { mode: 'listen' })).rejects.toThrow(/rejected by the remote peer/);
    expect(a.voice.getActiveLinks()).toEqual([]);
  });
});
