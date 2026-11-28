import { describe, it, expect, beforeEach } from 'vitest';
import { EventBus } from '../src/events/EventBus';
import { PeerManager } from '../src/net/PeerManager';
import { installFakeRTC, createMockSignaling, FakeRTCPeerConnection } from './helpers/fakes';

const flush = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

function setState(rtc: FakeRTCPeerConnection, state: RTCPeerConnectionState) {
  rtc.connectionState = state;
  rtc.onconnectionstatechange?.();
}

describe('PeerManager ignores events from replaced connections', () => {
  beforeEach(() => { installFakeRTC({ connectOnSetLocalDescription: false }); });

  async function setup(localId: string) {
    const bus = new EventBus();
    const events: string[] = [];
    bus.on('hostChange', (id: string) => events.push(`host:${id}`));
    bus.on('peerJoin', (id: string) => events.push(`join:${id}`));
    bus.on('peerLeave', (id: string) => events.push(`leave:${id}`));
    const signaling = createMockSignaling(localId);
    const pm = new PeerManager(bus, signaling as any);
    await pm.createOrJoin();
    return { pm, signaling, events };
  }

  /** B answers an offer from A and the connection comes up. */
  async function answerAndConnect(pm: PeerManager, signaling: ReturnType<typeof createMockSignaling>) {
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await flush();
    const rtc = (pm as any).pendingResponders.get('A').rtc as FakeRTCPeerConnection;
    setState(rtc, 'connected');
    return rtc;
  }

  it('a late failure of the old connection does not remove the host that came back', async () => {
    const { pm, signaling, events } = await setup('B');
    const oldRtc = await answerAndConnect(pm, signaling);
    expect(pm.getHostId()).toBe('A');

    // Brief cut: the host is dropped and B takes over
    setState(oldRtc, 'disconnected');
    expect(pm.getHostId()).toBe('B');

    // The host comes back on a fresh connection
    const newRtc = await answerAndConnect(pm, signaling);
    expect(newRtc).not.toBe(oldRtc);
    expect(pm.getHostId()).toBe('A');
    events.length = 0;

    // The abandoned connection finally fails: nothing must change
    setState(oldRtc, 'failed');

    expect(events).toEqual([]);
    expect(pm.getHostId()).toBe('A');
    expect(pm.getPeer('A')?.rtc).toBe(newRtc);
    expect(oldRtc.closed).toBe(true);
    expect(newRtc.closed).toBe(false);
    pm.dispose();
  });

  it('a late "disconnected" of the old connection is ignored and leaves it open', async () => {
    const { pm, signaling, events } = await setup('B');
    const oldRtc = await answerAndConnect(pm, signaling);
    setState(oldRtc, 'disconnected');
    const newRtc = await answerAndConnect(pm, signaling);
    events.length = 0;

    setState(oldRtc, 'disconnected');

    expect(events).toEqual([]);
    expect(pm.getPeer('A')?.rtc).toBe(newRtc);
    expect(oldRtc.closed).toBe(false);
    pm.dispose();
  });

  it('an old connection that recovers after its replacement is established is closed', async () => {
    const { pm, signaling, events } = await setup('B');
    const oldRtc = await answerAndConnect(pm, signaling);
    setState(oldRtc, 'disconnected');
    const newRtc = await answerAndConnect(pm, signaling);
    events.length = 0;

    setState(oldRtc, 'connected');

    expect(events).toEqual([]);
    expect(pm.getPeer('A')?.rtc).toBe(newRtc);
    expect(oldRtc.closed).toBe(true);
    pm.dispose();
  });

  it('an old connection that recovers before the new attempt completes is kept (answering side)', async () => {
    const { pm, signaling, events } = await setup('B');
    const oldRtc = await answerAndConnect(pm, signaling);
    setState(oldRtc, 'disconnected');
    // New offer, not connected yet
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await flush();
    const attempt = (pm as any).pendingResponders.get('A').rtc as FakeRTCPeerConnection;
    events.length = 0;

    setState(oldRtc, 'connected');

    expect(events).toEqual(['host:A', 'join:A']);
    expect(pm.getPeer('A')?.rtc).toBe(oldRtc);
    expect((pm as any).pendingResponders.has('A')).toBe(false);
    expect(attempt.closed).toBe(true);
    pm.dispose();
  });

  it('an old connection that recovers before the new offer is answered is kept (offering side)', async () => {
    const { pm, signaling, events } = await setup('A');
    signaling.__triggerRoster(['A', 'B']);
    await flush();
    const oldRtc = (pm as any).pendingInitiators.get('B').rtc as FakeRTCPeerConnection;
    signaling.__triggerDesc({ type: 'answer', sdp: '' }, 'B');
    await flush();
    setState(oldRtc, 'connected');
    setState(oldRtc, 'disconnected');
    expect(pm.getPeer('B')).toBeUndefined();

    // Roster update: a new offer goes out while the old connection lingers
    signaling.__triggerRoster(['A', 'B']);
    await flush();
    const attempt = (pm as any).pendingInitiators.get('B').rtc as FakeRTCPeerConnection;
    expect(attempt).not.toBe(oldRtc);
    events.length = 0;

    setState(oldRtc, 'connected');

    expect(events).toEqual(['join:B']);
    expect(pm.getPeer('B')?.rtc).toBe(oldRtc);
    expect((pm as any).pendingInitiators.has('B')).toBe(false);
    expect((pm as any).pendingTimeouts.has('B')).toBe(false);
    expect(attempt.closed).toBe(true);

    // Same for an attempt that was already answered (tracked in peers, not joined)
    setState(oldRtc, 'disconnected');
    signaling.__triggerRoster(['A', 'B']);
    await flush();
    signaling.__triggerDesc({ type: 'answer', sdp: '' }, 'B');
    await flush();
    const answered = pm.getPeer('B')!.rtc as unknown as FakeRTCPeerConnection;
    expect(answered).not.toBe(oldRtc);
    setState(oldRtc, 'connected');
    expect(pm.getPeer('B')?.rtc).toBe(oldRtc);
    expect(answered.closed).toBe(true);
    pm.dispose();
  });
});
