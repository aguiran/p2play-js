import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'child_process';
import WebSocket from 'ws';

const PORT = 18795;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function connect(roomId: string, playerId: string) {
  const ws = new WebSocket(`ws://localhost:${PORT}`);
  const rosters: string[][] = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.sys === 'roster') rosters.push(msg.roster);
  });
  const ready = new Promise<void>((res) => ws.on('open', () => {
    ws.send(JSON.stringify({ roomId, from: playerId, announce: true, kind: 'register' }));
    res();
  }));
  return { ws, rosters, ready, last: () => rosters[rosters.length - 1] };
}

describe('ws-server roster with several sockets under the same player id', () => {
  let serverProcess: ReturnType<typeof spawn>;

  beforeAll(async () => {
    serverProcess = spawn('node', ['examples/server/ws-server.mjs'], {
      env: { ...process.env, PORT: String(PORT) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => resolve(), 500);
      serverProcess.stdout?.on('data', () => { clearTimeout(t); resolve(); });
      serverProcess.stderr?.on('data', () => {});
      serverProcess.on('error', reject);
    });
    await wait(200);
  });

  afterAll(() => { serverProcess?.kill(); });

  it('keeps a player in the roster while one of its sockets is still connected', async () => {
    const roomId = 'roster-test-' + Date.now();
    // Same player twice: a reload that registers before the old socket is closed, or two tabs
    const first = connect(roomId, 'X');
    await first.ready;
    await wait(100);
    const second = connect(roomId, 'X');
    await second.ready;
    const other = connect(roomId, 'Y');
    await other.ready;
    await wait(150);
    expect([...other.last()].sort()).toEqual(['X', 'Y']);

    first.ws.close();
    await wait(150);

    // X is still there through its second socket: it must not vanish from the roster
    expect([...other.last()].sort()).toEqual(['X', 'Y']);
    expect([...second.last()].sort()).toEqual(['X', 'Y']);

    // A later arrival still gets the full list
    const third = connect(roomId, 'Z');
    await third.ready;
    await wait(150);
    expect([...third.last()].sort()).toEqual(['X', 'Y', 'Z']);

    // Once its last socket closes, the player leaves the roster
    second.ws.close();
    await wait(150);
    expect([...other.last()].sort()).toEqual(['Y', 'Z']);

    other.ws.close();
    third.ws.close();
  });
});
