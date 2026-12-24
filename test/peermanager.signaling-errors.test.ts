import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventBus } from '../src/events/EventBus';
import { PeerManager } from '../src/net/PeerManager';
import { installFakeRTC, createMockSignaling, FakeRTCPeerConnection } from './helpers/fakes';

const flush = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

describe('PeerManager — failures while handling signaling', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };

  beforeEach(() => {
    installFakeRTC();
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });
  afterEach(() => { process.off('unhandledRejection', onUnhandled); });

  it('an offer that cannot be applied is dropped without an unhandled rejection', async () => {
    const Base = (globalThis as any).RTCPeerConnection;
    (globalThis as any).RTCPeerConnection = class extends Base {
      async setRemoteDescription(): Promise<void> { throw new Error('InvalidAccessError: bad SDP'); }
    };
    const signaling = createMockSignaling('B');
    const pm = new PeerManager(new EventBus(), signaling as any);
    await pm.createOrJoin();
    await expect(Promise.resolve(signaling.__triggerDesc({ type: 'offer', sdp: 'garbage' }, 'A'))).resolves.toBeUndefined();
    await flush();
    expect(unhandled).toEqual([]);
    pm.dispose();
  });

  it('a description that is not an object is ignored', async () => {
    const signaling = createMockSignaling('B');
    const pm = new PeerManager(new EventBus(), signaling as any);
    await pm.createOrJoin();
    await signaling.__triggerDesc('offer' as any, 'A');
    await signaling.__triggerDesc(null as any, 'A');
    await flush();
    expect(unhandled).toEqual([]);
    expect((pm as any).pendingResponders.size).toBe(0);
    pm.dispose();
  });

  it('an ICE candidate that cannot be sent (signaling down) is lost without an unhandled rejection', async () => {
    const signaling = createMockSignaling('A');
    signaling.sendIceCandidate = async () => { throw new Error('socket closed'); };
    const pm = new PeerManager(new EventBus(), signaling as any);
    await pm.createOrJoin();
    signaling.__triggerRoster(['A', 'B']);
    await flush();
    const rtc = (pm as any).pendingInitiators.get('B').rtc as FakeRTCPeerConnection;
    rtc.onicecandidate?.({ candidate: { toJSON: () => ({ candidate: 'c' }) } });
    await flush();
    expect(unhandled).toEqual([]);
    pm.dispose();
  });

  it('a ping read while the channel is closing does not throw', async () => {
    const signaling = createMockSignaling('A');
    const pm = new PeerManager(new EventBus(), signaling as any);
    await pm.createOrJoin();
    signaling.__triggerRoster(['A', 'B']);
    await flush();
    await signaling.__triggerDesc({ type: 'answer', sdp: '' }, 'B');
    const peer = pm.getPeer('B')!;
    const dc = peer.dcUnreliable as any;
    dc.send = () => { throw new Error('InvalidStateError'); };
    expect(() => dc.onmessage({ data: JSON.stringify({ t: 'ping', ts: 1 }) })).not.toThrow();
    pm.dispose();
  });
});
