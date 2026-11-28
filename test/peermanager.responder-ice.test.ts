import { describe, it, expect, beforeEach } from 'vitest';
import { EventBus } from '../src/events/EventBus';
import { PeerManager } from '../src/net/PeerManager';
import { installFakeRTC, createMockSignaling, FakeRTCPeerConnection } from './helpers/fakes';

const flush = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const cand = (name: string) => ({ candidate: name, sdpMid: '0' }) as RTCIceCandidateInit;

describe('PeerManager ICE candidates before the connection is established', () => {
  // Connections stay in "new" state: like real WebRTC, nothing is connected before ICE completes
  beforeEach(() => { installFakeRTC({ connectOnSetLocalDescription: false }); });

  it('answering side applies candidates trickled after the offer (connection not in peers yet)', async () => {
    const signaling = createMockSignaling('B');
    const pm = new PeerManager(new EventBus(), signaling as any);
    await pm.createOrJoin();

    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await flush();

    // Not connected: the answering connection is not a peer yet
    expect(pm.getPeer('A')).toBeUndefined();
    const rtc = (pm as any).pendingResponders.get('A').rtc as FakeRTCPeerConnection;
    expect(rtc.remoteDescription?.type).toBe('offer');

    signaling.__triggerIce(cand('late1'), 'A');
    signaling.__triggerIce(cand('late2'), 'A');
    await flush();

    expect(rtc.addedIceCandidates.map((c) => c.candidate)).toEqual(['late1', 'late2']);
    expect((pm as any).bufferedRemoteIce.has('A')).toBe(false);
    pm.dispose();
  });

  it('answering side applies candidates received before the offer once the remote description is set', async () => {
    const signaling = createMockSignaling('B');
    const pm = new PeerManager(new EventBus(), signaling as any);
    await pm.createOrJoin();

    signaling.__triggerIce(cand('early1'), 'A');
    signaling.__triggerIce(cand('early2'), 'A');
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await flush();

    const rtc = (pm as any).pendingResponders.get('A').rtc as FakeRTCPeerConnection;
    expect(rtc.addedIceCandidates.map((c) => c.candidate)).toEqual(['early1', 'early2']);
    expect((pm as any).bufferedRemoteIce.has('A')).toBe(false);
    pm.dispose();
  });

  it('offering side applies candidates received before the answer once the answer is set', async () => {
    const signaling = createMockSignaling('A');
    const pm = new PeerManager(new EventBus(), signaling as any);
    await pm.createOrJoin();

    signaling.__triggerRoster(['A', 'B']);
    await flush();
    const rtc = (pm as any).pendingInitiators.get('B').rtc as FakeRTCPeerConnection;

    signaling.__triggerIce(cand('early'), 'B');
    await flush();
    expect(rtc.addedIceCandidates).toEqual([]);
    expect((pm as any).bufferedRemoteIce.get('B')?.length).toBe(1);

    signaling.__triggerDesc({ type: 'answer', sdp: '' }, 'B');
    await flush();

    expect(rtc.addedIceCandidates.map((c) => c.candidate)).toEqual(['early']);
    expect((pm as any).bufferedRemoteIce.has('B')).toBe(false);
    pm.dispose();
  });

  it('a new offer from the same peer replaces the previous attempt that never connected', async () => {
    const signaling = createMockSignaling('B');
    const pm = new PeerManager(new EventBus(), signaling as any);
    await pm.createOrJoin();

    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await flush();
    const first = (pm as any).pendingResponders.get('A').rtc as FakeRTCPeerConnection;

    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await flush();
    const second = (pm as any).pendingResponders.get('A').rtc as FakeRTCPeerConnection;

    expect(second).not.toBe(first);
    expect(first.closed).toBe(true);
    expect(second.closed).toBe(false);
    expect((pm as any).pendingResponders.size).toBe(1);
    pm.dispose();
    expect(second.closed).toBe(true);
  });

  it('answering connections count towards capacity, except the attempt being replaced', async () => {
    const bus = new EventBus();
    const full: number[] = [];
    bus.on('maxCapacityReached', (n: number) => full.push(n));
    const signaling = createMockSignaling('C');
    const pm = new PeerManager(bus, signaling as any, 'json', undefined, undefined, undefined, 2);
    await pm.createOrJoin();

    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await flush();
    // Same peer offering again: replaces its own slot
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await flush();
    expect(full).toEqual([]);
    expect((pm as any).pendingResponders.has('A')).toBe(true);

    // Another peer: the only remote slot is taken
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'B');
    await flush();
    expect(full).toEqual([2]);
    expect((pm as any).pendingResponders.has('B')).toBe(false);
    pm.dispose();
  });

  it('answering connection moves to peers when it connects, and is dropped when it fails or leaves the roster', async () => {
    const bus = new EventBus();
    const joins: string[] = [];
    bus.on('peerJoin', (id: string) => joins.push(id));
    const signaling = createMockSignaling('C');
    const pm = new PeerManager(bus, signaling as any);
    await pm.createOrJoin();

    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'B');
    await flush();
    const rtcA = (pm as any).pendingResponders.get('A').rtc as FakeRTCPeerConnection;
    const rtcB = (pm as any).pendingResponders.get('B').rtc as FakeRTCPeerConnection;

    rtcA.connectionState = 'connected';
    rtcA.onconnectionstatechange?.();
    expect(joins).toEqual(['A']);
    expect(pm.getPeer('A')?.rtc).toBe(rtcA);
    expect((pm as any).pendingResponders.has('A')).toBe(false);

    rtcB.connectionState = 'failed';
    rtcB.onconnectionstatechange?.();
    expect((pm as any).pendingResponders.has('B')).toBe(false);

    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'B');
    await flush();
    const rtcB2 = (pm as any).pendingResponders.get('B').rtc as FakeRTCPeerConnection;
    signaling.__triggerRoster(['A', 'C']);
    expect((pm as any).pendingResponders.has('B')).toBe(false);
    expect(rtcB2.closed).toBe(true);

    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'B');
    await flush();
    const rtcB3 = (pm as any).pendingResponders.get('B').rtc as FakeRTCPeerConnection;
    pm.handleSignalingDisconnect();
    expect((pm as any).pendingResponders.size).toBe(0);
    expect(rtcB3.closed).toBe(true);
    pm.dispose();
  });
});
