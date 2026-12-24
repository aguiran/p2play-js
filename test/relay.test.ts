import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { installFakeRTC, FakeDataChannel, FakeRTCPeerConnection } from './helpers/fakes';
import { Room, Player, flush } from './helpers/mesh';
import { encodeRelayFrame, exactBuffer, FRAME_RELAY_DELIVER } from '../src/net/frames';
import type { ConnectionState, GameLibOptions } from '../src/types';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DELAY_MS = 100;
const RELAY: Partial<GameLibOptions> = { relay: { enabled: true, delayMs: DELAY_MS } };
/** Long enough for the relay to be in place, when a test expects that it is not. */
const PAST_DELAY_MS = 250;

/** Wait until `a` reaches `b` through a relay (and the other way round). */
async function relayed(a: Player, b: Player) {
  const deadline = Date.now() + 3000;
  while (a.game.getPeerConnectionStatus(b.id) !== 'relayed' || b.game.getPeerConnectionStatus(a.id) !== 'relayed') {
    if (Date.now() > deadline) throw new Error(`no relay between ${a.id} and ${b.id}`);
    await wait(10);
  }
}

/** Events of a player, recorded from the moment it is in the room. */
function record(player: Player) {
  const log = { joins: [] as string[], leaves: [] as string[], hosts: [] as string[], payloads: [] as Array<{ from: string; payload: unknown; channel?: string }> };
  player.game.on('peerJoin', (id) => log.joins.push(id));
  player.game.on('peerLeave', (id) => log.leaves.push(id));
  player.game.on('hostChange', (id) => log.hosts.push(id));
  player.game.on('sharedPayload', (from, payload, channel) => log.payloads.push({ from, payload, channel }));
  return log;
}

