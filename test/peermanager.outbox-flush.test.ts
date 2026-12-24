import { describe, it, expect, beforeEach } from 'vitest';
import { EventBus } from '../src/events/EventBus';
import { PeerManager } from '../src/net/PeerManager';
import type { NetMessage } from '../src/types';
import { installFakeRTC, createMockSignaling, FakeDataChannel } from './helpers/fakes';

const move = (seq: number): NetMessage => ({ t: 'move', from: 'A', ts: seq, seq, position: { x: seq, y: 0 } }) as NetMessage;
const note = (seq: number): NetMessage => ({ t: 'payload', from: 'A', ts: seq, seq, payload: seq }) as NetMessage;
const seqs = (dc: FakeDataChannel) => dc.sent.map((p) => JSON.parse(p as string).seq);

async function setup() {
  const signaling = createMockSignaling('A');
  const pm = new PeerManager(new EventBus(), signaling as any, 'json', undefined, {}, { strategy: 'coalesce-moves', thresholdBytes: 100 });
  await pm.createOrJoin();
  signaling.__triggerRoster(['A', 'B']);
  signaling.__triggerDesc({ type: 'answer', sdp: '' }, 'B');
  const peer = pm.getPeer('B')!;
  return { pm, peer, dc: peer.dcUnreliable as unknown as FakeDataChannel & { onbufferedamountlow?: () => void } };
}

describe('PeerManager — unreliable messages held back by backpressure', () => {
  beforeEach(() => {
    installFakeRTC({ initialConnectionState: 'connected', connectOnSetLocalDescription: false });
  });

  it('the move held back while the channel was saturated leaves once it has drained', async () => {
    const { pm, peer, dc } = await setup();
    dc.bufferedAmount = 1000;
    pm.send('B', move(1));
    pm.send('B', move(2)); // replaces the first one (coalesce)
    expect(dc.sent).toEqual([]);
    expect(peer.outboxUnreliable?.length).toBe(1);

    dc.bufferedAmount = 0;
    dc.onbufferedamountlow?.();
    expect(seqs(dc)).toEqual([2]);
    expect(peer.outboxUnreliable).toEqual([]);
    pm.dispose();
  });

  it('held messages go out before a newer one, in order', async () => {
    const { pm, peer, dc } = await setup();
    dc.bufferedAmount = 1000;
    pm.send('B', note(1), { unreliable: true });
    pm.broadcast(note(2), { unreliable: true });
    expect(dc.sent).toEqual([]);

    dc.bufferedAmount = 0; // drained, but no event delivered
    pm.send('B', note(3), { unreliable: true });
    expect(seqs(dc)).toEqual([1, 2, 3]);
    expect(peer.outboxUnreliable).toEqual([]);
    pm.dispose();
  });

  it('nothing leaves while the channel is still saturated', async () => {
    const { pm, peer, dc } = await setup();
    dc.bufferedAmount = 1000;
    pm.send('B', note(1), { unreliable: true });
    dc.onbufferedamountlow?.();
    pm.send('B', note(2), { unreliable: true });
    expect(dc.sent).toEqual([]);
    expect(peer.outboxUnreliable?.length).toBe(2);
    pm.dispose();
  });
});
