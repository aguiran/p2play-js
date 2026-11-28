import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { P2PGameLibrary } from '../src/game/GameLib';
import { installFakeRTC, createMockSignaling } from './helpers/fakes';
import { fakeCanvas } from './helpers/mesh';

describe('P2PGameLibrary without a canvas (Node, workers)', () => {
  beforeEach(() => { installFakeRTC(); });
  afterEach(() => { delete (globalThis as any).document; vi.restoreAllMocks(); });

  it('can be built, started, ticked and stopped without DOM nor canvas', async () => {
    expect(typeof document).toBe('undefined');
    const signaling = createMockSignaling('A');
    const game = new P2PGameLibrary({ signaling: signaling as never });
    await game.start();
    signaling.__triggerRoster(['A']);
    game.announcePresence('A', { x: 1, y: 2 });
    expect(() => game.tick()).not.toThrow();
    expect(() => game.setPingOverlayEnabled(true)).not.toThrow();
    expect(() => game.setPingOverlayEnabled(false)).not.toThrow();
    expect(() => game.stop()).not.toThrow();
  });

  it('asking for the overlay without anything to draw on is not an error, only a debug note', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const quiet = new P2PGameLibrary({ signaling: createMockSignaling('A') as never, pingOverlay: { enabled: true } });
    expect(debug).not.toHaveBeenCalled();
    quiet.stop();
    const game = new P2PGameLibrary({ signaling: createMockSignaling('A') as never, pingOverlay: { enabled: true }, debug: { enabled: true } });
    expect(debug).toHaveBeenCalledWith('[p2play] ping overlay disabled: no canvas and no DOM');
    game.stop();
  });

  it('still uses a supplied canvas, and creates its own when a DOM is there', () => {
    const withCanvas = new P2PGameLibrary({ signaling: createMockSignaling('A') as never, pingOverlay: { canvas: fakeCanvas } });
    expect((withCanvas as any).overlay).toBeDefined();
    withCanvas.stop();

    const created: unknown[] = [];
    (globalThis as any).document = {
      createElement: () => { const c = { ...fakeCanvas, style: {} }; created.push(c); return c; },
      body: { appendChild: () => {} },
    };
    const inPage = new P2PGameLibrary({ signaling: createMockSignaling('A') as never });
    expect(created.length).toBe(1); // as before: the overlay canvas exists from the start in a page
    inPage.stop();
  });

  it('creates the overlay on demand when the page appears after construction', () => {
    const game = new P2PGameLibrary({ signaling: createMockSignaling('A') as never });
    expect((game as any).overlay).toBeUndefined();
    (globalThis as any).document = { createElement: () => ({ ...fakeCanvas, style: {} }), body: { appendChild: () => {} } };
    game.setPingOverlayEnabled(true);
    expect((game as any).overlay).toBeDefined();
    game.stop();
  });
});
