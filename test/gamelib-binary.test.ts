import { describe, it, expect, beforeEach } from 'vitest';
import { P2PGameLibrary } from '../src/game/GameLib';
import { PeerManager } from '../src/net/PeerManager';
import { encodeBinaryFrame, decodeBinaryFrame } from '../src/net/frames';
import { installFakeRTC, createMockSignaling, FakeRTCPeerConnection, FakeDataChannel } from './helpers/fakes';

const fakeCanvas = {
  width: 220, height: 120, style: {}, parentNode: null, remove() {},
  getContext: () => ({ clearRect: () => {}, fillText: () => {} }),
} as unknown as HTMLCanvasElement;
const flush = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

async function gameWithPeer(options: Record<string, unknown> = {}) {
  const signaling = createMockSignaling('A');
  const game = new P2PGameLibrary({ signaling: signaling as never, pingOverlay: { canvas: fakeCanvas }, ...options });
  await game.start();
  signaling.__triggerRoster(['A', 'B']);
  await flush();
  signaling.__triggerDesc({ type: 'answer', sdp: '' }, 'B');
  await flush();
  const pm = (game as unknown as { peers: PeerManager }).peers;
  const rtc = pm.getPeer('B')!.rtc as unknown as FakeRTCPeerConnection;
  const reliable = rtc.getChannel('game-reliable') as FakeDataChannel;
  const unreliable = rtc.getChannel('game-unreliable') as FakeDataChannel;
  reliable.sent.length = 0;
  return { game, reliable, unreliable };
}

describe('P2PGameLibrary reliable queue and binary API', () => {
  beforeEach(() => { installFakeRTC(); });

  it('sendReliable sends a payload message and resolves once handed to the channel', async () => {
    const { game, reliable } = await gameWithPeer();
    await game.sendReliable('B', { hello: 1 }, 'chat');
    expect(reliable.sent.length).toBe(1);
    const msg = JSON.parse(reliable.sent[0] as string);
    expect(msg).toMatchObject({ t: 'payload', from: 'A', payload: { hello: 1 }, channel: 'chat' });
    expect(typeof msg.seq).toBe('number');
    await expect(game.sendReliable('nobody', 1)).rejects.toThrow('unknown peer');
    game.stop();
  });

  it('sendReliable to oneself is delivered locally', async () => {
    const { game, reliable } = await gameWithPeer();
    const got: unknown[] = [];
    game.on('sharedPayload', (from, payload, channel) => got.push([from, payload, channel]));
    await game.sendReliable('A', 'me', 'c');
    expect(got).toEqual([['A', 'me', 'c']]);
    expect(reliable.sent.length).toBe(0);
    game.stop();
  });

  it('broadcastReliable reaches every peer and the local sender', async () => {
    const { game, reliable } = await gameWithPeer();
    const got: unknown[] = [];
    game.on('sharedPayload', (from, payload) => got.push([from, payload]));
    await game.broadcastReliable({ n: 2 }, 'c');
    expect(JSON.parse(reliable.sent[0] as string).payload).toEqual({ n: 2 });
    expect(got).toEqual([['A', { n: 2 }]]);
    game.stop();
  });

  it('a large payload is split when it exceeds the maximum message size', async () => {
    const { game, reliable } = await gameWithPeer({ flowControl: { maxMessageBytes: 500 } });
    await game.sendReliable('B', 'x'.repeat(3000));
    expect(reliable.sent.length).toBeGreaterThan(6);
    expect(reliable.sent.every((m) => typeof m !== 'string' && m.byteLength <= 500)).toBe(true);
    game.stop();
  });

  it('sendBinary sends raw bytes, from any binary view', async () => {
    const { game, reliable, unreliable } = await gameWithPeer();
    const source = new Uint8Array([10, 20, 30, 40]);
    await game.sendBinary('B', source.buffer, 'bin');
    await game.sendBinary('B', new DataView(source.buffer, 1, 2), 'bin');
    await game.sendBinary('B', source, 'fast', { unreliable: true });
    const first = decodeBinaryFrame(new Uint8Array(reliable.sent[0] as ArrayBuffer))!;
    expect(first.channel).toBe('bin');
    expect(Array.from(first.data)).toEqual([10, 20, 30, 40]);
    expect(Array.from(decodeBinaryFrame(new Uint8Array(reliable.sent[1] as ArrayBuffer))!.data)).toEqual([20, 30]);
    expect(reliable.sent.length).toBe(2);
    expect(decodeBinaryFrame(new Uint8Array(unreliable.sent[unreliable.sent.length - 1] as ArrayBuffer))!.channel).toBe('fast');
    game.stop();
  });

  it('sendBinary to oneself and broadcastBinary deliver a copy locally', async () => {
    const { game, reliable } = await gameWithPeer();
    const got: Array<[string, number[], string | undefined]> = [];
    game.on('binaryPayload', (from, data, channel) => got.push([from, Array.from(new Uint8Array(data)), channel]));
    const source = new Uint8Array([1, 2]);
    await game.sendBinary('A', source, 'self');
    source[0] = 99;
    await game.broadcastBinary(new Uint8Array([7]), 'all');
    expect(got).toEqual([['A', [1, 2], 'self'], ['A', [7], 'all']]);
    expect(reliable.sent.length).toBe(1);
    game.stop();
  });

  it('binaryPayload is emitted for bytes received from a peer', async () => {
    const { game, reliable } = await gameWithPeer();
    const got: Array<[string, number[], string | undefined]> = [];
    game.on('binaryPayload', (from, data, channel) => got.push([from, Array.from(new Uint8Array(data)), channel]));
    reliable.onmessage?.({ data: encodeBinaryFrame('c', new Uint8Array([5, 6])).buffer as ArrayBuffer });
    expect(got).toEqual([['B', [5, 6], 'c']]);
    game.stop();
  });

  it('getSendBacklog reports what is still waiting', async () => {
    const { game, reliable } = await gameWithPeer();
    expect(game.getSendBacklog('B')).toBe(0);
    reliable.bufferedAmount = 2_000_000;
    game.sendBinary('B', new Uint8Array(100)).catch(() => {});
    expect(game.getSendBacklog('B')).toBe(2_000_000 + 104);
    expect(game.getSendBacklog('nobody')).toBe(0);
    game.stop();
  });

  it('the new methods throw after stop()', async () => {
    const { game } = await gameWithPeer();
    game.stop();
    expect(() => game.sendReliable('B', 1)).toThrow('disposed');
    expect(() => game.broadcastReliable(1)).toThrow('disposed');
    expect(() => game.sendBinary('B', new Uint8Array(1))).toThrow('disposed');
    expect(() => game.broadcastBinary(new Uint8Array(1))).toThrow('disposed');
    expect(() => game.getSendBacklog('B')).toThrow('disposed');
  });

  it('exposes transfers, configured from the transfers option and disposed with the library', async () => {
    const { game, reliable } = await gameWithPeer({ transfers: { offerTimeoutMs: 1234 } });
    expect((game.transfers as any).options.offerTimeoutMs).toBe(1234);
    const transfer = game.transfers.send('B', new Uint8Array(10), { id: 'f' });
    expect(reliable.sent.length).toBe(1);
    game.stop();
    await expect(transfer.done).rejects.toThrow('disposed');
    expect(() => game.transfers.send('B', new Uint8Array(1))).toThrow('disposed');
  });
});
