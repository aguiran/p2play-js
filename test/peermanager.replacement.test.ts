import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventBus } from '../src/events/EventBus';
import { PeerManager } from '../src/net/PeerManager';
import { installFakeRTC, createMockSignaling, FakeRTCPeerConnection } from './helpers/fakes';

const flush = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

/** An SDP as browsers write it: the origin line carries the session id and its version. */
const sdp = (sessionId: string, version = 2) => `v=0\r\no=- ${sessionId} ${version} IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n`;

function setState(rtc: FakeRTCPeerConnection, state: RTCPeerConnectionState) {
  rtc.connectionState = state;
  rtc.onconnectionstatechange?.();
}

describe('PeerManager: fresh offer from a peer whose previous connection still looks connected', () => {
  beforeEach(() => { installFakeRTC({ connectOnSetLocalDescription: false }); });

  async function setup(localId: string, maxPlayers?: number, debug = false) {
    const bus = new EventBus();
    const events: string[] = [];
    bus.on('hostChange', (id: string) => events.push(`host:${id}`));
    bus.on('peerJoin', (id: string) => events.push(`join:${id}`));
    bus.on('peerLeave', (id: string) => events.push(`leave:${id}`));
    const signaling = createMockSignaling(localId);
    const announced: Array<{ type: string; to?: string }> = [];
    signaling.announce = async (desc: RTCSessionDescriptionInit, to?: string) => { announced.push({ type: desc.type!, to }); };
    const pm = new PeerManager(bus, signaling as any, 'json', undefined, debug ? { enabled: true } : undefined, undefined, maxPlayers);
    await pm.createOrJoin();
    return { pm, signaling, events, announced };
  }

  /** `local` answers an offer from `from` and the connection comes up. */
  async function answerAndConnect(pm: PeerManager, signaling: ReturnType<typeof createMockSignaling>, from: string, offerSdp: string) {
    signaling.__triggerDesc({ type: 'offer', sdp: offerSdp }, from);
    await flush();
    const rtc = (pm as any).pendingResponders.get(from).rtc as FakeRTCPeerConnection;
    setState(rtc, 'connected');
    return rtc;
  }

  it('replaces the connection when the offer comes from a new session of that peer', async () => {
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const { pm, signaling, events, announced } = await setup('B', undefined, true);
    const oldRtc = await answerAndConnect(pm, signaling, 'A', sdp('1111'));
    expect(pm.getHostId()).toBe('A');
    events.length = 0;
    announced.length = 0;

    // A reloaded its page: new RTCPeerConnection, new session id. B has not noticed the old one died.
    signaling.__triggerDesc({ type: 'offer', sdp: sdp('2222') }, 'A');
    await flush();

    expect(oldRtc.closed).toBe(true);
    expect(pm.getPeer('A')).toBeUndefined();
    expect(pm.getConnectionStatus('A')).toBe('connecting');
    // The old session left (the host role moves meanwhile), and the offer was answered on a new connection
    expect(events).toEqual(['leave:A', 'host:B']);
    expect(announced).toEqual([{ type: 'answer', to: 'A' }]);
    expect(spy).toHaveBeenCalledWith('[p2play] connection replaced by a new session:', 'A');
    const newRtc = (pm as any).pendingResponders.get('A').rtc as FakeRTCPeerConnection;
    expect(newRtc).not.toBe(oldRtc);
    expect(newRtc.remoteDescription?.sdp).toBe(sdp('2222'));

    setState(newRtc, 'connected');
    expect(events).toEqual(['leave:A', 'host:B', 'host:A', 'join:A']);
    expect(pm.getPeer('A')!.rtc).toBe(newRtc);

    // Late events of the replaced connection change nothing
    setState(oldRtc, 'failed');
    expect(pm.getPeer('A')!.rtc).toBe(newRtc);
    expect(events.length).toBe(4);
    spy.mockRestore();
  });

  it('keeps treating an offer of the same session as a renegotiation', async () => {
    const { pm, signaling, events, announced } = await setup('B');
    const rtc = await answerAndConnect(pm, signaling, 'A', sdp('1111', 2));
    events.length = 0;
    announced.length = 0;

    // Same session id, higher version: voice or any other renegotiation
    signaling.__triggerDesc({ type: 'offer', sdp: sdp('1111', 3) }, 'A');
    await flush();

    expect(rtc.closed).toBe(false);
    expect(pm.getPeer('A')!.rtc).toBe(rtc);
    expect(events).toEqual([]);
    expect(announced).toEqual([{ type: 'answer', to: 'A' }]);
    expect(rtc.remoteDescription?.sdp).toBe(sdp('1111', 3));
  });

  it('does not guess when a description has no origin line', async () => {
    const { pm, signaling, events } = await setup('B');
    // Connected from an offer without origin, then an offer with one
    const rtc = await answerAndConnect(pm, signaling, 'A', 'v=0');
    events.length = 0;
    signaling.__triggerDesc({ type: 'offer', sdp: sdp('2222') }, 'A');
    await flush();
    expect(pm.getPeer('A')!.rtc).toBe(rtc);
    // And the other way round
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    signaling.__triggerDesc({ type: 'offer' }, 'A');
    await flush();
    expect(pm.getPeer('A')!.rtc).toBe(rtc);
    expect(rtc.closed).toBe(false);
    expect(events).toEqual([]);
  });

  it('a full room still lets a player replace its own connection', async () => {
    const { pm, signaling, events } = await setup('B', 2);
    let full = 0;
    (pm as any).bus.on('maxCapacityReached', () => full++);
    const oldRtc = await answerAndConnect(pm, signaling, 'A', sdp('1111'));
    events.length = 0;
    signaling.__triggerDesc({ type: 'offer', sdp: sdp('2222') }, 'A');
    await flush();
    expect(full).toBe(0);
    expect(oldRtc.closed).toBe(true);
    const newRtc = (pm as any).pendingResponders.get('A').rtc as FakeRTCPeerConnection;
    setState(newRtc, 'connected');
    expect(pm.getPeerIds()).toEqual(['A']);
  });

  it('fails what was queued for the replaced connection', async () => {
    const { pm, signaling } = await setup('B');
    await answerAndConnect(pm, signaling, 'A', sdp('1111'));
    const queued = pm.sendBinary('A', new Uint8Array(4)); // the data channel never opened: it waits
    signaling.__triggerDesc({ type: 'offer', sdp: sdp('2222') }, 'A');
    await expect(queued).rejects.toThrow('disconnected');
  });

  it('announces no departure for a connection that had never been announced', async () => {
    const { pm, signaling, events } = await setup('B');
    // Tracked and connected at transport level, but never joined (no peerJoin was emitted)
    const rtc = new FakeRTCPeerConnection({ initialConnectionState: 'connected' });
    await rtc.setRemoteDescription({ type: 'answer', sdp: sdp('1111') });
    (pm as any).peers.set('A', { id: 'A', rtc, pingMs: 0 });
    signaling.__triggerDesc({ type: 'offer', sdp: sdp('2222') }, 'A');
    await flush();
    expect(rtc.closed).toBe(true);
    expect(events.filter((e) => e.startsWith('leave'))).toEqual([]);
    expect(pm.getConnectionStatus('A')).toBe('connecting');
  });

  it('a replaced peer that was not the host does not move the host role', async () => {
    const { pm, signaling, events } = await setup('A');
    // A initiates towards C; C later comes back with an offer of its own from a new session
    signaling.__triggerRoster(['A', 'C']);
    await flush();
    signaling.__triggerDesc({ type: 'answer', sdp: sdp('1111') }, 'C');
    await flush();
    const rtc = pm.getPeer('C')!.rtc as unknown as FakeRTCPeerConnection;
    setState(rtc, 'connected');
    events.length = 0;
    signaling.__triggerDesc({ type: 'offer', sdp: sdp('2222') }, 'C');
    await flush();
    expect(rtc.closed).toBe(true);
    expect(events).toEqual(['leave:C']);
    expect(pm.getHostId()).toBe('A');
  });
});
