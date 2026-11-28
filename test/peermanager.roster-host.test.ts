import { describe, it, expect, beforeEach } from 'vitest';
import { EventBus } from '../src/events/EventBus';
import { PeerManager } from '../src/net/PeerManager';
import { installFakeRTC, createMockSignaling } from './helpers/fakes';

const flush = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

describe('PeerManager host election when peers leave through the roster', () => {
  beforeEach(() => { installFakeRTC(); });

  async function joinRoom(localId: string, others: string[]) {
    const bus = new EventBus();
    const events: string[] = [];
    bus.on('hostChange', (id: string) => events.push(`host:${id}`));
    bus.on('peerLeave', (id: string) => events.push(`leave:${id}`));
    const signaling = createMockSignaling(localId);
    const pm = new PeerManager(bus, signaling as any);
    await pm.createOrJoin();
    // Smaller ids offer to us; we answer and the fake connects immediately
    for (const other of others) signaling.__triggerDesc({ type: 'offer', sdp: '' }, other);
    await flush();
    return { pm, signaling, events };
  }

  it('re-elects a host when the host disappears from the roster', async () => {
    const { pm, signaling, events } = await joinRoom('C', ['A', 'B']);
    expect(pm.getHostId()).toBe('A');
    events.length = 0;

    signaling.__triggerRoster(['B', 'C']);

    expect(pm.getHostId()).toBe('B');
    expect(events).toEqual(['leave:A', 'host:B']);
    pm.dispose();
  });

  it('becomes host itself when every other peer left through the roster', async () => {
    const { pm, signaling, events } = await joinRoom('C', ['A']);
    expect(pm.getHostId()).toBe('A');
    events.length = 0;

    signaling.__triggerRoster(['C']);

    expect(pm.getHostId()).toBe('C');
    expect(events).toEqual(['leave:A', 'host:C']);
    pm.dispose();
  });

  it('does not announce a host again when a non-host peer leaves', async () => {
    const { pm, signaling, events } = await joinRoom('C', ['A', 'B']);
    events.length = 0;

    signaling.__triggerRoster(['A', 'C']);

    expect(pm.getHostId()).toBe('A');
    expect(events).toEqual(['leave:B']);
    pm.dispose();
  });

  it('announces the host again when it comes back after leaving through the roster', async () => {
    const { pm, signaling, events } = await joinRoom('C', ['A']);
    signaling.__triggerRoster(['C']);
    events.length = 0;

    signaling.__triggerRoster(['A', 'C']);
    signaling.__triggerDesc({ type: 'offer', sdp: '' }, 'A');
    await flush();

    expect(pm.getHostId()).toBe('A');
    expect(events).toEqual(['host:A']);
    pm.dispose();
  });
});
