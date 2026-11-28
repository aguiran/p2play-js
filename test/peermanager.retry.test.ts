import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventBus } from '../src/events/EventBus';
import { PeerManager } from '../src/net/PeerManager';
import { installFakeRTC, createMockSignaling, FakeRTCPeerConnection } from './helpers/fakes';

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function setState(rtc: FakeRTCPeerConnection, state: RTCPeerConnectionState) {
  rtc.connectionState = state;
  rtc.onconnectionstatechange?.();
}

async function setup(localId: string, opts?: { maxPlayers?: number; timing?: Record<string, number>; debug?: boolean }) {
  const bus = new EventBus();
  const events: string[] = [];
  bus.on('peerJoin', (id: string) => events.push(`join:${id}`));
  bus.on('peerLeave', (id: string) => events.push(`leave:${id}`));
  const signaling = createMockSignaling(localId);
  const offers: string[] = [];
  signaling.announce = async (desc: RTCSessionDescriptionInit, to?: string) => {
    if (desc.type === 'offer') offers.push(to ?? '*');
  };
  const pm = new PeerManager(bus, signaling as any, 'json', undefined, opts?.debug ? { enabled: true } : undefined, undefined, opts?.maxPlayers, opts?.timing);
  await pm.createOrJoin();
  return { pm, signaling, events, offers };
}

