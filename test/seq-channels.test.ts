import { describe, it, expect, beforeEach } from 'vitest';
import { EventBus } from '../src/events/EventBus';
import { PeerManager } from '../src/net/PeerManager';
import { StateManager } from '../src/sync/StateManager';
import { installFakeRTC, createMockSignaling, FakeRTCPeerConnection } from './helpers/fakes';
import type { NetMessage } from '../src/types';

const flush = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const payload = (seq: number, value: string) => JSON.stringify({ t: 'payload', from: 'A', ts: seq, seq, payload: value });
const move = (seq: number, x: number) => JSON.stringify({ t: 'move', from: 'A', ts: seq, seq, position: { x, y: 0 } });

describe('per-sender sequence filtering depends on the channel', () => {
  beforeEach(() => { installFakeRTC(); });

  async function connected() {
    const bus = new EventBus();
    const sm = new StateManager(bus, 'timestamp', () => 'B');
    bus.on('netMessage', (msg: NetMessage, meta) => sm.handleNetMessage(msg, meta));
    const payloads: unknown[] = [];
    const moves: number[] = [];
    bus.on('sharedPayload', (_from: string, p: unknown) => payloads.push(p));
    bus.on('playerMove', (_id: string, pos: { x: number }) => moves.push(pos.x));
    const signaling = createMockSignaling('B');
    const pm = new PeerManager(bus, signaling as any);
    await pm.createOrJoin();
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await flush();
    const rtc = pm.getPeer('A')!.rtc as unknown as FakeRTCPeerConnection;
    const reliable = rtc.createDataChannel('game-reliable');
    const unreliable = rtc.createDataChannel('game-unreliable');
    rtc.ondatachannel?.({ channel: reliable });
    rtc.ondatachannel?.({ channel: unreliable });
    return { pm, reliable, unreliable, payloads, moves };
  }

  it('a reliable message overtaken by a later unreliable one is still delivered', async () => {
    const { pm, reliable, unreliable, payloads, moves } = await connected();
    // Sender order: reliable #1, unreliable #2. The reliable one is retransmitted and arrives last.
    unreliable.onmessage?.({ data: move(2, 20) });
    reliable.onmessage?.({ data: payload(1, 'late-but-reliable') });
    expect(moves).toEqual([20]);
    expect(payloads).toEqual(['late-but-reliable']);
    pm.dispose();
  });

  it('stale and duplicate messages are still dropped on the unreliable channel', async () => {
    const { pm, reliable, unreliable, moves } = await connected();
    unreliable.onmessage?.({ data: move(5, 50) });
    unreliable.onmessage?.({ data: move(4, 40) });
    unreliable.onmessage?.({ data: move(5, 50) });
    // Reliable traffic with a higher sequence does not shadow later unreliable messages
    reliable.onmessage?.({ data: payload(9, 'x') });
    unreliable.onmessage?.({ data: move(6, 60) });
    expect(moves).toEqual([50, 60]);
    pm.dispose();
  });

  it('messages handled without channel information keep the previous filtering', () => {
    const bus = new EventBus();
    const got: unknown[] = [];
    bus.on('sharedPayload', (_from: string, p: unknown) => got.push(p));
    const sm = new StateManager(bus, 'timestamp', () => 'B');
    sm.handleNetMessage(JSON.parse(payload(2, 'two')));
    sm.handleNetMessage(JSON.parse(payload(1, 'one')));
    expect(got).toEqual(['two']);
  });
});
