import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { spawn } from 'child_process';
import WebSocket from 'ws';
import { WebSocketSignaling, SIGNALING_DUPLICATE_ID } from '../src/net/WebSocketSignaling';

const PORT = 18801;
const REJECT_PORT = 18802;
const PROBE_MS = 600;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function startServer(port: number, env: Record<string, string> = {}) {
  const proc = spawn('node', ['examples/server/ws-server.mjs'], {
    env: { ...process.env, PORT: String(port), DUPLICATE_PROBE_MS: String(PROBE_MS), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ready = new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => resolve(), 500);
    proc.stdout?.on('data', () => { clearTimeout(t); resolve(); });
    proc.stderr?.on('data', () => {});
    proc.on('error', reject);
  });
  return { proc, ready: ready.then(() => wait(200)) };
}

/** Raw client. `answersPings: false` behaves like a connection that died without closing. */
function connect(port: number, roomId: string, playerId: string, answersPings = true) {
  const ws = new WebSocket(`ws://localhost:${port}`, { autoPong: answersPings });
  const rosters: string[][] = [];
  const errors: Array<{ code: string; roomId?: string }> = [];
  let closed = false;
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.sys === 'roster') rosters.push(msg.roster);
    if (msg.sys === 'error') errors.push({ code: msg.code, roomId: msg.roomId });
  });
  ws.on('close', () => { closed = true; });
  ws.on('error', () => {});
  const ready = new Promise<void>((res) => ws.on('open', () => {
    ws.send(JSON.stringify({ roomId, from: playerId, announce: true, kind: 'register' }));
    res();
  }));
  return { ws, rosters, errors, ready, last: () => rosters[rosters.length - 1], isClosed: () => closed };
}

