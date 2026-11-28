import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { P2PGameLibrary } from '../src/game/GameLib';
import { PeerManager } from '../src/net/PeerManager';
import { installFakeRTC, createMockSignaling, FakeDataChannel, FakeRTCPeerConnection } from './helpers/fakes';
import { Room, fakeCanvas, flush } from './helpers/mesh';

const fullStates = (sent: Array<{ to: string; msg: any }>, to?: string) =>
  sent.filter((s) => s.msg.t === 'state_full' && (to === undefined || s.to === to)).map((s) => s.msg);

describe('State authority: a new host does not wipe the shared state', () => {
  let room: Room;
  beforeEach(() => { installFakeRTC(); room = new Room(); });
  afterEach(() => { room.stop(); vi.useRealTimers(); });

  it('a newcomer with the smallest id becomes host and adopts the room state instead of overwriting it', async () => {
    const b = await room.join('B');
    const c = await room.join('C');
    b.game.setStateAndBroadcast('B', [{ path: 'objects.door', value: { id: 'door', kind: 'door', data: { open: true } } }]);
    c.game.updateInventory('C', [{ id: 'key', type: 'item', quantity: 1 }]);
    expect(c.game.getState().objects.door).toBeDefined();

    const a = await room.join('A');

    // A is the host for everyone, and nobody lost anything
    for (const p of [a, b, c]) {
      expect(p.game.getHostId()).toBe('A');
      expect(p.game.getState().objects.door).toEqual({ id: 'door', kind: 'door', data: { open: true } });
      expect(p.game.getState().inventories.C).toEqual([{ id: 'key', type: 'item', quantity: 1 }]);
    }
    // What A sent before holding the state was marked as such, and nobody applied it
    const fromA = fullStates(a.sent);
    expect(fromA.some((m) => m.unsynced === true && Object.keys(m.state.objects).length === 0)).toBe(true);
    // Once it had the state, A realigned everyone with a regular full state
    const regular = fromA.filter((m) => m.unsynced !== true);
    expect(regular.length).toBeGreaterThan(0);
    expect(regular.every((m) => m.state.objects.door !== undefined)).toBe(true);
    // Each holder handed its state over once, whatever the number of unsynced states it got
    expect(fullStates(b.sent, 'A').filter((m) => m.handover === true).length).toBe(1);
    expect(fullStates(c.sent, 'A').filter((m) => m.handover === true).length).toBe(1);
  });

  it('a host that reloads (same id, empty state) gets the state back from the others', async () => {
    const a = await room.join('A');
    const b = await room.join('B');
    a.game.setStateAndBroadcast('A', [{ path: 'objects.score', value: { id: 'score', kind: 'score', data: { n: 7 } } }]);
    expect(b.game.getState().objects.score).toBeDefined();

    await room.leave(a);
    expect(b.game.getHostId()).toBe('B');
    expect(b.game.getState().objects.score).toBeDefined();

    const again = await room.join('A');
    expect(again.game.getHostId()).toBe('A');
    expect(b.game.getHostId()).toBe('A');
    expect(again.game.getState().objects.score).toEqual({ id: 'score', kind: 'score', data: { n: 7 } });
    expect(b.game.getState().objects.score).toEqual({ id: 'score', kind: 'score', data: { n: 7 } });
  });

  it('the first player of a room holds its state: what it sends as host is not marked', async () => {
    const a = await room.join('A');
    a.game.setStateAndBroadcast('A', [{ path: 'objects.flag', value: { id: 'flag', kind: 'flag', data: {} } }]);
    const b = await room.join('B');
    expect(b.game.getState().objects.flag).toBeDefined();
    const fromA = fullStates(a.sent, 'B');
    expect(fromA.length).toBeGreaterThan(0);
    expect(fromA.every((m) => m.unsynced === undefined && m.handover === undefined)).toBe(true);
    // B got the host's state: it holds the room state too and never asked for a handover
    expect(fullStates(b.sent)).toEqual([]);
  });

  it('a host change between players that hold the state needs no handover', async () => {
    const a = await room.join('A');
    const b = await room.join('B');
    const c = await room.join('C');
    a.game.setStateAndBroadcast('A', [{ path: 'objects.o', value: { id: 'o', kind: 'k', data: {} } }]);
    b.sent.length = 0;
    await room.leave(a);
    expect(b.game.getHostId()).toBe('B');
    const fromB = fullStates(b.sent, 'C');
    expect(fromB.length).toBe(1);
    expect(fromB[0].unsynced).toBeUndefined();
    expect(c.game.getState().objects.o).toBeDefined();
  });
});

