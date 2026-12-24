import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'child_process';
import WebSocket from 'ws';
import { createHmac } from 'crypto';

const PORT = 18810;
const SECRET = 'leak-test-secret';

function signJWT(payload: Record<string, unknown>, secret: string) {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${sig}`;
}

const open = (ws: WebSocket) => new Promise<void>((res) => ws.on('open', () => res()));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('ws-server — room tokens stay between a client and the server', () => {
  let serverProcess: ReturnType<typeof spawn>;

  beforeAll(async () => {
    serverProcess = spawn('node', ['examples/server/ws-server.mjs'], {
      env: { ...process.env, REQUIRE_ROOM_TOKEN: '1', ROOM_TOKEN_SECRET: SECRET, PORT: String(PORT) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolve) => {
      serverProcess.stdout?.on('data', () => resolve());
      serverProcess.stderr?.on('data', () => {});
      setTimeout(() => resolve(), 500);
    });
    await wait(200);
  });

  afterAll(() => { serverProcess?.kill(); });

  it('the token of a registering player is not relayed to the other players of the room', async () => {
    const url = `ws://localhost:${PORT}`;
    const roomId = 'leak-' + Date.now();
    const exp = Math.floor(Date.now() / 1000) + 60;
    const tokenA = signJWT({ sub: 'Alice', roomId, exp }, SECRET);
    const tokenB = signJWT({ sub: 'Bob', roomId, exp }, SECRET);

    const bob = new WebSocket(url);
    await open(bob);
    const seenByBob: string[] = [];
    bob.on('message', (raw) => seenByBob.push(raw.toString()));
    bob.send(JSON.stringify({ roomId, from: 'Bob', announce: true, kind: 'register', roomToken: tokenB }));
    await wait(150);

    const alice = new WebSocket(url);
    await open(alice);
    alice.send(JSON.stringify({ roomId, from: 'Alice', announce: true, kind: 'register', roomToken: tokenA }));
    // A later message that (wrongly) still carries the token must not leak it either
    await wait(100);
    alice.send(JSON.stringify({ roomId, from: 'Alice', to: 'Bob', kind: 'desc', payload: { type: 'offer', sdp: 'x' }, roomToken: tokenA }));
    await wait(200);

    // Bob did hear about Alice (roster, relayed offer)...
    expect(seenByBob.some((raw) => JSON.parse(raw).sys === 'roster' && JSON.parse(raw).roster.includes('Alice'))).toBe(true);
    expect(seenByBob.some((raw) => JSON.parse(raw).kind === 'desc')).toBe(true);
    // ...but never saw her credential
    expect(seenByBob.some((raw) => raw.includes(tokenA))).toBe(false);
    expect(seenByBob.some((raw) => raw.includes('roomToken'))).toBe(false);

    alice.close();
    bob.close();
  });

  it('a token with a wrong signature is refused, a valid one accepted', async () => {
    const url = `ws://localhost:${PORT}`;
    const roomId = 'sig-' + Date.now();
    const exp = Math.floor(Date.now() / 1000) + 60;
    const good = signJWT({ sub: 'Carol', roomId, exp }, SECRET);
    const forged = signJWT({ sub: 'Carol', roomId, exp }, 'another-secret');

    const bad = new WebSocket(url);
    await open(bad);
    const badSeen: string[] = [];
    bad.on('message', (raw) => badSeen.push(raw.toString()));
    bad.send(JSON.stringify({ roomId, from: 'Carol', announce: true, kind: 'register', roomToken: forged }));
    await wait(150);
    expect(badSeen.some((raw) => JSON.parse(raw).code === 'auth_required')).toBe(true);

    const ok = new WebSocket(url);
    await open(ok);
    const okSeen: string[] = [];
    ok.on('message', (raw) => okSeen.push(raw.toString()));
    ok.send(JSON.stringify({ roomId, from: 'Carol', announce: true, kind: 'register', roomToken: good }));
    await wait(150);
    expect(okSeen.some((raw) => JSON.parse(raw).sys === 'roster')).toBe(true);
    ok.close();
  });
});
