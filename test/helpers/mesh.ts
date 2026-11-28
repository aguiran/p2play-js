import { P2PGameLibrary } from '../../src/game/GameLib';
import { PeerManager } from '../../src/net/PeerManager';
import type { GameLibOptions } from '../../src/types';
import { createMockSignaling, FakeDataChannel, FakeRTCPeerConnection, linkMockSignalings } from './fakes';

export const fakeCanvas = {
  width: 220, height: 120, style: {}, parentNode: null, remove() {},
  getContext: () => ({ clearRect: () => {}, fillText: () => {}, strokeRect: () => {}, beginPath: () => {}, moveTo: () => {}, lineTo: () => {}, stroke: () => {} }),
} as unknown as HTMLCanvasElement;

export const flush = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

export interface Player {
  id: string;
  game: P2PGameLibrary;
  pm: PeerManager;
  signaling: ReturnType<typeof createMockSignaling>;
  /** Parsed JSON messages this player handed to its reliable channels, by destination */
  sent: Array<{ to: string; msg: any }>;
}

/**
 * A room of P2PGameLibrary instances over fake RTCPeerConnections (requires installFakeRTC()
 * with its default options: connections come up as soon as they are negotiated). Signaling is
 * relayed between the players, and the DataChannels of each pair deliver to each other.
 */
export class Room {
  readonly players: Player[] = [];
  private wired = new Set<string>();

  /** A player enters the room: everyone gets the roster and the mesh is completed. */
  async join(id: string, options: Partial<GameLibOptions> = {}): Promise<Player> {
    const signaling = createMockSignaling(id);
    const game = new P2PGameLibrary({ signaling: signaling as never, pingOverlay: { canvas: fakeCanvas }, maxPlayers: 8, ...options });
    const pm = (game as unknown as { peers: PeerManager }).peers;
    const player: Player = { id, game, pm, signaling, sent: [] };
    await game.start();
    this.players.push(player);
    linkMockSignalings(this.players.map((p) => p.signaling));
    await this.roster();
    return player;
  }

  /** A player leaves: the others get the new roster. */
  async leave(player: Player): Promise<void> {
    this.players.splice(this.players.indexOf(player), 1);
    for (const key of [...this.wired]) if (key.split('\n').includes(player.id)) this.wired.delete(key);
    player.game.stop();
    await this.roster();
  }

  /** Send the roster to everyone, as the signaling server does, and let connections settle. */
  async roster(): Promise<void> {
    const ids = this.players.map((p) => p.id);
    for (const p of [...this.players]) p.signaling.__triggerRoster(ids);
    await flush();
    for (const a of this.players) for (const b of this.players) if (a.id < b.id) this.wire(a, b);
    await flush();
  }

  stop(): void {
    for (const p of this.players) p.game.stop();
  }

  private wire(initiator: Player, responder: Player): void {
    const key = `${initiator.id}\n${responder.id}`;
    const infoI = initiator.pm.getPeer(responder.id);
    const infoR = responder.pm.getPeer(initiator.id);
    if (this.wired.has(key) || !infoI || !infoR) return;
    this.wired.add(key);
    const rtcI = infoI.rtc as unknown as FakeRTCPeerConnection;
    const rtcR = infoR.rtc as unknown as FakeRTCPeerConnection;
    for (const label of ['game-reliable', 'game-unreliable']) {
      const dcI = rtcI.getChannel(label)!;
      const dcR = rtcR.createDataChannel(label);
      const record = (from: Player, to: Player, data: string | ArrayBuffer) => {
        if (label === 'game-reliable' && typeof data === 'string') from.sent.push({ to: to.id, msg: JSON.parse(data) });
      };
      const early = [...dcI.sent];
      dcI.send = (data) => { dcI.sent.push(data); record(initiator, responder, data); dcR.onmessage?.({ data }); };
      dcR.send = (data) => { dcR.sent.push(data); record(responder, initiator, data); dcI.onmessage?.({ data }); };
      rtcR.ondatachannel?.({ channel: dcR });
      // What the initiator sent before the responder had the channel is delivered now, in order
      for (const data of early) { record(initiator, responder, data); dcR.onmessage?.({ data }); }
      // The responder's own early messages were waiting in its outbox for the channel to open
      (dcR as FakeDataChannel).onopen?.();
    }
  }
}
