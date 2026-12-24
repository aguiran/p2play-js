import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { spawn } from 'child_process';
import { createHmac } from 'crypto';
import WebSocket from 'ws';

const PORT = 18820;
const ENFORCE_PORT = 18821;
const TOKEN_PORT = 18822;
const SECRET = 'hardening-secret';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function startServer(port: number, env: Record<string, string> = {}) {
  const proc = spawn('node', ['examples/server/ws-server.mjs'], {
    env: { ...process.env, PORT: String(port), DUPLICATE_PROBE_MS: '300', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ready = new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => resolve(), 1000);
    proc.stdout?.on('data', () => { clearTimeout(t); resolve(); });
    proc.stderr?.on('data', () => {});
    proc.on('error', reject);
  });
  return { proc, ready };
}

function signJWT(payload: Record<string, unknown>) {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.${createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`;
}

describe('ws-server: what a client cannot do to the others', () => {
  const servers = [startServer(PORT), startServer(ENFORCE_PORT, { ENFORCE_SESSION_IDENTITY: '1', REJECT_DUPLICATE_IDS: '1' }),
    startServer(TOKEN_PORT, { ENFORCE_SESSION_IDENTITY: '1', REQUIRE_ROOM_TOKEN: '1', ROOM_TOKEN_SECRET: SECRET })];
  const opened: WebSocket[] = [];
  let roomCount = 0;
  const newRoom = () => `hard-${Date.now()}-${++roomCount}`;

  beforeAll(async () => { await Promise.all(servers.map((s) => s.ready)); });
  afterEach(() => { for (const ws of opened.splice(0)) try { ws.terminate(); } catch {} });
  afterAll(() => { for (const s of servers) s.proc.kill(); });

  async function connect(port: number) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    opened.push(ws);
    const seen: any[] = [];
    let closed: number | undefined;
    ws.on('message', (raw) => seen.push(JSON.parse(raw.toString())));
    ws.on('close', (code) => { closed = code; });
    ws.on('error', () => {});
    await new Promise<void>((res) => ws.on('open', () => res()));
    return {
      send: (msg: unknown) => ws.send(JSON.stringify(msg)),
      raw: ws,
      seen,
      rosters: () => seen.filter((m) => m.sys === 'roster').map((m) => m.roster as string[]),
      closed: () => closed,
    };
  }

  async function register(port: number, roomId: string, from: string, extra: Record<string, unknown> = {}) {
    const client = await connect(port);
    client.send({ roomId, from, announce: true, kind: 'register', ...extra });
    await wait(80);
    return client;
  }

  it('speak in the name of the server: rosters and errors come from it alone', async () => {
    const roomId = newRoom();
    const alice = await register(PORT, roomId, 'Alice');
    const mallory = await register(PORT, roomId, 'Mallory');
    const before = alice.rosters().length;
    mallory.send({ roomId, from: 'Mallory', kind: 'desc', sys: 'roster', roster: ['Mallory'] });
    mallory.send({ roomId, from: 'Mallory', to: 'Alice', kind: 'desc', sys: 'error', code: 'duplicate_id' });
    await wait(120);
    expect(alice.rosters().length).toBe(before);
    expect(alice.seen.filter((m) => m.sys === 'error')).toEqual([]);
    // The messages themselves went through, as what they are: messages of a player
    expect(alice.seen.filter((m) => m.from === 'Mallory' && m.kind === 'desc').length).toBe(2);
  });

  it('with ENFORCE_SESSION_IDENTITY, send messages without having announced itself', async () => {
    const roomId = newRoom();
    const bob = await register(ENFORCE_PORT, roomId, 'Bob');
    await register(ENFORCE_PORT, roomId, 'Victim');
    const ghost = await connect(ENFORCE_PORT);
    ghost.send({ roomId, from: 'Victim', to: 'Bob', kind: 'desc', announce: false, payload: { type: 'offer', sdp: 'x' } });
    ghost.send({ roomId, from: 'Victim', to: 'Bob', kind: 'desc', announce: true, payload: { type: 'offer', sdp: 'x' } });
    await wait(120);
    expect(bob.seen.filter((m) => m.kind === 'desc')).toEqual([]);
  });

  it('take an identity in a room by entering another room under it', async () => {
    const roomId = newRoom();
    const bob = await register(ENFORCE_PORT, roomId, 'Bob');
    const victim = await register(ENFORCE_PORT, roomId, 'Victim');
    const mallory = await register(ENFORCE_PORT, roomId, 'Mallory');
    mallory.send({ roomId: newRoom(), from: 'Victim', announce: true, kind: 'register' });
    await wait(80);

    bob.send({ roomId, from: 'Bob', to: 'Victim', kind: 'desc', payload: 'for the victim only' });
    mallory.send({ roomId, from: 'Victim', to: 'Bob', kind: 'desc', payload: 'hello' });
    await wait(120);
    expect(victim.seen.some((m) => m.payload === 'for the victim only')).toBe(true);
    expect(mallory.seen.some((m) => m.payload === 'for the victim only')).toBe(false);
    expect(bob.seen.filter((m) => m.payload === 'hello').map((m) => m.from)).toEqual(['Mallory']);

    // It leaves the room under the id it entered with
    mallory.raw.close();
    await wait(120);
    expect(bob.rosters().at(-1)!.sort()).toEqual(['Bob', 'Victim']);
  });

  it('with a token that names nobody, take an id without announcing it', async () => {
    const roomId = newRoom();
    const roomToken = signJWT({ roomId, exp: Math.floor(Date.now() / 1000) + 60 });
    const bob = await register(TOKEN_PORT, roomId, 'Bob', { roomToken });
    const ghost = await connect(TOKEN_PORT);
    ghost.send({ roomId, from: 'Victim', to: 'Bob', kind: 'desc', announce: false, payload: 'hello', roomToken });
    await wait(120);
    expect(bob.seen.some((m) => m.payload === 'hello')).toBe(false);
  });

  it('send huge messages: its connection is closed, the server and the others go on', async () => {
    const roomId = newRoom();
    const alice = await register(PORT, roomId, 'Alice');
    const mallory = await register(PORT, roomId, 'Mallory');
    // An ordinary description still goes through, a large one included
    mallory.send({ roomId, from: 'Mallory', to: 'Alice', kind: 'desc', payload: 'x'.repeat(100_000) });
    await wait(80);
    expect(alice.seen.some((m) => m.kind === 'desc')).toBe(true);

    mallory.send({ roomId, from: 'Mallory', kind: 'desc', payload: 'x'.repeat(400_000) });
    await wait(200);
    expect(mallory.closed()).toBe(1009);
    expect(alice.closed()).toBeUndefined();
    expect(alice.rosters().at(-1)).toEqual(['Alice']);
    const carol = await register(PORT, roomId, 'Carol');
    expect(carol.rosters().at(-1)!.sort()).toEqual(['Alice', 'Carol']);
  });

  it('stop the server with a room id that is not a name', async () => {
    const mallory = await connect(PORT);
    mallory.send({ roomId: { toString: 1 }, from: 'Mallory', announce: true, kind: 'register' });
    await wait(120);
    const roomId = newRoom();
    const alice = await register(PORT, roomId, 'Alice');
    expect(alice.rosters().at(-1)).toEqual(['Alice']);
  });
});
