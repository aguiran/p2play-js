import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'child_process';
import { request } from 'http';
import { networkInterfaces } from 'os';

const PORT = 18830;

/** Raw path, sent as is: `fetch` would normalize it. */
const get = (path: string, host = '127.0.0.1') => new Promise<number>((resolve, reject) => {
  const req = request({ host, port: PORT, path, timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode!); });
  req.on('error', reject);
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.end();
});

describe('example static server', () => {
  let server: ReturnType<typeof spawn>;

  beforeAll(async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(PORT) };
    delete env.HOST;
    server = spawn('node', ['examples/server/http-server.cjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise<void>((resolve, reject) => {
      server.stdout?.on('data', () => resolve());
      server.on('error', reject);
      setTimeout(() => resolve(), 2000);
    });
  });
  afterAll(() => { server?.kill(); });

  it('serves the project files', async () => {
    expect(await get('/package.json')).toBe(200);
    expect(await get('/examples/basic/index.html')).toBe(200);
  });

  it('never serves hidden files, however they are asked for', async () => {
    for (const path of ['/.git/HEAD', '/.git/config', '/.gitignore', '/%2egit/HEAD', '/examples/../.git/HEAD', '//.git/HEAD', '/examples%2f..%2f.git/HEAD']) {
      expect([path, await get(path)]).toEqual([path, 404]);
    }
  });

  it('is not reachable from the network by default', async () => {
    const address = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
    if (!address) return; // no network on this machine: nothing to check
    await expect(get('/package.json', address)).rejects.toThrow();
  });
});