describe('PeerManager offer retry and connection deadline', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Connections stay "new" until the test moves them, like real WebRTC before ICE completes
    installFakeRTC({ connectOnSetLocalDescription: false });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('sends a lost offer again while the roster still lists the peer, without any roster change', async () => {
    const { pm, signaling, offers } = await setup('A');
    signaling.__triggerRoster(['A', 'B']);
    await tick();
    expect(offers).toEqual(['B']);

    // Default: offer dropped after 30 s, sent again 1 s later
    await tick(30_000);
    expect((pm as any).pendingInitiators.has('B')).toBe(false);
    expect(offers).toEqual(['B']);
    await tick(1000);
    expect(offers).toEqual(['B', 'B']);
    expect((pm as any).pendingInitiators.has('B')).toBe(true);

    // It keeps trying for as long as the peer is listed (no attempt cap)
    for (let i = 0; i < 8; i++) await tick(31_000);
    expect(offers.length).toBe(10);
    pm.dispose();
  });

  it('stops retrying once the peer leaves the roster, signaling drops, or the manager is disposed', async () => {
    const { pm, signaling, offers } = await setup('A', { timing: { pendingOfferTimeoutMs: 500, offerRetryDelayMs: 100 } });
    signaling.__triggerRoster(['A', 'B']);
    await tick(500);
    expect((pm as any).retryTimers.has('B')).toBe(true);
    signaling.__triggerRoster(['A']);
    expect((pm as any).retryTimers.has('B')).toBe(false);
    await tick(5000);
    expect(offers).toEqual(['B']);

    signaling.__triggerRoster(['A', 'B']);
    await tick(500);
    expect(offers).toEqual(['B', 'B']);
    expect((pm as any).retryTimers.has('B')).toBe(true);
    pm.handleSignalingDisconnect();
    expect((pm as any).retryTimers.size).toBe(0);
    await tick(5000);
    expect(offers).toEqual(['B', 'B']);

    signaling.__triggerRoster(['A', 'B']);
    await tick(500);
    expect(offers).toEqual(['B', 'B', 'B']);
    pm.dispose();
    expect((pm as any).retryTimers.size).toBe(0);
    await tick(5000);
    expect(offers).toEqual(['B', 'B', 'B']);
  });

  it('drops an answered connection that never connects, then offers again (offering side)', async () => {
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const { pm, signaling, offers, events } = await setup('A', { timing: { connectTimeoutMs: 4000, offerRetryDelayMs: 200 }, debug: true });
    signaling.__triggerRoster(['A', 'B']);
    await tick();
    signaling.__triggerDesc({ type: 'answer', sdp: '' }, 'B');
    await tick();
    const stuck = pm.getPeer('B')!.rtc as unknown as FakeRTCPeerConnection;
    stuck.connectionState = 'connecting';

    // A roster update alone cannot help: the stuck entry blocks a new offer
    signaling.__triggerRoster(['A', 'B']);
    await tick(3999);
    expect(offers).toEqual(['B']);
    expect(pm.getPeer('B')).toBeDefined();

    await tick(1);
    expect(pm.getPeer('B')).toBeUndefined();
    expect(stuck.closed).toBe(true);
    expect(spy).toHaveBeenCalledWith('[p2play] connection timeout:', 'B');
    await tick(200);
    expect(offers).toEqual(['B', 'B']);
    expect(spy).toHaveBeenCalledWith('[p2play] retrying offer:', 'B');

    // Second attempt succeeds: no more timers, a single peerJoin
    signaling.__triggerDesc({ type: 'answer', sdp: '' }, 'B');
    await tick();
    const rtc = pm.getPeer('B')!.rtc as unknown as FakeRTCPeerConnection;
    setState(rtc, 'connected');
    expect((pm as any).connectTimeouts.size).toBe(0);
    await tick(60_000);
    expect(offers).toEqual(['B', 'B']);
    expect(events).toEqual(['join:B']);
    expect(rtc.closed).toBe(false);
    spy.mockRestore();
    pm.dispose();
  });

  it('drops an answering connection that never connects and leaves the retry to the offering side', async () => {
    const { pm, signaling, offers } = await setup('B');
    signaling.__triggerRoster(['A', 'B']);
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await tick();
    const stuck = (pm as any).pendingResponders.get('A').rtc as FakeRTCPeerConnection;

    await tick(30_000);
    expect((pm as any).pendingResponders.has('A')).toBe(false);
    expect(stuck.closed).toBe(true);
    await tick(5000);
    expect(offers).toEqual([]);
    expect((pm as any).retryTimers.size).toBe(0);

    // The offerer's retry is accepted
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await tick();
    expect((pm as any).pendingResponders.has('A')).toBe(true);
    pm.dispose();
    expect((pm as any).connectTimeouts.size).toBe(0);
  });

  it('forgets the connection deadline of a peer that leaves the roster', async () => {
    const { pm, signaling } = await setup('B');
    signaling.__triggerRoster(['A', 'B']);
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await tick();
    expect((pm as any).connectTimeouts.has('A')).toBe(true);
    // Still listed: nothing changes
    signaling.__triggerRoster(['A', 'B', 'C']);
    expect((pm as any).connectTimeouts.has('A')).toBe(true);
    expect((pm as any).pendingResponders.has('A')).toBe(true);
    signaling.__triggerRoster(['B']);
    expect((pm as any).connectTimeouts.has('A')).toBe(false);
    pm.dispose();
  });

  it('the deadline never drops a connection that joined', async () => {
    const { pm, signaling, events } = await setup('A');
    signaling.__triggerRoster(['A', 'B']);
    await tick();
    signaling.__triggerDesc({ type: 'answer', sdp: '' }, 'B');
    await tick();
    const info = pm.getPeer('B')!;
    // Joined without the deadline having been cleared (defensive path)
    info.joined = true;

    await tick(30_000);

    expect(pm.getPeer('B')).toBe(info);
    expect((info.rtc as unknown as FakeRTCPeerConnection).closed).toBe(false);
    expect(events).toEqual([]);
    pm.dispose();
  });

  it('offers again after an established connection fails, but not while it is only "disconnected"', async () => {
    const { pm, signaling, offers, events } = await setup('A');
    signaling.__triggerRoster(['A', 'B']);
    await tick();
    signaling.__triggerDesc({ type: 'answer', sdp: '' }, 'B');
    await tick();
    const rtc = pm.getPeer('B')!.rtc as unknown as FakeRTCPeerConnection;
    setState(rtc, 'connected');

    setState(rtc, 'disconnected');
    await tick(5000);
    expect(events).toEqual(['join:B', 'leave:B']);
    expect(offers).toEqual(['B']);
    expect(rtc.closed).toBe(false);

    // No recovery: the connection fails for good
    setState(rtc, 'failed');
    expect(rtc.closed).toBe(true);
    await tick(1000);
    expect(offers).toEqual(['B', 'B']);

    // A pending offer whose connection closes is retried too
    const pending = (pm as any).pendingInitiators.get('B').rtc as FakeRTCPeerConnection;
    setState(pending, 'closed');
    expect((pm as any).pendingInitiators.has('B')).toBe(false);
    await tick(1000);
    expect(offers).toEqual(['B', 'B', 'B']);
    pm.dispose();
  });

  it('does not retry towards a peer that is not expected to be offered to', async () => {
    const { pm, signaling, offers } = await setup('B', { timing: { offerRetryDelayMs: 100 } });
    signaling.__triggerRoster(['A', 'B']);
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await tick();
    const rtc = (pm as any).pendingResponders.get('A').rtc as FakeRTCPeerConnection;
    setState(rtc, 'connected');

    // A has the smaller id: it is the one that offers, B only waits
    setState(rtc, 'failed');
    await tick(1000);
    expect(offers).toEqual([]);
    expect((pm as any).retryTimers.size).toBe(0);
    pm.dispose();
  });

  it('skips a retry when the room is full or the peer got connected in the meantime', async () => {
    const { pm, signaling, offers } = await setup('B', { maxPlayers: 2, timing: { pendingOfferTimeoutMs: 500, offerRetryDelayMs: 100 } });
    signaling.__triggerRoster(['A', 'B', 'C']);
    await tick();
    expect(offers).toEqual(['C']);
    await tick(500);
    expect((pm as any).retryTimers.has('C')).toBe(true);

    // The only remote slot is taken by A before the retry fires
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await tick(100);
    expect(offers).toEqual(['C']);
    expect((pm as any).retryTimers.size).toBe(0);
    pm.dispose();

    const second = await setup('A', { timing: { pendingOfferTimeoutMs: 500, offerRetryDelayMs: 100 } });
    second.signaling.__triggerRoster(['A', 'B']);
    await tick(500);
    // A roster update re-offers before the retry timer fires: the timer then has nothing to do
    second.signaling.__triggerRoster(['A', 'B']);
    await tick(100);
    expect(second.offers).toEqual(['B', 'B']);
    second.pm.dispose();
  });
});