describe('Relay through a common peer', () => {
  // Read by every fake connection when it is created: lets a test decide which pairs connect
  const rtc = { connectOnSetLocalDescription: true };
  let room: Room;

  beforeEach(() => { rtc.connectOnSetLocalDescription = true; installFakeRTC(rtc); room = new Room(); });
  afterEach(() => { room.stop(); });

  /** A and B never manage to connect to each other; both are connected to C. */
  async function brokenTriangle(options: { a?: Partial<GameLibOptions>; b?: Partial<GameLibOptions>; c?: Partial<GameLibOptions> } = {}) {
    rtc.connectOnSetLocalDescription = false;
    const a = await room.join('A', options.a ?? RELAY);
    const b = await room.join('B', options.b ?? RELAY);
    rtc.connectOnSetLocalDescription = true;
    const c = await room.join('C', options.c ?? RELAY);
    return { a, b, c };
  }

  /** The direct connection between A and B finally comes up. */
  async function connectDirectly(a: Player, b: Player) {
    const rtcA = a.pm.getPeer('B')!.rtc as unknown as FakeRTCPeerConnection;
    const rtcB = (b.pm as unknown as { pendingResponders: Map<string, { rtc: FakeRTCPeerConnection }> }).pendingResponders.get('A')!.rtc;
    for (const side of [rtcA, rtcB]) {
      side.connectionState = 'connected';
      side.onconnectionstatechange?.();
    }
    await room.roster(); // wires the channels of the new pair
  }

  it('without the option, two players that cannot connect do not see each other', async () => {
    const { a, b, c } = await brokenTriangle({ a: {}, b: {}, c: {} });
    await wait(PAST_DELAY_MS);
    expect(a.game.getPeerIds()).toEqual(['C']);
    expect(b.game.getPeerIds()).toEqual(['C']);
    expect(c.game.getPeerIds().sort()).toEqual(['A', 'B']);
    expect(a.game.getPeerConnectionStatus('B')).toBe('connecting');
  });

  it('two players without a direct connection join each other through the common peer', async () => {
    const { a, b, c } = await brokenTriangle();
    const logA = record(a);
    const logB = record(b);
    expect(a.game.getPeerIds()).toEqual(['C']); // not before the delay

    await relayed(a, b);
    expect(logA.joins).toEqual(['B']);
    expect(logB.joins).toEqual(['A']);
    expect(a.game.getPeerIds().sort()).toEqual(['B', 'C']);
    expect(b.game.getPeerIds().sort()).toEqual(['A', 'C']);
    expect(a.game.getPeerConnectionStatus('B')).toBe('relayed');
    expect(b.game.getPeerConnectionStatus('A')).toBe('relayed');
    expect(a.game.getPeerConnectionStatus('C')).toBe('connected');
    expect(c.game.getPeerIds().sort()).toEqual(['A', 'B']);
  });

  it('everyone elects the same host, relayed players included', async () => {
    const { a, b, c } = await brokenTriangle();
    // Until the relay is in place, B only knows C and takes itself for the host
    expect(b.game.getHostId()).toBe('B');
    const logB = record(b);
    await relayed(a, b);
    for (const p of [a, b, c]) expect(p.game.getHostId()).toBe('A');
    // hostChange comes before the peerJoin of the relayed player, as for a direct one
    expect(logB.hosts).toEqual(['A']);
  });

  it('moves, payloads and state reach a relayed player, in both directions', async () => {
    const { a, b } = await brokenTriangle();
    const logA = record(a);
    const logB = record(b);
    await relayed(a, b);

    a.game.broadcastMove('A', { x: 4, y: 2 });
    b.game.broadcastMove('B', { x: 7, y: 9 }, { x: 1, y: 0 });
    expect(b.game.getState().players.A.position).toEqual({ x: 4, y: 2 });
    expect(a.game.getState().players.B.position).toEqual({ x: 7, y: 9 });

    a.game.sendPayload('A', 'B', { hello: 'b' }, 'chat');
    b.game.broadcastPayload('B', { hello: 'all' });
    expect(logB.payloads).toContainEqual({ from: 'A', payload: { hello: 'b' }, channel: 'chat' });
    expect(logA.payloads).toContainEqual({ from: 'B', payload: { hello: 'all' }, channel: undefined });

    b.game.setStateAndBroadcast('B', [{ path: 'objects.door', value: { id: 'door', kind: 'door', data: { open: true } } }]);
    expect(a.game.getState().objects.door).toEqual({ id: 'door', kind: 'door', data: { open: true } });
  });

  it('the host sends the room state to a player it only reaches through a relay', async () => {
    rtc.connectOnSetLocalDescription = false;
    const a = await room.join('A', RELAY);
    a.game.setStateAndBroadcast('A', [{ path: 'objects.score', value: { id: 'score', kind: 'score', data: { n: 3 } } }]);
    const b = await room.join('B', RELAY);
    rtc.connectOnSetLocalDescription = true;
    await room.join('C', RELAY);
    await relayed(a, b);
    await flush();
    expect(b.game.getHostId()).toBe('A');
    expect(b.game.getState().objects.score).toEqual({ id: 'score', kind: 'score', data: { n: 3 } });
  });

  it('queued sends, binary messages and transfers go through the relay', async () => {
    const flow = { ...RELAY, flowControl: { maxMessageBytes: 600 } };
    const { a, b } = await brokenTriangle({ a: flow, b: flow, c: flow });
    const logB = record(b);
    const binary: Array<{ from: string; bytes: number[]; channel?: string }> = [];
    b.game.on('binaryPayload', (from, data, channel) => binary.push({ from, bytes: [...new Uint8Array(data)], channel }));
    const received: Array<{ peerId: string; data?: Uint8Array }> = [];
    b.game.transfers.on('complete', (t) => { if (t.direction === 'receive') received.push(t); });
    await relayed(a, b);

    // Larger than one message: split towards the relay, reassembled there, split again towards B
    const big = 'x'.repeat(5000);
    await a.game.sendReliable('B', { big });
    await a.game.sendBinary('B', new Uint8Array([1, 2, 3]), 'tiles');
    await a.game.broadcastBinary(new Uint8Array([9]), 'tiles', { unreliable: true });
    const data = new Uint8Array(4000).map((_, i) => i & 255);
    await a.game.transfers.send('B', data, { id: 'map' }).done;
    await flush();

    expect(logB.payloads).toContainEqual({ from: 'A', payload: { big }, channel: undefined });
    expect(binary).toEqual([{ from: 'A', bytes: [1, 2, 3], channel: 'tiles' }, { from: 'A', bytes: [9], channel: 'tiles' }]);
    expect(received.length).toBe(1);
    expect(received[0].peerId).toBe('A');
    expect([...received[0].data!]).toEqual([...data]);
  });

  it('measures the ping of a relayed player', async () => {
    const fast = { ...RELAY, timing: { pingIntervalMs: 15 } };
    const { a, b } = await brokenTriangle({ a: fast, b: fast, c: fast });
    const pinged = new Set<string>();
    a.game.on('ping', (id) => pinged.add(id));
    await relayed(a, b);
    await wait(100);
    expect([...pinged].sort()).toEqual(['B', 'C']);
  });

  it('the direct connection takes over without the player leaving and joining again', async () => {
    const { a, b, c } = await brokenTriangle();
    await relayed(a, b);
    const logA = record(a);
    const logB = record(b);
    const states: ConnectionState[] = [];
    a.game.on('connectionState', (s) => states.push(s));
    const relayedByC = () => c.sent.length;

    await connectDirectly(a, b);
    expect(a.game.getPeerConnectionStatus('B')).toBe('connected');
    expect(b.game.getPeerConnectionStatus('A')).toBe('connected');
    expect(logA.joins).toEqual([]);
    expect(logA.leaves).toEqual([]);
    expect(logB.joins).toEqual([]);
    expect(states.at(-1)).toMatchObject({ status: 'connected', relayed: [] });

    const before = relayedByC();
    a.game.sendPayload('A', 'B', 'direct now');
    expect(logB.payloads).toEqual([{ from: 'A', payload: 'direct now', channel: undefined }]);
    expect(a.sent.at(-1)).toMatchObject({ to: 'B', msg: { t: 'payload', payload: 'direct now' } });
    expect(relayedByC()).toBe(before);
  });

  it('a relayed player leaves when the common peer leaves', async () => {
    const { a, b, c } = await brokenTriangle();
    await relayed(a, b);
    const logA = record(a);
    await room.leave(c);
    expect(logA.leaves.sort()).toEqual(['B', 'C']);
    expect(a.game.getPeerIds()).toEqual([]);
    expect(a.game.getPeerConnectionStatus('B')).toBe('connecting');
    expect(b.game.getPeerIds()).toEqual([]);
  });

  it('a relayed player leaves when it leaves the room', async () => {
    const { a, b } = await brokenTriangle();
    await relayed(a, b);
    const logA = record(a);
    await room.leave(b);
    expect(logA.leaves).toEqual(['B']);
    expect(a.game.getPeerIds()).toEqual(['C']);
  });

  it('a player that did not enable the option is neither relayed nor used as a relay', async () => {
    const { a, b } = await brokenTriangle({ b: {} });
    await wait(PAST_DELAY_MS);
    expect(a.game.getPeerIds()).toEqual(['C']);
    expect(b.game.getPeerIds()).toEqual(['C']);
    room.stop();

    room = new Room();
    const second = await brokenTriangle({ c: {} });
    await wait(PAST_DELAY_MS);
    expect(second.a.game.getPeerIds()).toEqual(['C']);
    expect(second.b.game.getPeerIds()).toEqual(['C']);
  });

  it('a relayed player counts in maxPlayers', async () => {
    // A accepts one other player and C holds that slot: A makes no offer to B
    const a = await room.join('A', { ...RELAY, maxPlayers: 2 });
    const c = await room.join('C', RELAY);
    const b = await room.join('B', RELAY);
    const logA = record(a);
    await wait(PAST_DELAY_MS);
    expect(c.game.getPeerIds().sort()).toEqual(['A', 'B']);
    expect(a.game.getPeerIds()).toEqual(['C']);
    expect(a.game.getPeerConnectionStatus('B')).toBe('none');
    // B, which has room, tries the relay: A does not let it in that way either
    b.game.sendPayload('B', 'A', 'let me in');
    expect(logA.joins).toEqual([]);
    expect(logA.payloads).toEqual([]);
  });

  it('reports relayed players in the connection state', async () => {
    const { a, b } = await brokenTriangle();
    const states: ConnectionState[] = [];
    a.game.on('connectionState', (s) => states.push(s));
    expect(a.game.getConnectionState()).toMatchObject({ status: 'connected', peers: ['C'], relayed: [], pending: ['B'] });
    await relayed(a, b);
    expect(states.at(-1)).toMatchObject({ status: 'connected', relayed: ['B'], pending: [] });
    expect(states.at(-1)!.peers.sort()).toEqual(['B', 'C']);
  });

  describe('what a relay cannot do', () => {
    const payloadFrom = (source: string) => exactBuffer(encodeRelayFrame(FRAME_RELAY_DELIVER, source, JSON.stringify({ t: 'payload', from: source, ts: 1, payload: 'forged' })));
    const inject = (to: Player, via: string, data: ArrayBuffer) => (to.pm.getPeer(via)!.dcReliable as unknown as FakeDataChannel).onmessage?.({ data });

    it('speak for a player we are directly connected to', async () => {
      const a = await room.join('A', RELAY);
      await room.join('B', RELAY);
      await room.join('C', RELAY);
      await wait(PAST_DELAY_MS);
      const logA = record(a);
      inject(a, 'C', payloadFrom('B'));
      expect(logA.payloads).toEqual([]);
    });

    it('speak for a player who is not in the room, or for ourselves', async () => {
      const { a, b } = await brokenTriangle();
      await relayed(a, b);
      const logA = record(a);
      inject(a, 'C', payloadFrom('Z'));
      inject(a, 'C', payloadFrom('A'));
      inject(a, 'C', payloadFrom('__proto__'));
      expect(logA.payloads).toEqual([]);
      expect(logA.joins).toEqual([]);
      // What really comes from the relayed player still gets through
      inject(a, 'C', payloadFrom('B'));
      expect(logA.payloads).toEqual([{ from: 'B', payload: 'forged', channel: undefined }]);
    });

    it('wrap a relayed message in another one', async () => {
      const { a, b } = await brokenTriangle();
      await relayed(a, b);
      const logA = record(a);
      const nested = encodeRelayFrame(FRAME_RELAY_DELIVER, 'B', encodeRelayFrame(FRAME_RELAY_DELIVER, 'B', JSON.stringify({ t: 'payload', from: 'B', ts: 1, payload: 'nested' })));
      inject(a, 'C', exactBuffer(nested));
      expect(logA.payloads).toEqual([]);
    });

    it('be made to relay by a peer that does not enable the option', async () => {
      const { a, b } = await brokenTriangle({ c: {} });
      const logB = record(b);
      const request = encodeRelayFrame(5, 'B', JSON.stringify({ t: 'payload', from: 'A', ts: 1, payload: 'please forward' }));
      (a.pm.getPeer('C')!.dcReliable as unknown as FakeDataChannel).send(exactBuffer(request));
      await flush();
      expect(logB.payloads).toEqual([]);
    });
  });

  it('a player heard through a relay is joined at once, without waiting for the delay', async () => {
    const slow = { relay: { enabled: true, delayMs: 60_000 } };
    const { a, b } = await brokenTriangle({ a: RELAY, b: slow, c: RELAY });
    const logB = record(b);
    await wait(PAST_DELAY_MS);
    expect(a.game.getPeerIds().sort()).toEqual(['B', 'C']);
    // B would have waited a minute; A's first message through the relay (the host's state) settled it
    expect(logB.joins).toEqual(['A']);
    expect(b.game.getPeerConnectionStatus('A')).toBe('relayed');
    a.game.sendPayload('A', 'B', 'hi');
    expect(logB.payloads).toEqual([{ from: 'A', payload: 'hi', channel: undefined }]);
  });
});