describe('ws-server: two connections under the same player id', () => {
  let server: ReturnType<typeof startServer>;
  let strict: ReturnType<typeof startServer>;
  const open: WebSocket[] = [];
  const track = <T extends { ws: WebSocket }>(c: T) => { open.push(c.ws); return c; };

  beforeAll(async () => {
    server = startServer(PORT);
    strict = startServer(REJECT_PORT, { REJECT_DUPLICATE_IDS: '1' });
    await Promise.all([server.ready, strict.ready]);
  });
  afterEach(() => { for (const ws of open.splice(0)) try { ws.terminate(); } catch {} });
  afterAll(() => { server.proc.kill(); strict.proc.kill(); });

  it('tells the second live connection that the id is in use, naming the room', async () => {
    const roomId = 'dup-' + Date.now();
    const first = track(connect(PORT, roomId, 'X'));
    await first.ready;
    const other = track(connect(PORT, roomId, 'Y'));
    await other.ready;
    await wait(100);

    const second = track(connect(PORT, roomId, 'X'));
    await second.ready;
    await wait(200);

    expect(second.errors).toEqual([{ code: 'duplicate_id', roomId }]);
    expect(first.errors).toEqual([]);
    expect(other.errors).toEqual([]);
    expect(first.isClosed()).toBe(false);
    // By default the newcomer is still admitted afterwards (older clients keep their behaviour)
    expect(second.isClosed()).toBe(false);
    expect([...second.last()].sort()).toEqual(['X', 'Y']);
    expect([...other.last()].sort()).toEqual(['X', 'Y']);
  });

  it('with REJECT_DUPLICATE_IDS=1, closes the second live connection and leaves the first one alone', async () => {
    const roomId = 'dup-strict-' + Date.now();
    const first = track(connect(REJECT_PORT, roomId, 'X'));
    await first.ready;
    await wait(100);
    const rostersBefore = first.rosters.length;

    const second = track(connect(REJECT_PORT, roomId, 'X'));
    await second.ready;
    await wait(200);

    expect(second.errors).toEqual([{ code: 'duplicate_id', roomId }]);
    expect(second.isClosed()).toBe(true);
    expect(second.rosters).toEqual([]);
    expect(first.isClosed()).toBe(false);
    expect(first.rosters.length).toBe(rostersBefore); // the room never heard of the newcomer

    // The first one still works: a later arrival sees it
    const other = track(connect(REJECT_PORT, roomId, 'Y'));
    await other.ready;
    await wait(100);
    expect([...other.last()].sort()).toEqual(['X', 'Y']);
  });

  it('lets a reconnection take over a connection that no longer answers', async () => {
    const roomId = 'takeover-' + Date.now();
    const dying = track(connect(PORT, roomId, 'X', false)); // open for the server, but silent
    await dying.ready;
    const other = track(connect(PORT, roomId, 'Y'));
    await other.ready;
    await wait(100);
    other.rosters.length = 0;

    const back = track(connect(PORT, roomId, 'X'));
    await back.ready;
    await wait(100);
    // On hold while the old connection is probed: not in the room yet
    expect(back.rosters).toEqual([]);
    expect(back.errors).toEqual([]);

    await wait(PROBE_MS + 200);
    expect(back.errors).toEqual([]);
    expect(dying.isClosed()).toBe(true);
    expect([...back.last()].sort()).toEqual(['X', 'Y']);
    // The others saw the player leave, then come back: they drop the dead connection and reconnect
    expect(other.rosters.map((r) => [...r].sort())).toEqual([['Y'], ['X', 'Y']]);
  });

  it('does not wait when the old connection closes during the check (page reload)', async () => {
    const roomId = 'reload-' + Date.now();
    const old = track(connect(PORT, roomId, 'X', false));
    await old.ready;
    await wait(100);

    const back = track(connect(PORT, roomId, 'X'));
    await back.ready;
    await wait(30);
    old.ws.close();
    await wait(250); // well under the probe delay
    expect(back.errors).toEqual([]);
    expect(back.last()).toEqual(['X']);
  });

  it('ignores what a connection on hold sends, and a newcomer that gives up', async () => {
    const roomId = 'hold-' + Date.now();
    const dying = track(connect(PORT, roomId, 'X', false));
    await dying.ready;
    const other = track(connect(PORT, roomId, 'Y'));
    await other.ready;
    await wait(100);
    const relayed: unknown[] = [];
    other.ws.on('message', (raw) => { const m = JSON.parse(raw.toString()); if (m.kind === 'desc') relayed.push(m); });

    const impatient = track(connect(PORT, roomId, 'X'));
    await impatient.ready;
    impatient.ws.send(JSON.stringify({ roomId, from: 'X', to: 'Y', kind: 'desc', payload: { type: 'offer', sdp: '' } }));
    await wait(50);
    impatient.ws.close();
    await wait(PROBE_MS + 200);
    expect(relayed).toEqual([]);
    // It left before the verdict: the silent connection is not touched on its behalf
    expect(dying.isClosed()).toBe(false);
  });

  it('WebSocketSignaling: the duplicate gets onError("duplicate_id") and stands down, the first keeps signaling', async () => {
    (globalThis as any).WebSocket = WebSocket;
    try {
      const roomId = 'lib-' + Date.now();
      const url = `ws://localhost:${PORT}`;
      const firstErrors: string[] = [];
      const first = new WebSocketSignaling('X', roomId, url, { reconnect: true, onError: (c) => firstErrors.push(c) });
      const firstRosters: string[][] = [];
      first.onRoster((r) => firstRosters.push(r));
      await first.register();
      await wait(100);

      const secondErrors: string[] = [];
      const second = new WebSocketSignaling('X', roomId, url, { reconnect: true, onError: (c) => secondErrors.push(c) });
      const secondRosters: string[][] = [];
      second.onRoster((r) => secondRosters.push(r));
      await second.register();
      await wait(300);

      expect(secondErrors).toEqual([SIGNALING_DUPLICATE_ID]);
      expect(secondRosters).toEqual([]);
      expect(second.ws.readyState).toBeGreaterThanOrEqual(2); // closing or closed
      expect(second.isReconnecting).toBe(false);
      expect(firstErrors).toEqual([]);

      // The first connection still gets the room's life
      const other = track(connect(PORT, roomId, 'Y'));
      await other.ready;
      await wait(100);
      expect([...firstRosters[firstRosters.length - 1]].sort()).toEqual(['X', 'Y']);
      first.close();
      second.close();
    } finally {
      delete (globalThis as any).WebSocket;
    }
  });
});
