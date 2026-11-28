import { EventBus } from '../../src/events/EventBus';
import { PeerManager } from '../../src/net/PeerManager';
import type { FlowControlOptions, SerializationStrategy } from '../../src/types';
import { createMockSignaling, FakeDataChannel, FakeRTCPeerConnection } from './fakes';

const flush = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

export interface Side {
  id: string;
  bus: EventBus;
  pm: PeerManager;
  signaling: ReturnType<typeof createMockSignaling>;
  rtc: FakeRTCPeerConnection;
  reliable: FakeDataChannel;
  unreliable: FakeDataChannel;
  /** Everything handed to the reliable channel, in order */
  wire: Array<string | ArrayBuffer>;
}

export interface PairOptions {
  flowControl?: FlowControlOptions;
  serialization?: SerializationStrategy;
  debug?: boolean;
  /** When false, data sent by one side is recorded but not delivered to the other */
  deliver?: boolean;
}

/**
 * Two PeerManagers, "A" (offering side) and "B" (answering side), connected through fake
 * RTCPeerConnections whose DataChannels deliver to each other synchronously.
 * Requires installFakeRTC() (default options: connections come up immediately).
 */
export async function connectedPair(opts: PairOptions = {}): Promise<{ a: Side; b: Side }> {
  const make = async (id: string) => {
    const bus = new EventBus();
    const signaling = createMockSignaling(id);
    const pm = new PeerManager(bus, signaling as any, opts.serialization ?? 'json', undefined, opts.debug ? { enabled: true } : undefined, undefined, undefined, undefined, opts.flowControl);
    await pm.createOrJoin();
    return { id, bus, pm, signaling };
  };
  const a0 = await make('A');
  const b0 = await make('B');

  a0.signaling.__triggerRoster(['A', 'B']);
  await flush();
  a0.signaling.__triggerDesc({ type: 'answer', sdp: '' }, 'B');
  b0.signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
  await flush();

  const rtcA = a0.pm.getPeer('B')!.rtc as unknown as FakeRTCPeerConnection;
  const rtcB = b0.pm.getPeer('A')!.rtc as unknown as FakeRTCPeerConnection;
  const aReliable = rtcA.getChannel('game-reliable')!;
  const aUnreliable = rtcA.getChannel('game-unreliable')!;
  const bReliable = rtcB.createDataChannel('game-reliable');
  const bUnreliable = rtcB.createDataChannel('game-unreliable');
  rtcB.ondatachannel?.({ channel: bReliable });
  rtcB.ondatachannel?.({ channel: bUnreliable });

  const a: Side = { ...a0, rtc: rtcA, reliable: aReliable, unreliable: aUnreliable, wire: [] };
  const b: Side = { ...b0, rtc: rtcB, reliable: bReliable, unreliable: bUnreliable, wire: [] };
  const link = (from: Side, to: Side) => {
    from.reliable.send = (data) => {
      from.wire.push(data);
      from.reliable.sent.push(data);
      if (opts.deliver !== false) to.reliable.onmessage?.({ data });
    };
    from.unreliable.send = (data) => {
      from.unreliable.sent.push(data);
      if (opts.deliver !== false) to.unreliable.onmessage?.({ data });
    };
  };
  link(a, b);
  link(b, a);
  return { a, b };
}
