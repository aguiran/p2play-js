import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventBus } from '../src/events/EventBus';
import { PeerManager } from '../src/net/PeerManager';
import { installFakeRTC, createMockSignaling } from './helpers/fakes';

const flush = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

describe('PeerManager — capacity while a connection is being established', () => {
  beforeEach(() => { installFakeRTC({ connectOnSetLocalDescription: false }); });

  it('a roster repeated while the only allowed peer is still connecting does not report a full room', async () => {
    const bus = new EventBus();
    const onFull = vi.fn();
    bus.on('maxCapacityReached', onFull);
    const signaling = createMockSignaling('A');
    const pm = new PeerManager(bus, signaling as any, 'json', undefined, undefined, undefined, 2);
    await pm.createOrJoin();
    signaling.__triggerRoster(['A', 'B']);
    await flush();
    expect(pm.getConnectionStatus('B')).toBe('connecting');
    signaling.__triggerRoster(['A', 'B']);
    await flush();
    expect(onFull).not.toHaveBeenCalled();

    // A third player is one too many: that one is reported
    signaling.__triggerRoster(['A', 'B', 'C']);
    await flush();
    expect(onFull).toHaveBeenCalledTimes(1);
    expect(pm.getConnectionStatus('C')).toBe('none');
    pm.dispose();
  });
});