describe('State authority: unsynced host details', () => {
  beforeEach(() => { installFakeRTC(); });
  afterEach(() => { vi.useRealTimers(); });

  /** "A" enters a room where "B" already is (first roster lists both) and is elected host. */
  async function hostEnteringARoom(options: Record<string, unknown> = {}) {
    const signaling = createMockSignaling('A');
    const game = new P2PGameLibrary({ signaling: signaling as never, pingOverlay: { canvas: fakeCanvas }, ...options });
    await game.start();
    signaling.__triggerRoster(['A', 'B']);
    await flush();
    const pm = (game as unknown as { peers: PeerManager }).peers;
    const rtc = pm.getPeer('B')!.rtc as unknown as FakeRTCPeerConnection;
    const reliable = rtc.getChannel('game-reliable') as FakeDataChannel;
    const sent = () => reliable.sent.filter((s) => typeof s === 'string').map((s) => JSON.parse(s as string));
    const receive = (msg: unknown) => reliable.onmessage?.({ data: JSON.stringify(msg) });
    return { game, signaling, pm, reliable, sent, receive };
  }

  const roomState = (tick = 3) => ({ players: {}, inventories: {}, objects: { chest: { id: 'chest', kind: 'chest', data: { gold: 5 } } }, tick });

  it('marks its full states "unsynced" until a peer hands the room state over', async () => {
    const { game, sent, receive } = await hostEnteringARoom();
    const before = sent().filter((m) => m.t === 'state_full');
    expect(before.length).toBeGreaterThanOrEqual(2); // election broadcast + targeted state on join
    expect(before.every((m) => m.unsynced === true)).toBe(true);

    receive({ t: 'state_full', ts: 1, state: roomState(), handover: true });
    expect(game.getState().objects.chest).toBeDefined();
    const after = sent().filter((m) => m.t === 'state_full').slice(before.length);
    expect(after.length).toBe(1);
    expect(after[0].unsynced).toBeUndefined();
    expect(after[0].state.objects.chest).toBeDefined();
    game.stop();
  });

  it('ignores a handover that arrives once it holds the state', async () => {
    const { game, sent, receive } = await hostEnteringARoom();
    receive({ t: 'state_full', ts: 1, state: roomState(), handover: true });
    game.setStateAndBroadcast('A', [{ path: 'objects.chest.data.gold', value: 9 }]);
    const count = sent().length;
    // A second holder answers late, with the state as it was before our change
    receive({ t: 'state_full', ts: 2, state: roomState(), handover: true });
    expect((game.getState().objects.chest.data as any).gold).toBe(9);
    expect(sent().length).toBe(count);
    game.stop();
  });

  it('treats its own state as the room state when nobody hands one over in time', async () => {
    vi.useFakeTimers();
    const { game, sent } = await (async () => {
      const p = hostEnteringARoom({ timing: { stateHandoverTimeoutMs: 500 } });
      await vi.advanceTimersByTimeAsync(20);
      return p;
    })();
    const before = sent().filter((m) => m.t === 'state_full').length;
    await vi.advanceTimersByTimeAsync(400);
    expect(sent().filter((m) => m.t === 'state_full').length).toBe(before);
    await vi.advanceTimersByTimeAsync(200);
    const all = sent().filter((m) => m.t === 'state_full');
    expect(all.length).toBe(before + 1);
    expect(all.at(-1).unsynced).toBeUndefined();
    // From then on it answers unsynced hosts like any holder
    game.stop();
  });

  it('a regular full state from a peer (older version, explicit broadcast) is applied and ends the wait', async () => {
    vi.useFakeTimers();
    const p = hostEnteringARoom({ timing: { stateHandoverTimeoutMs: 500 } });
    await vi.advanceTimersByTimeAsync(20);
    const { game, sent, receive } = await p;
    receive({ t: 'state_full', ts: 1, state: roomState() });
    expect(game.getState().objects.chest).toBeDefined();
    const count = sent().filter((m) => m.t === 'state_full').length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent().filter((m) => m.t === 'state_full').length).toBe(count); // no timeout broadcast on top
    game.stop();
  });

  it('stops waiting when another player takes the host role', async () => {
    vi.useFakeTimers();
    const signaling = createMockSignaling('B');
    const game = new P2PGameLibrary({ signaling: signaling as never, pingOverlay: { canvas: fakeCanvas }, timing: { stateHandoverTimeoutMs: 500 } });
    await game.start();
    signaling.__triggerRoster(['B', 'C']);
    await vi.advanceTimersByTimeAsync(20);
    expect(game.getHostId()).toBe('B');
    // A smaller id connects: B is no longer host
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await vi.advanceTimersByTimeAsync(20);
    expect(game.getHostId()).toBe('A');
    const pm = (game as unknown as { peers: PeerManager }).peers;
    const toC = (pm.getPeer('C')!.rtc as unknown as FakeRTCPeerConnection).getChannel('game-reliable') as FakeDataChannel;
    const count = toC.sent.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(toC.sent.length).toBe(count);
    game.stop();
  });

  it('applies the unsynced state of a host when it holds nothing better, without becoming a holder', async () => {
    // B enters a room at the same time as host A: neither holds the room state
    const signaling = createMockSignaling('B');
    const game = new P2PGameLibrary({ signaling: signaling as never, pingOverlay: { canvas: fakeCanvas } });
    await game.start();
    signaling.__triggerRoster(['A', 'B']);
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await flush();
    const pm = (game as unknown as { peers: PeerManager }).peers;
    const rtc = pm.getPeer('A')!.rtc as unknown as FakeRTCPeerConnection;
    const reliable = rtc.createDataChannel('game-reliable');
    rtc.ondatachannel?.({ channel: reliable });
    const receive = (msg: unknown) => reliable.onmessage?.({ data: JSON.stringify(msg) });

    receive({ t: 'state_full', ts: 1, state: roomState(1), unsynced: true });
    expect(game.getState().objects.chest).toBeDefined(); // applied, as before
    expect(reliable.sent.length).toBe(0);                // nothing to hand over

    // A second unsynced state is applied too: B still holds nothing authoritative
    receive({ t: 'state_full', ts: 2, state: { ...roomState(2), objects: {} }, unsynced: true });
    expect(game.getState().objects.chest).toBeUndefined();

    // The host's regular state makes B a holder: from now on it keeps its state and hands it over
    receive({ t: 'state_full', ts: 3, state: roomState(3) });
    receive({ t: 'state_full', ts: 4, state: { ...roomState(4), objects: {} }, unsynced: true });
    expect(game.getState().objects.chest).toBeDefined();
    const answers = reliable.sent.map((s) => JSON.parse(s as string));
    expect(answers.length).toBe(1);
    expect(answers[0]).toMatchObject({ t: 'state_full', from: 'B', handover: true });
    expect(answers[0].state.objects.chest).toBeDefined();
    game.stop();
  });

  it('keeps a more advanced state and hands it over, even when it is not sure to hold the room state', async () => {
    // B was first, but the room still listed a player who was gone: it could not know it was alone
    const signaling = createMockSignaling('B');
    const game = new P2PGameLibrary({ signaling: signaling as never, pingOverlay: { canvas: fakeCanvas } });
    await game.start();
    signaling.__triggerRoster(['B', 'ghost']);
    game.setStateAndBroadcast('B', [{ path: 'objects.built', value: { id: 'built', kind: 'k', data: {} } }]);

    // A newcomer with a smaller id is elected and announces its empty state
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await flush();
    const pm = (game as unknown as { peers: PeerManager }).peers;
    const rtc = pm.getPeer('A')!.rtc as unknown as FakeRTCPeerConnection;
    const reliable = rtc.createDataChannel('game-reliable');
    rtc.ondatachannel?.({ channel: reliable });
    reliable.onmessage?.({ data: JSON.stringify({ t: 'state_full', ts: 1, state: { players: {}, inventories: {}, objects: {}, tick: 0 }, unsynced: true }) });
    reliable.onmessage?.({ data: JSON.stringify({ t: 'state_full', ts: 2, state: { players: {}, inventories: {}, objects: {} }, unsynced: true }) });

    expect(game.getState().objects.built).toBeDefined();
    const answers = reliable.sent.map((s) => JSON.parse(s as string)).filter((m) => m.t === 'state_full');
    expect(answers.length).toBe(1);
    expect(answers[0].handover).toBe(true);
    expect(answers[0].state.objects.built).toBeDefined();
    game.stop();
  });

  it('malformed full states change nothing', async () => {
    const { game, sent, receive } = await hostEnteringARoom();
    const count = sent().length;
    receive({ t: 'state_full', ts: 1, state: null, handover: true });
    receive({ t: 'state_full', state: roomState() });
    expect(game.getState().objects).toEqual({});
    expect(sent().length).toBe(count);
    game.stop();
  });

  it('after a signaling reconnection the state must be confirmed again', async () => {
    let onDisconnect: (() => void) | undefined;
    const signaling = Object.assign(createMockSignaling('A'), {
      setReconnectCallbacks: (down: () => void) => { onDisconnect = down; },
    });
    const game = new P2PGameLibrary({ signaling: signaling as never, pingOverlay: { canvas: fakeCanvas } });
    await game.start();
    signaling.__triggerRoster(['A']); // alone: holds the state
    game.setStateAndBroadcast('A', [{ path: 'objects.mine', value: { id: 'mine', kind: 'k', data: {} } }]);

    onDisconnect!();
    // Back in a room where B now is: A is elected host but must not impose what it kept
    signaling.__triggerRoster(['A', 'B']);
    await flush();
    const pm = (game as unknown as { peers: PeerManager }).peers;
    const reliable = (pm.getPeer('B')!.rtc as unknown as FakeRTCPeerConnection).getChannel('game-reliable') as FakeDataChannel;
    const states = reliable.sent.map((s) => JSON.parse(s as string)).filter((m) => m.t === 'state_full');
    expect(states.length).toBeGreaterThan(0);
    expect(states.every((m) => m.unsynced === true)).toBe(true);
    game.stop();
  });
});
