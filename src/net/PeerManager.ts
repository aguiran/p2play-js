import { EventBus } from "../events/EventBus.js";
import { BACKPRESSURE_THRESHOLD_BYTES, CONNECT_TIMEOUT_MS, ICE_BUFFER_PER_PLAYER, ICE_BUFFER_UNKNOWN_PLAYERS, ICE_CANDIDATE_MAX_CHARS, MAX_MESSAGE_BYTES, MAX_REASSEMBLED_BYTES, OFFER_RETRY_DELAY_MS, PENDING_OFFER_TIMEOUT_MS, PING_INTERVAL_MS, QUEUE_POLL_INTERVAL_MS, RELAY_DELAY_MS, RELAY_HANDOVER_GRACE_MS, RELAY_MAX_LINKS, RELAY_MESSAGE_COST_BYTES, RELAY_WINDOW_BYTES, RELIABLE_HIGH_WATER_MARK_BYTES, RELIABLE_LOW_WATER_MARK_BYTES } from "../defaults.js";
import { BackpressureOptions, BackpressureStrategy, DebugOptions, FlowControlOptions, NetMessage, NetMessageMeta, PeerConnectionStatus, PlayerId, PeerTimingOptions, RelayOptions, SendDebugInfo, SendOptions, SerializationStrategy, SignalingStatus } from "../types.js";
import { createSerializer, Serializer } from "./serialization.js";
import { ReliableSendQueue, SendLane } from "./ReliableSendQueue.js";
import { isSafePlayerId } from "./netMessageGuards.js";
import { byteLengthOf, decodeBinaryFrame, decodeFragment, decodeRelayAck, decodeRelayFrame, decodeRelayLinks, decodeText, encodeBinaryFrame, encodeRelayAck, encodeRelayFrame, encodeRelayLinks, exactBuffer, fragmentMessage, frameKind, isFrame, relayOverheadBytes, toArrayBuffer, FRAME_BINARY, FRAME_FRAGMENT, FRAME_RELAY_ACK, FRAME_RELAY_DELIVER, FRAME_RELAY_LINKS, FRAME_RELAY_SEND, RELAY_FLAG_BULK, RELAY_FLAG_HANDOVER } from "./frames.js";

export interface SignalingAdapter {
  // Minimal adapter interface to exchange SDP and ICE via any channel (WS, REST, etc.)
  localId: PlayerId;
  roomId?: string;
  register(): Promise<void>;
  announce(localDescription: RTCSessionDescriptionInit, to?: PlayerId): Promise<void>;
  onRemoteDescription(cb: (desc: RTCSessionDescriptionInit, from: PlayerId) => void): void;
  onIceCandidate(cb: (candidate: RTCIceCandidateInit, from: PlayerId) => void): void;
  onRoster(cb: (roster: PlayerId[]) => void): void;
  sendIceCandidate(candidate: RTCIceCandidateInit, to?: PlayerId): Promise<void>;
  close?(): void;
  /**
   * Optional: report the state of the link to the signaling server ("connecting", "open",
   * "reconnecting", "closed") and the error code that explains it, at once with the current
   * state, then on every change. Feeds the `connectionState` event. Without it, the link is
   * taken as open once `register()` has resolved.
   */
  onStateChange?(cb: (state: SignalingStatus, reason?: string) => void): void;
}

export interface PeerInfo {
  id: PlayerId;
  rtc: RTCPeerConnection;
  dcUnreliable?: RTCDataChannel;
  dcReliable?: RTCDataChannel;
  pingMs: number;
  lastPongTs?: number;
  joined?: boolean;
  outboxUnreliable?: Array<string | ArrayBuffer>;
  outboxReliable?: Array<string | ArrayBuffer>;
  /** A renegotiation offer from us is in flight (voice, etc.) */
  negotiating?: boolean;
  /** A renegotiation was requested while another was in flight; replayed once back to stable */
  needsRenegotiation?: boolean;
  /** Flow-controlled queue of the reliable channel (created on first use) */
  sendQueue?: ReliableSendQueue;
  /** Large incoming messages being reassembled, by message id */
  fragments?: Map<number, { count: number; isText: boolean; parts: Uint8Array[]; bytes: number }>;
  /** Next message id for outgoing fragmented messages */
  nextFragmentId?: number;
  /** Relay: what this peer asked us to pass on and that still waits here, by lane and target */
  forwarding?: Map<string, number>;
}

/** A player reached through a common peer, for lack of a direct connection (`relay` option). */
interface RelayedPeer {
  id: PlayerId;
  /** The directly connected peer that passes the messages on */
  via: PlayerId;
  pingMs: number;
  lastPongTs?: number;
  /** The peer that last passed a message of that player on to us (its own choice of relay) */
  heardVia?: PlayerId;
  /** That player announced that nothing more of it comes through the relay: its direct connection is up */
  handoverSeen?: boolean;
  /** Our reliable messages for that player */
  lanes: Record<SendLane, RelayLane>;
}

/**
 * One lane of reliable messages towards a relayed player. Our own link only tells how fast the
 * relay receives, not how fast it can pass on: what the relay has not confirmed yet is limited,
 * and the rest waits here rather than in the memory of the relay.
 */
interface RelayLane {
  /** Handed to the relay, not passed on yet (see `relayCost`) */
  unconfirmed: number;
  waiting: RelayedSend[];
}

interface RelayedSend {
  payload: string | ArrayBuffer | Uint8Array;
  /** Sent with `send()` / `broadcast()`: without `flowControl.reliable`, it does not use the send queue once direct */
  plain: boolean;
  resolve: () => void;
  reject: (error: Error) => void;
}

/** What a relayed message counts for, at the sender and at the relay alike. */
const relayCost = (frameBytes: number) => frameBytes + RELAY_MESSAGE_COST_BYTES;

const newRelayedPeer = (id: PlayerId, via: PlayerId): RelayedPeer => ({
  id, via, pingMs: 0, lanes: { normal: { unconfirmed: 0, waiting: [] }, bulk: { unconfirmed: 0, waiting: [] } },
});

/** A message passed on by a common peer, for a player that is not admitted as relayed yet. */
interface EarlyDelivery {
  via: PlayerId;
  delivery: NonNullable<ReturnType<typeof decodeRelayFrame>>;
  cost: number;
}

/** Direct reliable messages of a player, kept until what it sent through the relay has all arrived. */
interface PendingHandover {
  info: PeerInfo;
  /** The relay the end-of-stream mark is expected from */
  via: PlayerId;
  held: Array<string | ArrayBuffer>;
  heldBytes: number;
  timer: ReturnType<typeof setTimeout>;
}

/** The message a list of fragment frames was cut from (see `fragmentMessage`); undefined when they are not fragments. */
function joinFragments(parts: Array<string | ArrayBuffer>): string | Uint8Array | undefined {
  const pieces: Uint8Array[] = [];
  let isText = false;
  let total = 0;
  for (const part of parts) {
    const fragment = typeof part === "string" ? null : decodeFragment(new Uint8Array(part));
    if (!fragment) return undefined;
    isText = fragment.isText;
    pieces.push(fragment.part);
    total += fragment.part.byteLength;
  }
  const whole = new Uint8Array(total);
  let offset = 0;
  for (const piece of pieces) {
    whole.set(piece, offset);
    offset += piece.byteLength;
  }
  return isText ? decodeText(whole) : whole;
}

/** Handler for a binary frame kind (body starts after the 2-byte frame prefix is included in `frame`). */
export type FrameHandler = (from: PlayerId, frame: Uint8Array) => void;

/**
 * Hooks used by the voice layer (or any media layer) to participate in SDP
 * renegotiation on already-connected peers. All hooks are optional so the
 * voice module stays tree-shakeable.
 */
export interface MediaNegotiationHooks {
  /**
   * Called after a renegotiation offer has been applied (setRemoteDescription done)
   * and before the answer is created, so transceivers/tracks can be configured.
   */
  onRemoteOfferApplied?: (peerId: PlayerId, rtc: RTCPeerConnection) => void | Promise<void>;
  /**
   * Called whenever a renegotiation completes (signalingState back to "stable"), on both offerer
   * and answerer sides. `another` is true when a renegotiation requested meanwhile is about to
   * start: what was asked for after this one began is not negotiated yet.
   */
  onNegotiationSettled?: (peerId: PlayerId, another?: boolean) => void;
  /** Remote media track received. */
  onTrack?: (peerId: PlayerId, ev: RTCTrackEvent) => void;
}

const UNRELIABLE_TYPES: ReadonlySet<string> = new Set(["move", "ping", "pong"]);

/** Session id of an SDP: second field of its origin line, `o=<username> <sess-id> <sess-version> ...`. */
function sdpSessionId(sdp: string | undefined): string | undefined {
  return sdp ? /^o=\S+ (\S+) /m.exec(sdp)?.[1] : undefined;
}

export class PeerManager {
  private peers: Map<PlayerId, PeerInfo> = new Map();
  private bus: EventBus;
  private signaling: SignalingAdapter;
  private pingIntervalId?: ReturnType<typeof setInterval>;
  private localId: PlayerId;
  private pendingInitiators: Map<PlayerId, PeerInfo> = new Map();
  /** Answering side: connections created from a remote offer that are not connected yet. */
  private pendingResponders: Map<PlayerId, PeerInfo> = new Map();
  private pendingTimeouts: Map<PlayerId, ReturnType<typeof setTimeout>> = new Map();
  /** Deadline for a negotiated connection (answer exchanged) to actually reach "connected". */
  private connectTimeouts: Map<PlayerId, ReturnType<typeof setTimeout>> = new Map();
  /** Scheduled re-offers towards roster peers whose connection attempt was dropped. */
  private retryTimers: Map<PlayerId, ReturnType<typeof setTimeout>> = new Map();
  /** Last roster received from signaling: the peers we are expected to be connected to. */
  private lastRoster: Set<PlayerId> = new Set();
  private bufferedRemoteIce: Map<PlayerId, RTCIceCandidateInit[]> = new Map();
  private hostId?: PlayerId;
  private hostConfirmedWithPeers = false;
  private serializer: Serializer;
  private customIceServers?: RTCIceServer[];
  private debug: DebugOptions = {};
  private serializationStrategy: SerializationStrategy = "json";
  private backpressure: Required<BackpressureOptions> = { strategy: "coalesce-moves", thresholdBytes: BACKPRESSURE_THRESHOLD_BYTES };
  private maxPlayers?: number;
  private readonly pendingOfferTimeoutMs: number;
  private readonly pingIntervalMs: number;
  private readonly connectTimeoutMs: number;
  private readonly offerRetryDelayMs: number;
  private disposed = false;
  private mediaHooks: MediaNegotiationHooks = {};
  private readonly flowControl: Required<FlowControlOptions>;
  private frameHandlers: Map<number, FrameHandler> = new Map();
  private readonly relayEnabled: boolean;
  private readonly relayDelayMs: number;
  /** Players reached through a common peer. Never holds a player whose direct connection is established. */
  private relayed: Map<PlayerId, RelayedPeer> = new Map();
  /** For each directly connected peer that relays: the players it is connected to and relays for. */
  private links: Map<PlayerId, Set<PlayerId>> = new Map();
  /** Roster players without an established direct connection, and since when (`performance.now()`). */
  private missingSince: Map<PlayerId, number> = new Map();
  /** When the direct connection of a player came up (with the `relay` option only). */
  private directSince: Map<PlayerId, number> = new Map();
  /** Players whose direct connection just took over from a relay, while their relayed messages finish arriving. */
  private handovers: Map<PlayerId, PendingHandover> = new Map();
  /** Reliable messages a common peer passed on for a player whose direct connection may still come up. */
  private earlyRelayed: Map<PlayerId, EarlyDelivery[]> = new Map();
  private relayTimer: ReturnType<typeof setTimeout> | undefined;
  /** Last list of links sent to everyone (JSON), to send it again only when it changes. */
  private advertisedLinks = "";
  /** Relayed moves held back by backpressure, by target: the next one replaces them ("coalesce-moves"). */
  private heldRelayedMoves: WeakMap<ArrayBuffer, PlayerId> = new WeakMap();
  private reachabilityListener: (() => void) | undefined;

constructor(bus: EventBus, signaling: SignalingAdapter, serializationStrategy: SerializationStrategy = "json", iceServers?: RTCIceServer[], debug?: DebugOptions, backpressure?: BackpressureOptions, maxPlayers?: number, timing?: PeerTimingOptions, flowControl?: FlowControlOptions, relay?: RelayOptions) {
    this.bus = bus;
    this.signaling = signaling;
    this.localId = signaling.localId;
    this.serializer = createSerializer(serializationStrategy);
  if (iceServers) this.customIceServers = iceServers;
  this.debug = debug ?? {};
  this.serializationStrategy = serializationStrategy;
  if (backpressure) this.backpressure = { strategy: backpressure.strategy ?? "coalesce-moves", thresholdBytes: backpressure.thresholdBytes ?? BACKPRESSURE_THRESHOLD_BYTES };
  this.maxPlayers = maxPlayers;
  this.pendingOfferTimeoutMs = timing?.pendingOfferTimeoutMs ?? PENDING_OFFER_TIMEOUT_MS;
  this.pingIntervalMs = timing?.pingIntervalMs ?? PING_INTERVAL_MS;
  this.connectTimeoutMs = timing?.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  this.offerRetryDelayMs = timing?.offerRetryDelayMs ?? OFFER_RETRY_DELAY_MS;
  this.flowControl = {
    reliable: flowControl?.reliable ?? false,
    highWaterMarkBytes: flowControl?.highWaterMarkBytes ?? RELIABLE_HIGH_WATER_MARK_BYTES,
    lowWaterMarkBytes: flowControl?.lowWaterMarkBytes ?? RELIABLE_LOW_WATER_MARK_BYTES,
    maxMessageBytes: flowControl?.maxMessageBytes ?? MAX_MESSAGE_BYTES,
    maxReassembledBytes: flowControl?.maxReassembledBytes ?? MAX_REASSEMBLED_BYTES,
  };
  this.relayEnabled = relay?.enabled === true;
  this.relayDelayMs = Math.max(0, relay?.delayMs ?? RELAY_DELAY_MS);
  }

  /** Peers with a connection (established or answered and still connecting), plus the relayed ones. */
  getPeerIds(): PlayerId[] {
    const ids = Array.from(this.peers.keys());
    for (const id of this.relayed.keys()) if (!this.peers.has(id)) ids.push(id);
    return ids;
  }

  /**
   * Peers that are reachable: connection established, or relayed by a common peer (the ones
   * announced by `peerJoin` and not gone since).
   */
  getConnectedPeerIds(): PlayerId[] {
    const ids = [...this.peers.values()].filter((info) => info.joined).map((info) => info.id);
    for (const id of this.relayed.keys()) ids.push(id);
    return ids;
  }

  /** Reachable peers whose messages go through a common peer. */
  getRelayedPeerIds(): PlayerId[] {
    return [...this.relayed.keys()];
  }

  /** True when messages can be addressed to this player: it has a connection (even still connecting) or a relay. */
  hasPeer(id: PlayerId): boolean {
    return this.peers.has(id) || this.relayed.has(id);
  }

  /** Called when a reachable peer switches from relayed to direct, which no `peerJoin` announces. */
  setReachabilityListener(listener: (() => void) | undefined): void {
    this.reachabilityListener = listener;
  }

  /** Last roster received from the signaling server. */
  getRoster(): PlayerId[] {
    return [...this.lastRoster];
  }

  getConnectionStatus(id: PlayerId): PeerConnectionStatus {
    if (this.relayed.has(id)) return "relayed";
    const info = this.currentConnection(id);
    if (!info) return "none";
    return info.joined ? "connected" : "connecting";
  }

  setMediaNegotiationHooks(hooks: MediaNegotiationHooks): void {
    this.mediaHooks = hooks;
  }

  getPeer(id: PlayerId): PeerInfo | undefined {
    return this.peers.get(id);
  }

  async createOrJoin(): Promise<void> {
    // Register presence and subscribe to roster updates for deterministic full-mesh
    await this.signaling.register();
    this.electHost();

    this.signaling.onRoster((roster) => {
      if (this.disposed) return;
      const rosterSet = new Set(roster);
      this.lastRoster = rosterSet;
      // Forget timers of peers no longer in roster
      for (const pid of [...this.connectTimeouts.keys()]) {
        if (!rosterSet.has(pid)) this.clearConnectTimeout(pid);
      }
      for (const [pid, t] of [...this.retryTimers.entries()]) {
        if (!rosterSet.has(pid)) { clearTimeout(t); this.retryTimers.delete(pid); }
      }
      // Remove peers no longer in roster
      let removedPeers = false;
      const gone: PlayerId[] = [];
      for (const [pid, info] of [...this.peers.entries()]) {
        if (!rosterSet.has(pid)) {
          try { info.rtc.close(); } catch {}
          this.peers.delete(pid);
          this.releaseQueues(info);
          this.links.delete(pid);
          this.directSince.delete(pid);
          this.dropHandover(pid);
          removedPeers = true;
          if (info.joined) gone.push(pid);
        }
      }
      // Relayed players who left, or whose relay just did, are forgotten before anything is
      // announced: every event below then describes players that are really reachable.
      for (const pid of [...this.relayed.keys()]) {
        if (!rosterSet.has(pid)) { this.forgetRelayed(pid); gone.push(pid); }
      }
      for (const pid of [...this.bufferedRemoteIce.keys()]) {
        if (!rosterSet.has(pid)) this.bufferedRemoteIce.delete(pid);
      }
      if (removedPeers) gone.push(...this.dropOrphanedRelays());
      for (const pid of gone) this.bus.emit("peerLeave", pid);
      // Closing a connection locally fires no connectionstatechange: re-elect here,
      // otherwise a host that left through the roster would stay host forever.
      if (removedPeers || gone.length) this.electHost();
      // Cleanup pendingInitiators no longer in roster
      for (const [targetId, info] of [...this.pendingInitiators.entries()]) {
        if (!rosterSet.has(targetId)) {
          const t = this.pendingTimeouts.get(targetId);
          if (t !== undefined) { clearTimeout(t); this.pendingTimeouts.delete(targetId); }
          try { info.rtc.close(); } catch {}
          this.pendingInitiators.delete(targetId);
        }
      }
      // Cleanup answering-side connections of peers no longer in roster
      for (const [fromId, info] of [...this.pendingResponders.entries()]) {
        if (!rosterSet.has(fromId)) {
          try { info.rtc.close(); } catch {}
          this.pendingResponders.delete(fromId);
        }
      }
      // Initiate or re-initiate towards peers present in roster but missing or inactive
      for (const pid of roster) {
        if (pid === this.localId) continue;
        // Ids that cannot be used as state keys are never connected to (see isSafePlayerId)
        if (!isSafePlayerId(pid)) continue;
        // Connected, or an attempt is already under way: that peer holds its slot, nothing to do
        if (this.currentConnection(pid)) continue;
        // Capacity check: do not initiate beyond max remote peers allowed (a relayed player already holds its slot)
        if (this.getInUseRemoteSlots(pid) >= this.getMaxRemotePeers()) {
          if (this.maxPlayers) this.bus.emit("maxCapacityReached", this.maxPlayers);
          continue;
        }
        // Deterministic initiation: only smaller id (same order as host election) initiates towards bigger id
        if (this.comparePlayerIds(this.localId, pid) < 0) {
          this.createOfferTo(pid).catch(() => {});
        }
      }
      if (removedPeers) this.advertiseLinks();
      this.updateRelays();
      this.bus.emit("roster", [...roster]);
    });
    const onDescription = async (desc: RTCSessionDescriptionInit, from: PlayerId): Promise<void> => {
      if (this.disposed) return;
      if (from === this.localId) return; // ignore own
      if (!isSafePlayerId(from) || !desc || typeof desc !== "object") return;
      let info = this.peers.get(from);
      if (desc.type === "answer") {
        const pending = this.pendingInitiators.get(from);
        if (!info && pending) {
          info = pending;
          const t = this.pendingTimeouts.get(from);
          if (t !== undefined) { clearTimeout(t); this.pendingTimeouts.delete(from); }
          this.pendingInitiators.delete(from);
          this.peers.set(from, info);
          // Answered, but not connected yet: ICE may still never complete
          this.startConnectTimeout(info);
          this.electHost();
        }
        if (!info) return; // stray answer
        if (info.rtc.signalingState !== "have-local-offer") return;
        await info.rtc.setRemoteDescription(desc);
        // Candidates received before the answer can only be applied once the remote description is set
        this.flushBufferedIce(from, info);
        if (info.negotiating) this.settleNegotiation(info);
      } else if (desc.type === "offer") {
        // Renegotiation path (voice, etc.): offer on an already-connected peer.
        // Must run before the capacity check, which would otherwise reject
        // renegotiation offers from existing peers when the room is full.
        if (info?.rtc.connectionState === "connected") {
          if (!this.isNewSessionOffer(info, desc)) {
            await this.handleRenegotiationOffer(info, desc, from);
            return;
          }
          // The peer started over (page reload, new instance under the same id) and we have
          // not noticed yet that its previous connection is dead: applying this offer to the
          // old RTCPeerConnection could never work. Replace the connection instead of waiting
          // for the old one to time out.
          if (this.debug.enabled) console.debug("[p2play] connection replaced by a new session:", from);
          this.dropReplacedConnection(info);
          info = undefined;
        }
        // Capacity check: ignore offers if at capacity (a pending attempt from the same peer is about to be replaced, so it does not count)
        const replacedSlots = !info && (this.pendingResponders.has(from) || this.relayed.has(from)) ? 1 : 0;
        if (this.getInUseRemoteSlots() - replacedSlots >= this.getMaxRemotePeers()) {
          if (this.maxPlayers) this.bus.emit("maxCapacityReached", this.maxPlayers);
          return;
        }
        if (info?.rtc.connectionState === "connecting") return;
        if (!info) {
          // A new offer supersedes a previous attempt from the same peer that never connected
          const previous = this.pendingResponders.get(from);
          if (previous) this.discardAttempt(previous);
          info = await this.createPeer(from, false);
          // Track the connection right away: it only enters `peers` once connected, and the
          // ICE candidates trickled by the offerer in the meantime must reach it.
          this.pendingResponders.set(from, info);
          this.startConnectTimeout(info);
          this.electHost();
        }
        if (info.rtc.signalingState !== "stable") return;
        await info.rtc.setRemoteDescription(desc);
        this.flushBufferedIce(from, info);
        const answer = await info.rtc.createAnswer();
        await info.rtc.setLocalDescription(answer);
        await this.signaling.announce(answer, from);
      }
    };
    // A description that cannot be applied (malformed SDP from a peer, signaling gone while
    // answering) only concerns that attempt, which its timeout drops: it must not surface as
    // an unhandled rejection, which stops a Node process.
    this.signaling.onRemoteDescription((desc, from) => onDescription(desc, from).catch((error) => {
      if (this.debug.enabled) console.debug(`[p2play] description from ${from} dropped:`, error);
    }));

    this.signaling.onIceCandidate(async (candidate, from) => {
      if (this.disposed) return;
      if (from === this.localId) return; // ignore own
      // The connection may not be in `peers` yet: offers awaiting an answer and
      // answering-side connections not connected yet must receive candidates too.
      const info = this.peers.get(from) ?? this.pendingResponders.get(from) ?? this.pendingInitiators.get(from);
      if (info) {
        if (!info.rtc.remoteDescription) {
          // buffer until we have remote description
          this.bufferRemoteIce(from, candidate);
        } else {
          await this.safeAddIceCandidate(info, candidate);
        }
      } else {
        // buffer until peer is known
        this.bufferRemoteIce(from, candidate);
      }
    });

    // No global offer; per-target offers will be created based on roster

    this.startPingLoop();
  }

  private async createPeer(id: PlayerId, isInitiator: boolean): Promise<PeerInfo> {
    const rtc = this.createRTCPeerConnection();
    const info: PeerInfo = { id, rtc, pingMs: 0 };
    this.wirePeer(info, isInitiator);
    return info;
  }

  private wirePeer(info: PeerInfo, isInitiator: boolean) {
    const { rtc } = info;
    rtc.onicecandidate = (ev) => {
      if (!ev.candidate) return;
      // Signaling may be down: a candidate that cannot be sent is lost, not an unhandled rejection
      try {
        Promise.resolve(this.signaling.sendIceCandidate(ev.candidate.toJSON(), info.id)).catch(() => {});
      } catch {}
    };
    rtc.ontrack = (ev) => {
      if (this.disposed) return;
      try { this.mediaHooks.onTrack?.(info.id, ev); } catch {}
    };
    rtc.onconnectionstatechange = () => {
      if (this.disposed) return;
      if (rtc.connectionState === "connected") {
        const current = this.currentConnection(info.id);
        if (current && current !== info) {
          if (current.joined) {
            // Stale event: a newer connection to this peer is already established
            try { rtc.close(); } catch {}
            return;
          }
          // This connection recovered before the newer attempt completed: keep it, drop the attempt
          this.discardAttempt(current);
        }
        // avoid adding self
        if (info.id !== this.localId && !this.peers.get(info.id)?.joined) {
          // Add peer, elect host, then emit peerJoin to guarantee order hostChange -> peerJoin
          info.joined = true;
          this.clearConnectTimeout(info.id);
          if (this.pendingResponders.get(info.id) === info) this.pendingResponders.delete(info.id);
          this.peers.set(info.id, info);
          const now = performance.now();
          const waitedMs = now - (this.missingSince.get(info.id) ?? now);
          this.missingSince.delete(info.id);
          // A player already reachable through a relay stays joined: the direct connection takes over silently
          const former = this.relayed.get(info.id);
          this.relayed.delete(info.id);
          this.earlyRelayed.delete(info.id);
          // What that player sent us through a relay just before may still be on its way: accepted
          // for a while (see acceptRelayed). Only when it can have used one, that is when the direct
          // connection took long enough: otherwise any peer could speak for a player who just joined.
          if (this.relayEnabled && (former || waitedMs >= this.relayTrustDelayMs)) {
            this.directSince.set(info.id, now);
            // Sent even when we did not use the relay: that player may have, and waits for our mark
            this.endRelayedStream(info.id, former?.via ?? this.pickRelay(info.id));
          }
          if (former) this.takeOverFromRelay(info, former);
          this.electHost();
          if (former) {
            try { this.reachabilityListener?.(); } catch {}
          } else {
            this.bus.emit("peerJoin", info.id);
          }
          this.advertiseLinks(info);
          this.updateRelays();
          // No global offer anymore
        }
      } else if (rtc.connectionState === "disconnected" || rtc.connectionState === "failed" || rtc.connectionState === "closed") {
        const current = this.currentConnection(info.id);
        if (current && current !== info) {
          // Stale event from a connection that has since been replaced (same peer id,
          // new RTCPeerConnection): it must not remove the live one nor trigger an election.
          if (rtc.connectionState !== "disconnected") { try { rtc.close(); } catch {} }
          return;
        }
        const wasPending = this.pendingInitiators.get(info.id) === info;
        if (wasPending) {
          const t = this.pendingTimeouts.get(info.id);
          if (t !== undefined) { clearTimeout(t); this.pendingTimeouts.delete(info.id); }
          this.pendingInitiators.delete(info.id);
        }
        if (this.pendingResponders.get(info.id) === info) this.pendingResponders.delete(info.id);
        this.clearConnectTimeout(info.id);
        const existed = this.peers.delete(info.id);
        if (existed) this.releaseQueues(info);
        const wasJoined = existed && !!info.joined;
        let orphans: PlayerId[] = [];
        if (wasJoined) {
          info.joined = false;
          this.links.delete(info.id);
          this.directSince.delete(info.id);
          this.dropHandover(info.id);
          // The players that peer relayed for us, and that nobody else reaches, are gone with it:
          // forgotten before anything is announced, so that no event shows them reachable
          orphans = this.dropOrphanedRelays();
          this.bus.emit("peerLeave", info.id);
          for (const id of orphans) this.bus.emit("peerLeave", id);
        }
        // host migration: if we lost host, re-elect (a host still reached through a relay is not lost)
        if (this.hostId === info.id && !this.relayed.has(info.id)) {
          this.hostId = undefined;
          this.electHost();
        } else if (orphans.length) {
          this.electHost();
        }
        if (wasJoined) {
          // What we relay for changed, and so did the players that peer relayed for us
          this.advertiseLinks();
          this.updateRelays();
        }
        if (rtc.connectionState !== "disconnected") {
          // "disconnected" may still recover on its own; "failed"/"closed" will not:
          // release the connection and, if the roster still lists the peer, offer again.
          try { rtc.close(); } catch {}
          this.scheduleOfferRetry(info.id);
        }
      }
    };

    if (isInitiator) {
      if (info.dcUnreliable) this.setupDataChannel(info, info.dcUnreliable, "unreliable");
      if (info.dcReliable) this.setupDataChannel(info, info.dcReliable, "reliable");
    } else {
      rtc.ondatachannel = (ev) => {
        const label = ev.channel.label;
        if (label === "game-unreliable") {
          this.setupDataChannel(info, ev.channel, "unreliable");
        } else if (label === "game-reliable") {
          this.setupDataChannel(info, ev.channel, "reliable");
        }
      };
    }
  }

  private setupDataChannel(info: PeerInfo, dc: RTCDataChannel, kind: "unreliable" | "reliable") {
    if (kind === "unreliable") {
      info.dcUnreliable = dc;
    } else {
      info.dcReliable = dc;
    }
    dc.binaryType = "arraybuffer";
    dc.onmessage = (ev) => {
      // Right after taking over from a relay: wait for the end of what came through the relay
      const pending = kind === "reliable" ? this.handovers.get(info.id) : undefined;
      if (pending?.info === info) {
        pending.held.push(ev.data);
        pending.heldBytes += relayCost(typeof ev.data === "string" ? ev.data.length : ev.data.byteLength);
        // Waiting is worth a bounded amount of memory only
        if (pending.heldBytes > this.flowControl.maxReassembledBytes) this.finishHandover(info.id);
        return;
      }
      this.onMessage(info.id, ev.data, kind);
    };
    dc.onopen = () => {
      const outbox = kind === "unreliable" ? info.outboxUnreliable : info.outboxReliable;
      if (outbox && outbox.length) {
        for (const payload of outbox) {
          try {
            if (typeof payload === "string") dc.send(payload);
            else dc.send(payload);
          } catch (error) {
            if (this.debug.enabled) {
              console.warn(`Failed to send queued message to peer ${info.id} (${kind}):`, error);
            }
          }
        }
        if (kind === "unreliable") info.outboxUnreliable = [];
        else info.outboxReliable = [];
      }
      if (kind === "reliable") info.sendQueue?.pump();
    };
    if (kind === "unreliable") {
      // Messages held back while the channel was saturated leave once it has drained
      dc.bufferedAmountLowThreshold = this.backpressure.thresholdBytes;
      dc.onbufferedamountlow = () => this.flushOutbox(info, "unreliable");
    }
  }

  /** Hand over what was held back for a channel, oldest first, for as long as the channel takes it. */
  private flushOutbox(info: PeerInfo, kind: "unreliable" | "reliable"): void {
    const outbox = kind === "unreliable" ? info.outboxUnreliable : info.outboxReliable;
    if (!outbox?.length) return;
    const dc = kind === "unreliable" ? info.dcUnreliable : info.dcReliable;
    while (outbox.length) {
      let handled: boolean;
      try {
        handled = this.trySend(dc, outbox[0], kind === "unreliable");
      } catch {
        handled = true; // refused for good by the channel: drop it rather than block the rest
      }
      if (!handled) return;
      outbox.shift();
    }
  }

  /** Send now when the channel takes it and nothing older is waiting; false when the message must be held back. */
  private sendOrHold(peer: PeerInfo, payload: string | ArrayBuffer, kind: "unreliable" | "reliable"): boolean {
    this.flushOutbox(peer, kind);
    const waiting = kind === "unreliable" ? peer.outboxUnreliable : peer.outboxReliable;
    if (waiting?.length) return false;
    return this.trySend(kind === "unreliable" ? peer.dcUnreliable : peer.dcReliable, payload, kind === "unreliable");
  }

  /** The connection currently tracked for a peer, whatever its stage (connected, answered, awaiting answer, answering). */
  private currentConnection(id: PlayerId): PeerInfo | undefined {
    return this.peers.get(id) ?? this.pendingResponders.get(id) ?? this.pendingInitiators.get(id);
  }

  /** Drop a connection attempt that never joined. No event is emitted. */
  private discardAttempt(info: PeerInfo): void {
    if (this.pendingInitiators.get(info.id) === info) {
      clearTimeout(this.pendingTimeouts.get(info.id));
      this.pendingTimeouts.delete(info.id);
      this.pendingInitiators.delete(info.id);
    }
    if (this.pendingResponders.get(info.id) === info) this.pendingResponders.delete(info.id);
    if (this.peers.get(info.id) === info) this.peers.delete(info.id);
    this.releaseQueues(info);
    this.clearConnectTimeout(info.id);
    try { info.rtc.close(); } catch {}
  }

  private clearConnectTimeout(id: PlayerId): void {
    const t = this.connectTimeouts.get(id);
    if (t !== undefined) { clearTimeout(t); this.connectTimeouts.delete(id); }
  }

  /**
   * A negotiated connection (offer and answer exchanged) can still stay "new"/"connecting"
   * forever when ICE never completes. Give it a deadline so the attempt is dropped and,
   * on the offering side, retried instead of blocking any new offer to that peer.
   */
  private startConnectTimeout(info: PeerInfo): void {
    this.clearConnectTimeout(info.id);
    const timeoutId = setTimeout(() => {
      this.connectTimeouts.delete(info.id);
      if (this.currentConnection(info.id) !== info || info.joined) return;
      if (this.debug.enabled) console.debug("[p2play] connection timeout:", info.id);
      this.discardAttempt(info);
      this.electHost();
      this.scheduleOfferRetry(info.id);
    }, this.connectTimeoutMs);
    this.connectTimeouts.set(info.id, timeoutId);
  }

  /** True when the roster lists this peer, we are the side that initiates, and nothing is in progress. */
  private shouldInitiateTo(targetId: PlayerId): boolean {
    return this.lastRoster.has(targetId)
      && this.comparePlayerIds(this.localId, targetId) < 0
      && !this.currentConnection(targetId);
  }

  /**
   * A dropped attempt (offer unanswered, connection never established or failed) is offered
   * again after a short delay for as long as the roster lists the peer: the roster handler
   * alone only runs when the roster changes.
   */
  private scheduleOfferRetry(targetId: PlayerId): void {
    if (this.retryTimers.has(targetId) || !this.shouldInitiateTo(targetId)) return;
    const timer = setTimeout(() => {
      this.retryTimers.delete(targetId);
      if (!this.shouldInitiateTo(targetId)) return;
      if (this.getInUseRemoteSlots(targetId) >= this.getMaxRemotePeers()) return;
      if (this.debug.enabled) console.debug("[p2play] retrying offer:", targetId);
      this.createOfferTo(targetId).catch(() => {});
    }, this.offerRetryDelayMs);
    this.retryTimers.set(targetId, timer);
  }

  private clearEstablishmentTimers(): void {
    for (const t of this.connectTimeouts.values()) clearTimeout(t);
    this.connectTimeouts.clear();
    for (const t of this.retryTimers.values()) clearTimeout(t);
    this.retryTimers.clear();
  }

  private createRTCPeerConnection(): RTCPeerConnection {
    const iceServers = this.customIceServers ?? [{ urls: ["stun:stun.l.google.com:19302"] }];
    return new RTCPeerConnection({ iceServers });
  }

  

  private async createOfferTo(targetId: PlayerId): Promise<void> {
    if (this.disposed) return;
    if (this.pendingInitiators.has(targetId) || this.peers.has(targetId)) return;
    const rtc = this.createRTCPeerConnection();
    const dcUnreliable = rtc.createDataChannel("game-unreliable", { ordered: false, maxRetransmits: 0 });
    const dcReliable = rtc.createDataChannel("game-reliable", { ordered: true });
    const info: PeerInfo = { id: targetId, rtc, dcUnreliable, dcReliable, pingMs: 0 };
    this.pendingInitiators.set(targetId, info);
    const timeoutId = setTimeout(() => {
      if (this.disposed) return;
      if (this.pendingInitiators.get(targetId) === info) {
        this.pendingTimeouts.delete(targetId);
        this.pendingInitiators.delete(targetId);
        try { info.rtc.close(); } catch {}
        if (this.debug.enabled) console.debug("[p2play] pending offer timeout:", targetId);
        // The offer (or its answer) was lost: try again while the roster still lists the peer
        this.scheduleOfferRetry(targetId);
      }
    }, this.pendingOfferTimeoutMs);
    this.pendingTimeouts.set(targetId, timeoutId);
    this.wirePeer(info, true);
    const offer = await rtc.createOffer();
    await rtc.setLocalDescription(offer);
    await this.signaling.announce(offer, targetId);
  }

  /**
   * Explicit SDP renegotiation towards a connected peer (used by the voice layer).
   * Serialized per peer: if a negotiation is already in flight, the request is
   * queued and replayed once the signaling state returns to "stable".
   */
  async renegotiate(peerId: PlayerId): Promise<void> {
    if (this.disposed) return;
    const info = this.peers.get(peerId);
    if (!info) throw new Error(`Cannot renegotiate: unknown peer "${peerId}"`);
    if (info.negotiating || info.rtc.signalingState !== "stable") {
      info.needsRenegotiation = true;
      return;
    }
    info.negotiating = true;
    try {
      const offer = await info.rtc.createOffer();
      await info.rtc.setLocalDescription(offer);
      await this.signaling.announce(offer, peerId);
    } catch (e) {
      info.negotiating = false;
      throw e;
    }
  }

  /**
   * Incoming renegotiation offer on an already-connected peer.
   * Glare is resolved with the "perfect negotiation" pattern: politeness is
   * derived from the same deterministic order as host election. The impolite
   * peer ignores the colliding offer (its own offer wins); the polite peer
   * rolls back its local offer, answers, then replays its own renegotiation.
   */
  private async handleRenegotiationOffer(info: PeerInfo, desc: RTCSessionDescriptionInit, from: PlayerId): Promise<void> {
    const { rtc } = info;
    if (rtc.signalingState === "have-local-offer") {
      const polite = this.comparePlayerIds(this.localId, from) > 0;
      if (!polite) return; // impolite: ignore, remote will answer our offer
      await rtc.setLocalDescription({ type: "rollback" });
      info.negotiating = false;
      info.needsRenegotiation = true; // replay our intent after answering
    } else if (rtc.signalingState !== "stable") {
      return;
    }
    await rtc.setRemoteDescription(desc);
    this.flushBufferedIce(from, info);
    try { await this.mediaHooks.onRemoteOfferApplied?.(from, rtc); } catch {}
    const answer = await rtc.createAnswer();
    await rtc.setLocalDescription(answer);
    await this.signaling.announce(answer, from);
    this.settleNegotiation(info);
  }

  /**
   * True when an offer received from a connected peer clearly comes from another
   * RTCPeerConnection than the one we are connected to: its SDP origin (`o=` line) carries a
   * different session id. A renegotiation keeps the session id and only raises the version.
   * When either description has no origin line, the offer is treated as a renegotiation.
   */
  private isNewSessionOffer(info: PeerInfo, offer: RTCSessionDescriptionInit): boolean {
    const current = sdpSessionId(info.rtc.remoteDescription?.sdp);
    const incoming = sdpSessionId(offer.sdp);
    return current !== undefined && incoming !== undefined && current !== incoming;
  }

  /** Forget an established connection that its peer has replaced; the peer leaves, then joins again once the new one is up. */
  private dropReplacedConnection(info: PeerInfo): void {
    this.clearConnectTimeout(info.id);
    this.peers.delete(info.id);
    this.releaseQueues(info);
    this.links.delete(info.id);
    this.directSince.delete(info.id);
    this.dropHandover(info.id);
    try { info.rtc.close(); } catch {}
    if (info.joined) {
      info.joined = false;
      // Same order as when a peer leaves: the players it relayed for us go with it
      const orphans = this.dropOrphanedRelays();
      this.bus.emit("peerLeave", info.id);
      for (const id of orphans) this.bus.emit("peerLeave", id);
    }
    if (this.hostId === info.id) this.hostId = undefined;
    this.electHost();
    this.advertiseLinks();
    this.updateRelays();
  }

  /** Negotiation back to "stable": notify the media layer and replay any queued renegotiation. */
  private settleNegotiation(info: PeerInfo): void {
    info.negotiating = false;
    const another = !!info.needsRenegotiation && !this.disposed;
    try { this.mediaHooks.onNegotiationSettled?.(info.id, another); } catch {}
    if (another) {
      info.needsRenegotiation = false;
      this.renegotiate(info.id).catch(() => {
        // The announced renegotiation will not happen: whoever waited for it gets the current outcome
        try { this.mediaHooks.onNegotiationSettled?.(info.id, false); } catch {}
      });
    }
  }

  /**
   * Keep a candidate until it can be applied. Anyone in the room can send candidates, under any
   * id when the server does not enforce identities: what is kept is bounded, in number and size.
   */
  private bufferRemoteIce(from: PlayerId, candidate: RTCIceCandidateInit): void {
    if (!candidate || typeof candidate !== "object") return;
    let list = this.bufferedRemoteIce.get(from);
    if (!list) {
      if (!this.lastRoster.has(from)) {
        let unknown = 0;
        for (const id of this.bufferedRemoteIce.keys()) if (!this.lastRoster.has(id)) unknown++;
        if (unknown >= ICE_BUFFER_UNKNOWN_PLAYERS) return;
      }
      list = [];
    }
    if (list.length >= ICE_BUFFER_PER_PLAYER) return;
    // Only the fields of a candidate: nothing else that would come along is worth keeping
    const kept: RTCIceCandidateInit = {};
    for (const key of ["candidate", "sdpMid", "usernameFragment"] as const) {
      const value: unknown = candidate[key];
      if (typeof value === "string" && value.length > ICE_CANDIDATE_MAX_CHARS) return;
      if (typeof value === "string" || value === null) (kept as Record<string, unknown>)[key] = value;
    }
    const line: unknown = candidate.sdpMLineIndex;
    if (typeof line === "number" || line === null) kept.sdpMLineIndex = line;
    list.push(kept);
    this.bufferedRemoteIce.set(from, list);
  }

  private flushBufferedIce(peerId: PlayerId, info: PeerInfo) {
    const list = this.bufferedRemoteIce.get(peerId);
    if (!list) return;
    list.forEach((c) => this.safeAddIceCandidate(info, c));
    this.bufferedRemoteIce.delete(peerId);
  }

  /**
   * Add a remote ICE candidate, swallowing the rejection that browsers throw for
   * stale/invalid candidates (e.g. after rollback). A bad candidate must never
   * surface as an unhandled promise rejection.
   */
  private async safeAddIceCandidate(info: PeerInfo, candidate: RTCIceCandidateInit): Promise<void> {
    try {
      await info.rtc.addIceCandidate(candidate);
    } catch (error) {
      if (this.debug.enabled) {
        console.debug(`[p2play] dropped ICE candidate for peer ${info.id}:`, error);
      }
    }
  }

  /**
   * Deterministic total order for host election: numeric when both IDs are digit-only,
   * else strict binary string order (no locale).
   */
  private comparePlayerIds(a: PlayerId, b: PlayerId): number {
    const digitOnly = /^\d+$/;
    if (digitOnly.test(a) && digitOnly.test(b)) {
      const na = BigInt(a);
      const nb = BigInt(b);
      if (na !== nb) return na < nb ? -1 : 1;
      // Tie-break: same numeric value, different string (e.g. "2" vs "02")
      return a < b ? -1 : a > b ? 1 : 0;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  }

  private electHost() {
    // Relayed players take part: everyone in the room must elect the same host, whatever its own links
    const all = [this.localId, ...this.getPeerIds()];
    const newHost = all.reduce((min, id) => (this.comparePlayerIds(id, min) < 0 ? id : min));
    const hasPeers = this.getPeerIds().length > 0;
    const needsEmit = newHost !== this.hostId || (hasPeers && !this.hostConfirmedWithPeers);
    if (needsEmit) {
      this.hostId = newHost;
      if (hasPeers) this.hostConfirmedWithPeers = true;
      this.bus.emit("hostChange", newHost);
    }
  }

  getHostId(): PlayerId | undefined {
    return this.hostId;
  }

  /**
   * Clear all peers and pending state when signaling connection is lost.
   * Call this from the signaling layer's onDisconnect callback so that after reconnect
   * the roster handler can create fresh offers (peers map would otherwise block createOfferTo).
   */
  handleSignalingDisconnect(): void {
    if (this.disposed) return;
    for (const t of this.pendingTimeouts.values()) clearTimeout(t);
    this.pendingTimeouts.clear();
    this.clearEstablishmentTimers();
    // The roster is unknown until signaling is back
    this.lastRoster = new Set();
    for (const [pid, info] of [...this.pendingInitiators.entries()]) {
      try { info.rtc.close(); } catch {}
      this.pendingInitiators.delete(pid);
    }
    for (const [pid, info] of [...this.pendingResponders.entries()]) {
      try { info.rtc.close(); } catch {}
      this.pendingResponders.delete(pid);
    }
    // Relayed players go with their relays: forgotten first, so that no event shows them reachable
    const relayedIds = [...this.relayed.keys()];
    for (const pid of relayedIds) this.forgetRelayed(pid);
    for (const [pid, info] of [...this.peers.entries()]) {
      try { info.rtc.close(); } catch {}
      this.peers.delete(pid);
      this.releaseQueues(info);
      if (info.joined) this.bus.emit("peerLeave", pid);
    }
    for (const pid of relayedIds) this.bus.emit("peerLeave", pid);
    this.resetRelayState();
    this.bufferedRemoteIce.clear();
    this.hostId = undefined;
    this.hostConfirmedWithPeers = false;
    this.electHost();
  }

  private onMessage(from: PlayerId, data: string | ArrayBuffer, kind?: "unreliable" | "reliable") {
    if (this.disposed) return;
    // Tell consumers which channel delivered the message: the reliable channel is ordered
    // and exactly-once, so per-sender sequence filtering only makes sense for the other one.
    const meta: NetMessageMeta = { reliable: kind === "reliable" };
    if (typeof data === "string") {
      let msg: unknown;
      try {
        msg = JSON.parse(data);
      } catch {
        if (this.debug.enabled) console.debug("[p2play] parse dropped: invalid JSON");
        return;
      }
      if (!msg || typeof msg !== "object") {
        if (this.debug.enabled) console.debug("[p2play] parse dropped: not an object");
        return;
      }
      const m = msg as Record<string, unknown>;
      if (m.t === "ping" && typeof m.ts === "number") {
        // The channel may be closing by the time the ping is read
        try { this.sendProbe(from, JSON.stringify({ t: "pong", ts: m.ts })); } catch {}
        return;
      }
      if (m.t === "pong" && typeof m.ts === "number") {
        const now = performance.now();
        const rtt = now - m.ts;
        const peer = this.relayed.get(from) ?? this.getPeer(from);
        if (peer) {
          peer.pingMs = rtt;
          peer.lastPongTs = now;
          this.bus.emit("ping", from, rtt);
        }
        return;
      }
      (m as unknown as NetMessage).from = from; // transport identity overrides payload (anti-spoofing)
      this.bus.emit("netMessage", m as unknown as NetMessage, meta);
    } else {
      const bytes = new Uint8Array(data as ArrayBuffer);
      if (isFrame(bytes)) {
        this.handleFrame(from, bytes, kind);
        return;
      }
      // binary path via serializer
      try {
        const msg = this.serializer.decode(data as ArrayBuffer) as NetMessage;
        (msg as NetMessage).from = from; // transport identity overrides payload (anti-spoofing)
        this.bus.emit("netMessage", msg, meta);
      } catch {
        if (this.debug.enabled) console.debug("[p2play] parse dropped: invalid binary frame");
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.pingIntervalId !== undefined) {
      clearInterval(this.pingIntervalId);
      this.pingIntervalId = undefined;
    }
    for (const t of this.pendingTimeouts.values()) clearTimeout(t);
    this.pendingTimeouts.clear();
    this.clearEstablishmentTimers();
    for (const info of this.peers.values()) {
      try { info.rtc.close(); } catch {}
      this.releaseQueues(info);
    }
    this.peers.clear();
    for (const info of this.pendingInitiators.values()) {
      try { info.rtc.close(); } catch {}
    }
    this.pendingInitiators.clear();
    for (const info of this.pendingResponders.values()) {
      try { info.rtc.close(); } catch {}
    }
    this.pendingResponders.clear();
    for (const pid of [...this.relayed.keys()]) this.forgetRelayed(pid);
    this.resetRelayState();
    this.reachabilityListener = undefined;
    this.bufferedRemoteIce.clear();
    this.hostId = undefined;
    this.hostConfirmedWithPeers = false;
  }

  // --- Relay through a common peer -------------------------------------------------------

  /** Forget everything the relay knows; the relayed players themselves are dealt with by the caller. */
  private resetRelayState(): void {
    if (this.relayTimer !== undefined) { clearTimeout(this.relayTimer); this.relayTimer = undefined; }
    this.links.clear();
    this.missingSince.clear();
    this.directSince.clear();
    for (const pending of this.handovers.values()) clearTimeout(pending.timer);
    this.handovers.clear();
    this.earlyRelayed.clear();
    this.advertisedLinks = "";
  }

  /**
   * How long a player must have been missing before a common peer may speak for it. Both sides
   * start waiting for the direct connection within a moment of each other: a message that comes
   * through a relay much sooner than `relay.delayMs` was not sent by that player.
   */
  private get relayTrustDelayMs(): number {
    return this.relayDelayMs / 2;
  }

  /** A relayed player is not reachable any more: what still waited for it cannot be sent. */
  private forgetRelayed(id: PlayerId): void {
    const entry = this.relayed.get(id);
    if (!entry) return;
    this.relayed.delete(id);
    const error = new Error(`Peer "${id}" disconnected before the message was sent`);
    for (const lane of Object.values(entry.lanes)) for (const send of lane.waiting.splice(0)) send.reject(error);
  }

  /**
   * Make sure a relayed player still has a relay; false when nobody reaches it any more. The
   * relay in use is kept for as long as it works, even when a better one shows up: messages on
   * their way through the former would be overtaken by those sent through the new one.
   */
  private keepRelayed(entry: RelayedPeer): boolean {
    if (this.peers.get(entry.via)?.joined && this.links.get(entry.via)?.has(entry.id)) return true;
    const via = this.pickRelay(entry.id);
    if (via === undefined) return false;
    entry.via = via;
    for (const lane of ["normal", "bulk"] as const) {
      entry.lanes[lane].unconfirmed = 0; // the former relay will not confirm anything any more
      this.pumpRelayLane(entry, lane);
    }
    return true;
  }

  /**
   * Relayed players that no common peer reaches any more (their relay left): forget them and
   * return their ids, for the caller to announce. Called before any event is emitted, so that
   * the peer list, the election and the connection state never show an unreachable player.
   */
  private dropOrphanedRelays(): PlayerId[] {
    const orphans: PlayerId[] = [];
    for (const [id, entry] of [...this.relayed]) {
      if (this.keepRelayed(entry)) continue;
      this.forgetRelayed(id);
      orphans.push(id);
    }
    return orphans;
  }

  /**
   * The direct connection to a relayed player is up. The reliable channel is ordered, the two
   * paths are not: each side closes its relayed stream with a mark, and what the other sends
   * directly waits for that mark, so that nothing overtakes what is still on its way.
   */
  private takeOverFromRelay(info: PeerInfo, former: RelayedPeer): void {
    // What had not left for the relay yet goes directly
    for (const lane of ["normal", "bulk"] as const) {
      for (const send of former.lanes[lane].waiting.splice(0)) {
        const { payload } = send;
        if (send.plain && !this.flowControl.reliable && !(payload instanceof Uint8Array)) {
          try {
            if (!this.sendOrHold(info, payload, "reliable")) (info.outboxReliable ??= []).push(payload);
            send.resolve();
          } catch (error) {
            send.reject(error instanceof Error ? error : new Error(String(error)));
          }
        } else {
          this.enqueueReliable(info, payload, lane).then(send.resolve, send.reject);
        }
      }
    }
    // Their stream, unless its end was announced already. That nothing of theirs came through yet
    // proves nothing: the relay may be slow.
    const via = former.heardVia ?? former.via;
    if (former.handoverSeen || !this.peers.get(via)?.joined) return;
    const timer = setTimeout(() => this.finishHandover(info.id), RELAY_HANDOVER_GRACE_MS);
    this.handovers.set(info.id, { info, via, held: [], heldBytes: 0, timer });
  }

  /** Our mark, after everything we handed to the relay for that player: nothing more of us comes that way. */
  private endRelayedStream(target: PlayerId, via: PlayerId | undefined): void {
    const relay = via === undefined ? undefined : this.peers.get(via);
    if (!relay?.joined) return;
    try {
      const mark = encodeRelayFrame(FRAME_RELAY_SEND, target, new Uint8Array(0), RELAY_FLAG_HANDOVER);
      this.enqueueReliable(relay, mark, "normal").catch(() => {});
    } catch {}
  }

  /** Everything that player sent through the relay has arrived (or will not): process what it sent directly since. */
  private finishHandover(id: PlayerId): void {
    const pending = this.handovers.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.handovers.delete(id);
    if (this.disposed || this.peers.get(id) !== pending.info) return;
    for (const data of pending.held) this.onMessage(id, data, "reliable");
  }

  /** The direct connection is gone: what was held with it is dropped. */
  private dropHandover(id: PlayerId): void {
    const pending = this.handovers.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.handovers.delete(id);
  }

  /**
   * A player that waited for its direct connection is now reached through a relay: the reliable
   * messages queued for it meanwhile go through the relay, in order, as they would have left
   * once connected. Unreliable ones (moves) are out of date and dropped.
   */
  private rerouteThroughRelay(attempt: PeerInfo, relayed: RelayedPeer): void {
    attempt.outboxUnreliable = [];
    const held = attempt.outboxReliable ?? [];
    attempt.outboxReliable = [];
    for (const payload of held) this.sendRelayed(relayed, payload, "normal", true).catch(() => {});
    for (const entry of attempt.sendQueue?.takeUnsent() ?? []) {
      const original = entry.parts.length === 1 ? entry.parts[0] : joinFragments(entry.parts);
      if (original === undefined) entry.reject(new Error("Queued message cannot be sent through a relay"));
      else this.sendRelayed(relayed, original, entry.lane).then(entry.resolve, entry.reject);
    }
  }

  /**
   * Reliable message towards a relayed player. Resolves once handed to the channel of the
   * relay; it waits here while the relay has too much of ours left to pass on.
   */
  private sendRelayed(entry: RelayedPeer, payload: string | ArrayBuffer | Uint8Array, lane: SendLane, plain = false): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      entry.lanes[lane].waiting.push({ payload, plain, resolve, reject });
      this.pumpRelayLane(entry, lane);
    });
  }

  private pumpRelayLane(entry: RelayedPeer, name: SendLane): void {
    const lane = entry.lanes[name];
    const via = this.peers.get(entry.via);
    if (!via) return;
    while (lane.waiting.length) {
      const send = lane.waiting[0];
      const cost = relayCost(byteLengthOf(send.payload) + relayOverheadBytes(entry.id));
      // A message larger than the window goes alone
      if (lane.unconfirmed > 0 && lane.unconfirmed + cost > RELAY_WINDOW_BYTES) return;
      lane.waiting.shift();
      let frame: Uint8Array;
      try {
        frame = this.wrapForRelay(entry.id, send.payload, name === "bulk" ? RELAY_FLAG_BULK : 0);
      } catch (error) {
        send.reject(error instanceof Error ? error : new Error(String(error)));
        continue;
      }
      lane.unconfirmed += cost;
      this.enqueueReliable(via, frame, name).then(send.resolve, send.reject);
    }
  }

  /** The relay passed one of our messages on: room for the next ones. */
  private handleRelayAck(from: PlayerId, frame: Uint8Array): void {
    const ack = decodeRelayAck(frame);
    const entry = ack ? this.relayed.get(ack.target) : undefined;
    if (!ack || !entry || entry.via !== from) return;
    const name: SendLane = ack.bulk ? "bulk" : "normal";
    entry.lanes[name].unconfirmed = Math.max(0, entry.lanes[name].unconfirmed - relayCost(ack.bytes));
    this.pumpRelayLane(entry, name);
  }

  /**
   * Tell the peers we are connected to which players we can pass messages on to: the peers
   * whose connection is established and that relay too (they sent their own list). Sent to
   * everyone when the list changes, or to one peer that just connected.
   */
  private advertiseLinks(onlyTo?: PeerInfo): void {
    if (!this.relayEnabled || this.disposed) return;
    const joined = [...this.peers.values()].filter((info) => info.joined);
    const list = joined.filter((info) => this.links.has(info.id)).map((info) => info.id).sort();
    const frame = encodeRelayLinks(list);
    const key = JSON.stringify(list);
    const changed = key !== this.advertisedLinks;
    this.advertisedLinks = key;
    for (const info of joined) {
      if (changed || info === onlyTo) this.enqueueReliable(info, frame, "normal").catch(() => {});
    }
  }

  /** The common peer to go through for a player: the one with the smallest id, that is the host when it is one of them. */
  private pickRelay(target: PlayerId): PlayerId | undefined {
    let best: PlayerId | undefined;
    for (const [via, reachable] of this.links) {
      if (via === target || !reachable.has(target) || !this.peers.get(via)?.joined) continue;
      if (best === undefined || this.comparePlayerIds(via, best) < 0) best = via;
    }
    return best;
  }

  /**
   * Decide which roster players are reached through a relay: those without an established
   * direct connection for `relay.delayMs` (half of it when they already reach us through a
   * relay), as long as a common peer relays for them. Emits `peerJoin` / `peerLeave` for them like for any
   * peer, and elects the host among everyone reachable.
   */
  private updateRelays(): void {
    if (!this.relayEnabled || this.disposed) return;
    if (this.relayTimer !== undefined) { clearTimeout(this.relayTimer); this.relayTimer = undefined; }
    const now = performance.now();
    const left: PlayerId[] = [];
    const joined: PlayerId[] = [];
    let nextCheckMs = Number.POSITIVE_INFINITY;
    for (const id of [...this.missingSince.keys()]) {
      if (!this.lastRoster.has(id)) this.missingSince.delete(id);
    }
    for (const id of [...this.earlyRelayed.keys()]) {
      if (!this.lastRoster.has(id)) this.earlyRelayed.delete(id);
    }
    for (const id of [...this.relayed.keys()]) {
      if (!this.lastRoster.has(id)) { this.forgetRelayed(id); left.push(id); }
    }
    for (const id of this.lastRoster) {
      if (id === this.localId || !isSafePlayerId(id)) continue;
      if (this.peers.get(id)?.joined) continue;
      let since = this.missingSince.get(id);
      if (since === undefined) { since = now; this.missingSince.set(id, since); }
      const current = this.relayed.get(id);
      if (current) {
        if (!this.keepRelayed(current)) { this.forgetRelayed(id); left.push(id); }
        continue;
      }
      const via = this.pickRelay(id);
      if (via === undefined) { this.earlyRelayed.delete(id); continue; }
      // That player already reaches us through a relay: no need to wait as long on our side
      const waitMs = since + (this.earlyRelayed.has(id) ? this.relayTrustDelayMs : this.relayDelayMs) - now;
      if (waitMs > 0) { nextCheckMs = Math.min(nextCheckMs, waitMs); continue; }
      if (this.getInUseRemoteSlots(id) >= this.getMaxRemotePeers()) { this.earlyRelayed.delete(id); continue; }
      const entry = newRelayedPeer(id, via);
      this.relayed.set(id, entry);
      // What was queued for the direct connection that is not coming goes through the relay
      const attempt = this.peers.get(id);
      if (attempt) this.rerouteThroughRelay(attempt, entry);
      joined.push(id);
    }
    if (Number.isFinite(nextCheckMs)) {
      this.relayTimer = setTimeout(() => { this.relayTimer = undefined; this.updateRelays(); }, Math.ceil(nextCheckMs));
    }
    // Same order as for direct peers: peerLeave before the election it triggers, hostChange before peerJoin
    for (const id of left) this.bus.emit("peerLeave", id);
    if (left.length || joined.length) this.electHost();
    for (const id of joined) {
      const early = this.earlyRelayed.get(id);
      this.earlyRelayed.delete(id);
      this.bus.emit("peerJoin", id);
      for (const { via, delivery } of early ?? []) this.deliverRelayed(via, delivery, "reliable");
    }
    // A relay that left will not pass the end-of-stream mark on: nothing to wait for any more
    for (const [id, pending] of [...this.handovers]) {
      if (!this.peers.get(pending.via)?.joined) this.finishHandover(id);
    }
  }

  /** A peer told us which players it is connected to and relays for. */
  private handleRelayLinks(from: PlayerId, frame: Uint8Array): void {
    const list = decodeRelayLinks(frame);
    if (!list || !this.peers.get(from)?.joined) return;
    const ids = list.filter((id) => isSafePlayerId(id) && id !== from && id !== this.localId).slice(0, RELAY_MAX_LINKS);
    const known = this.links.has(from);
    this.links.set(from, new Set(ids));
    // First list of that peer: it relays, so we can now announce that we pass messages on to it
    if (!known) this.advertiseLinks();
    this.updateRelays();
  }

  /** We are the common peer: pass a message on to the player it is meant for, once. */
  private forwardRelayed(from: PlayerId, frame: Uint8Array, kind?: "unreliable" | "reliable"): void {
    const request = decodeRelayFrame(frame);
    if (!request || !this.peers.get(from)?.joined) return;
    const sender = this.peers.get(from)!;
    const target = this.peers.get(request.peerId);
    // Only between two peers we are connected to, and only to a peer that understands relayed messages
    if (!target?.joined || target.id === from || !this.links.has(target.id)) return;
    let out: Uint8Array;
    try {
      const flags = (request.bulk ? RELAY_FLAG_BULK : 0) | (request.handover ? RELAY_FLAG_HANDOVER : 0);
      out = encodeRelayFrame(FRAME_RELAY_DELIVER, from, request.isText ? decodeText(request.message) : request.message, flags);
    } catch {
      return;
    }
    if (kind === "unreliable") {
      // Dropped when the channel is saturated, whatever our own backpressure strategy
      if ((target.dcUnreliable?.bufferedAmount ?? 0) > this.backpressure.thresholdBytes) return;
      try { this.trySend(target.dcUnreliable, exactBuffer(out), true); } catch {}
      return;
    }
    // Same lane as on the first hop: a transfer between two relayed players must not hold
    // back the game messages, theirs or ours, on their way to the same player
    const lane: SendLane = request.bulk ? "bulk" : "normal";
    // What one peer can make us hold is bounded. A sender that waits for our confirmations
    // never gets there (one message, or RELAY_WINDOW_BYTES); the others lose the excess.
    const forwarding = (sender.forwarding ??= new Map());
    const key = `${lane}\n${target.id}`;
    const pending = forwarding.get(key) ?? 0;
    const cost = relayCost(frame.byteLength);
    const limit = Math.max(this.flowControl.maxReassembledBytes, RELAY_WINDOW_BYTES) + (request.handover ? cost : 0);
    if (pending > 0 && pending + cost > limit) {
      if (this.debug.enabled) console.debug("[p2play] relayed message dropped, too much waiting from", from);
      return;
    }
    forwarding.set(key, pending + cost);
    const settle = () => {
      const left = (forwarding.get(key) ?? 0) - cost;
      if (left > 0) forwarding.set(key, left);
      else forwarding.delete(key);
    };
    this.enqueueReliable(target, out, lane).then(() => {
      settle();
      if (this.disposed || this.peers.get(from) !== sender) return;
      this.enqueueReliable(sender, encodeRelayAck(target.id, frame.byteLength, request.bulk), "normal").catch(() => {});
    }, settle);
  }

  /** A common peer passed a message on: process it as if its sender had sent it to us directly. */
  private acceptRelayed(via: PlayerId, frame: Uint8Array, kind?: "unreliable" | "reliable"): void {
    const delivery = decodeRelayFrame(frame);
    if (!delivery || !this.peers.get(via)?.joined) return;
    const source = delivery.peerId;
    if (source === this.localId || source === via || !isSafePlayerId(source) || !this.lastRoster.has(source)) return;
    // Only for a player that peer told us it is connected to and relays for
    if (!this.links.get(via)?.has(source)) return;
    // A relayed message carries one message, never another relayed one nor a part of one
    const { message } = delivery;
    if (!delivery.handover && !delivery.isText && isFrame(message)) {
      const inner = frameKind(message);
      if (inner === FRAME_RELAY_SEND || inner === FRAME_RELAY_DELIVER || inner === FRAME_RELAY_LINKS || inner === FRAME_RELAY_ACK || inner === FRAME_FRAGMENT) return;
    }
    if (!this.relayed.has(source)) {
      if (this.peers.get(source)?.joined) {
        // Connected directly: only what was already on its way through the relay is still accepted
        const directSince = this.directSince.get(source);
        if (directSince === undefined || performance.now() - directSince > RELAY_HANDOVER_GRACE_MS) return;
      } else {
        // That player already reaches us through this peer, or this peer says so: kept until the
        // direct connection had a fair chance to come up, and forgotten if it does.
        if (kind === "unreliable") return;
        this.holdEarlyRelayed(via, delivery, frame.byteLength);
        this.updateRelays();
        return;
      }
    }
    this.deliverRelayed(via, delivery, kind);
  }

  /** Keep a message for a player that is not admitted as relayed yet, within what one peer can make us hold. */
  private holdEarlyRelayed(via: PlayerId, delivery: EarlyDelivery["delivery"], frameBytes: number): void {
    const cost = relayCost(frameBytes);
    let held = cost;
    for (const list of this.earlyRelayed.values()) for (const early of list) if (early.via === via) held += early.cost;
    if (held > this.flowControl.maxReassembledBytes) return;
    const list = this.earlyRelayed.get(delivery.peerId) ?? [];
    list.push({ via, delivery, cost });
    this.earlyRelayed.set(delivery.peerId, list);
  }

  private deliverRelayed(via: PlayerId, delivery: EarlyDelivery["delivery"], kind?: "unreliable" | "reliable"): void {
    const { peerId: source, message } = delivery;
    const entry = this.relayed.get(source);
    if (entry) {
      entry.heardVia = via;
      // The mark closes the normal lane, which is ordered: only a later message of that lane opens
      // a new stream. Transfers (other lane) and pings (other channel) may still trail behind it.
      if (kind !== "unreliable" && !delivery.bulk) entry.handoverSeen = delivery.handover;
    }
    if (delivery.handover) {
      // Nothing more of that player comes through the relay: what it sent directly since can be processed
      if (kind !== "unreliable") this.finishHandover(source);
      return;
    }
    this.onMessage(source, delivery.isText ? decodeText(message) : toArrayBuffer(message), kind);
  }

  /** The connection that carries what is sent to a player, when it is a relayed one. */
  private relayFor(id: PlayerId): PeerInfo | undefined {
    const relayed = this.relayed.get(id);
    return relayed ? this.peers.get(relayed.via) : undefined;
  }

  private wrapForRelay(target: PlayerId, payload: string | ArrayBuffer | Uint8Array, flags = 0): Uint8Array {
    return encodeRelayFrame(FRAME_RELAY_SEND, target, payload instanceof ArrayBuffer ? new Uint8Array(payload) : payload, flags);
  }

  /**
   * Send a game message to a relayed player through its relay. Returns true when it was handed
   * to a channel, false when it waits (send queue, or held back until the channel opens or drains).
   */
  private sendThroughRelay(target: PlayerId, payload: string | ArrayBuffer, message: NetMessage, kind: "unreliable" | "reliable"): boolean {
    const entry = this.relayed.get(target);
    const via = this.relayFor(target);
    if (!entry || !via) return false;
    if (kind === "reliable") {
      this.sendRelayed(entry, payload, "normal", true).catch(() => {});
      return false;
    }
    const frame = exactBuffer(this.wrapForRelay(target, payload));
    if (this.sendOrHold(via, frame, kind)) return true;
    const outbox = (via.outboxUnreliable ??= []);
    if (message.t === "move") {
      if (this.backpressure.strategy === "coalesce-moves") {
        // The held move of that player is out of date: the new one takes its place
        const index = outbox.findIndex((held) => typeof held !== "string" && this.heldRelayedMoves.get(held) === target);
        this.heldRelayedMoves.set(frame, target);
        if (index >= 0) { outbox[index] = frame; return false; }
      } else if (this.backpressure.strategy === "drop-moves" && (via.dcUnreliable?.bufferedAmount ?? 0) > this.backpressure.thresholdBytes) {
        return false;
      }
    }
    outbox.push(frame);
    return false;
  }

  /** Ping / pong: straight to the peer's unreliable channel, or through its relay. Never held back. */
  private sendProbe(to: PlayerId, text: string): void {
    const via = this.relayFor(to);
    if (via) {
      if (via.dcUnreliable?.readyState === "open") via.dcUnreliable.send(exactBuffer(this.wrapForRelay(to, text)));
      return;
    }
    const dc = this.peers.get(to)?.dcUnreliable;
    if (dc?.readyState === "open") dc.send(text);
  }

  private pickChannel(msg: NetMessage, options?: SendOptions): "unreliable" | "reliable" {
    if (options?.unreliable === true) return "unreliable";
    return UNRELIABLE_TYPES.has(msg.t) ? "unreliable" : "reliable";
  }

  broadcast(message: NetMessage, options?: SendOptions): void {
    const payload = this.serializer.encode(message);
    const kind = this.pickChannel(message, options);
    let delivered = 0;
    let queued = 0;
    for (const peer of this.peers.values()) {
      // A relayed player is not reached through its own (still connecting) connection
      if (this.relayed.has(peer.id)) continue;
      if (kind === "reliable" && this.flowControl.reliable) {
        this.enqueueReliable(peer, payload, "normal").catch(() => {});
        queued++;
        continue;
      }
      if (this.sendOrHold(peer, payload, kind)) {
        delivered++;
      } else {
        const outboxKey = kind === "unreliable" ? "outboxUnreliable" : "outboxReliable";
        if (!peer[outboxKey]) peer[outboxKey] = [];
        this.pushOutbox(peer, payload, message, kind);
        queued++;
      }
    }
    for (const target of this.relayed.keys()) {
      if (this.sendThroughRelay(target, payload, message, kind)) delivered++;
      else queued++;
    }
    this.maybeDebug({ type: "broadcast", to: "all", payloadBytes: this.sizeOf(payload), delivered, queued, channel: kind, serialization: this.serializationStrategy, timestamp: performance.now() });
  }

  send(to: PlayerId, message: NetMessage, options?: SendOptions): void {
    const relayed = this.relayed.has(to);
    const peer = relayed ? undefined : this.peers.get(to);
    const payload = this.serializer.encode(message);
    const kind = this.pickChannel(message, options);
    let delivered = 0, queued = 0;
    if (relayed) {
      if (this.sendThroughRelay(to, payload, message, kind)) delivered = 1;
      else queued = 1;
    } else if (peer && kind === "reliable" && this.flowControl.reliable) {
      this.enqueueReliable(peer, payload, "normal").catch(() => {});
      queued = 1;
    } else if (peer && this.sendOrHold(peer, payload, kind)) {
      delivered = 1;
    } else if (peer) {
      const outboxKey = kind === "unreliable" ? "outboxUnreliable" : "outboxReliable";
      if (!peer[outboxKey]) peer[outboxKey] = [];
      this.pushOutbox(peer, payload, message, kind);
      queued = 1;
    }
    this.maybeDebug({ type: "send", to, payloadBytes: this.sizeOf(payload), delivered, queued, channel: kind, serialization: this.serializationStrategy, timestamp: performance.now() });
  }

  /**
   * Send an encoded message or frame to a peer through the flow-controlled queue of its
   * reliable channel: it waits while the channel is saturated (or not open yet) and is split
   * when larger than the maximum message size. Resolves once handed to the DataChannel;
   * rejects when the peer is unknown or leaves first.
   */
  sendQueued(to: PlayerId, payload: string | Uint8Array, lane: SendLane = "normal"): Promise<void> {
    const relayed = this.relayed.get(to);
    if (relayed) return this.sendRelayed(relayed, payload, lane);
    const peer = this.peers.get(to);
    if (!peer) return Promise.reject(new Error(`Cannot send: unknown peer "${to}"`));
    return this.enqueueReliable(peer, payload, lane);
  }

  /** Same as `send()` for a game message, but through the flow-controlled queue. */
  sendMessageQueued(to: PlayerId, message: NetMessage): Promise<void> {
    const encoded = this.serializer.encode(message);
    return this.sendQueued(to, typeof encoded === "string" ? encoded : new Uint8Array(encoded));
  }

  /**
   * Send raw bytes to a peer (received as `binaryPayload`). Reliable by default (queued,
   * flow-controlled, any size); with `unreliable` the bytes go out immediately on the
   * unreliable channel, or are dropped when it is not open or saturated.
   */
  sendBinary(to: PlayerId, data: Uint8Array, channel?: string, options?: { unreliable?: boolean }): Promise<void> {
    if (!this.hasPeer(to)) return Promise.reject(new Error(`Cannot send: unknown peer "${to}"`));
    let frame: Uint8Array;
    try {
      frame = encodeBinaryFrame(channel, data);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.sendBinaryFrame(to, frame, options);
  }

  /**
   * Send raw bytes to every peer. Resolves once every peer's copy was handed over or given up
   * (the peer left, or an unreliable copy did not fit); rejects only when the data cannot be
   * sent to anyone (invalid channel name).
   */
  broadcastBinary(data: Uint8Array, channel?: string, options?: { unreliable?: boolean }): Promise<void> {
    let frame: Uint8Array;
    try {
      frame = encodeBinaryFrame(channel, data); // encoded once, shared by every peer's queue
    } catch (error) {
      return Promise.reject(error);
    }
    const sends = this.getPeerIds().map((id) => this.sendBinaryFrame(id, frame, options));
    return Promise.allSettled(sends).then(() => undefined);
  }

  private sendBinaryFrame(to: PlayerId, frame: Uint8Array, options?: { unreliable?: boolean }): Promise<void> {
    if (!options?.unreliable) return this.sendQueued(to, frame, "normal");
    // Through a relay, the frame travels wrapped: that is what has to fit in one message
    const relayed = this.relayed.has(to);
    const peer = relayed ? this.relayFor(to) : this.peers.get(to);
    if (!peer) return Promise.reject(new Error(`Cannot send: unknown peer "${to}"`));
    const out = relayed ? this.wrapForRelay(to, frame) : frame;
    if (out.byteLength > this.maxMessageBytesFor(peer)) {
      return Promise.reject(new Error(`Unreliable binary message too large: ${out.byteLength} bytes`));
    }
    this.trySend(peer.dcUnreliable, exactBuffer(out), true);
    return Promise.resolve();
  }

  /**
   * Bytes for this peer's reliable channel that are still waiting: in the queue plus in the
   * channel's own buffer. For a relayed player: what waits for its relay, and towards it.
   */
  getReliableBacklog(to: PlayerId): number {
    const relayed = this.relayed.get(to);
    const peer = relayed ? this.relayFor(to) : this.peers.get(to);
    if (!peer) return 0;
    let waiting = 0;
    if (relayed) for (const lane of Object.values(relayed.lanes)) for (const send of lane.waiting) waiting += byteLengthOf(send.payload);
    return waiting + (peer.sendQueue?.pendingBytes ?? 0) + (peer.dcReliable?.bufferedAmount ?? 0);
  }

  /** Largest single message that can be sent to this peer (configured limit, capped by what the connection reports). */
  getMaxMessageBytes(to: PlayerId): number {
    if (this.relayed.has(to)) {
      // Leave room for the relay header, so that a full-size message is not split on the way
      const via = this.relayFor(to);
      return (via ? this.maxMessageBytesFor(via) : this.flowControl.maxMessageBytes) - relayOverheadBytes(to);
    }
    const peer = this.peers.get(to);
    return peer ? this.maxMessageBytesFor(peer) : this.flowControl.maxMessageBytes;
  }

  /** Route a binary frame kind to a handler (used by the transfer layer). */
  registerFrameHandler(kind: number, handler: FrameHandler): void {
    this.frameHandlers.set(kind, handler);
  }

  private maxMessageBytesFor(peer: PeerInfo): number {
    const reported = peer.rtc.sctp?.maxMessageSize;
    return typeof reported === "number" && reported > 0
      ? Math.min(this.flowControl.maxMessageBytes, reported)
      : this.flowControl.maxMessageBytes;
  }

  private enqueueReliable(peer: PeerInfo, payload: string | ArrayBuffer | Uint8Array, lane: SendLane): Promise<void> {
    const queue = (peer.sendQueue ??= new ReliableSendQueue(() => peer.dcReliable, {
      highWaterMarkBytes: this.flowControl.highWaterMarkBytes,
      lowWaterMarkBytes: this.flowControl.lowWaterMarkBytes,
      pollIntervalMs: QUEUE_POLL_INTERVAL_MS,
    }));
    const content = payload instanceof ArrayBuffer ? new Uint8Array(payload) : payload;
    const max = this.maxMessageBytesFor(peer);
    if (byteLengthOf(content) <= max) {
      return queue.enqueue([typeof content === "string" ? content : exactBuffer(content)], lane);
    }
    let frames: Uint8Array[];
    try {
      peer.nextFragmentId = ((peer.nextFragmentId ?? 0) + 1) >>> 0;
      frames = fragmentMessage(content, peer.nextFragmentId, max);
    } catch (error) {
      return Promise.reject(error);
    }
    return queue.enqueue(frames.map(exactBuffer), lane);
  }

  /** The peer is gone: pending queued sends fail and partial reassemblies are dropped. */
  private releaseQueues(info: PeerInfo): void {
    info.sendQueue?.fail(new Error(`Peer "${info.id}" disconnected before the message was sent`));
    info.sendQueue = undefined;
    info.fragments = undefined;
  }

  private handleFrame(from: PlayerId, frame: Uint8Array, kind?: "unreliable" | "reliable"): void {
    const type = frameKind(frame);
    if (type === FRAME_BINARY) {
      const decoded = decodeBinaryFrame(frame);
      if (decoded) this.bus.emit("binaryPayload", from, toArrayBuffer(decoded.data), decoded.channel);
      return;
    }
    if (type === FRAME_FRAGMENT) {
      this.handleFragment(from, frame, kind);
      return;
    }
    if (type === FRAME_RELAY_LINKS || type === FRAME_RELAY_SEND || type === FRAME_RELAY_DELIVER || type === FRAME_RELAY_ACK) {
      // Without the option, relay frames are ignored: this peer neither relays nor is relayed
      if (!this.relayEnabled) return;
      if (type === FRAME_RELAY_LINKS) this.handleRelayLinks(from, frame);
      else if (type === FRAME_RELAY_SEND) this.forwardRelayed(from, frame, kind);
      else if (type === FRAME_RELAY_ACK) this.handleRelayAck(from, frame);
      else this.acceptRelayed(from, frame, kind);
      return;
    }
    const handler = this.frameHandlers.get(type);
    if (handler) handler(from, frame);
    else if (this.debug.enabled) console.debug("[p2play] parse dropped: invalid binary frame");
  }

  /** Reassemble a message that was split by the sender, then process it as if received whole. */
  private handleFragment(from: PlayerId, frame: Uint8Array, kind?: "unreliable" | "reliable"): void {
    // Fragments only make sense on the ordered channel, which is the only one senders split on
    if (kind === "unreliable") return;
    const peer = this.peers.get(from);
    const fragment = decodeFragment(frame);
    if (!peer || !fragment) return;
    const pendingById = (peer.fragments ??= new Map());
    let pending = pendingById.get(fragment.messageId);
    if (!pending) {
      if (fragment.index !== 0) return;
      pending = { count: fragment.count, isText: fragment.isText, parts: [], bytes: 0 };
      pendingById.set(fragment.messageId, pending);
    }
    // `maxReassembledBytes` bounds what one peer can make us hold: the message itself, and
    // every message of that peer being reassembled at the same time (normal and bulk lanes).
    let held = fragment.part.byteLength;
    for (const other of pendingById.values()) held += other.bytes;
    // The channel is ordered: anything out of sequence, empty or oversized is not ours to fix
    if (fragment.index !== pending.parts.length || fragment.count !== pending.count || fragment.part.byteLength === 0 || held > this.flowControl.maxReassembledBytes) {
      pendingById.delete(fragment.messageId);
      if (this.debug.enabled) console.debug("[p2play] fragmented message dropped from", from);
      return;
    }
    pending.parts.push(fragment.part);
    pending.bytes += fragment.part.byteLength;
    if (pending.parts.length < pending.count) return;
    pendingById.delete(fragment.messageId);
    const whole = new Uint8Array(pending.bytes);
    let offset = 0;
    for (const part of pending.parts) {
      whole.set(part, offset);
      offset += part.byteLength;
    }
    this.onMessage(from, pending.isText ? decodeText(whole) : whole.buffer, kind);
  }

  private trySend(dc: RTCDataChannel | undefined, payload: string | ArrayBuffer, applyBackpressure: boolean): boolean {
    if (!dc || dc.readyState !== "open") return false;
    if (applyBackpressure && this.backpressure.strategy !== "off" && dc.bufferedAmount > this.backpressure.thresholdBytes) return false;
    if (typeof payload === "string") {
      dc.send(payload);
    } else {
      dc.send(payload);
    }
    return true;
  }

  private pushOutbox(peer: PeerInfo, payload: string | ArrayBuffer, message: NetMessage, kind: "unreliable" | "reliable") {
    const outbox = kind === "unreliable" ? peer.outboxUnreliable : peer.outboxReliable;
    if (this.backpressure.strategy === "coalesce-moves" && message.t === "move") {
      const box = outbox as (string | ArrayBuffer)[];
      for (let i = box.length - 1; i >= 0; i--) {
        const prev = box[i];
        try {
          const txt = typeof prev === 'string' ? prev : new TextDecoder().decode(prev as ArrayBuffer);
          const parsed = JSON.parse(txt);
          if (parsed && parsed.t === 'move') { box[i] = payload; return; }
        } catch (error) {
          if (this.debug.enabled) {
            console.debug(`Invalid message in outbox, skipping coalesce:`, error);
          }
        }
      }
    }
    if (this.backpressure.strategy === "drop-moves" && message.t === "move") {
      const buffered = peer.dcUnreliable?.bufferedAmount ?? 0;
      if (buffered > this.backpressure.thresholdBytes) return;
    }
    outbox!.push(payload);
  }

  private sizeOf(payload: string | ArrayBuffer): number {
    if (typeof payload === "string") return new TextEncoder().encode(payload).length;
    return (payload as ArrayBuffer).byteLength;
  }

  private maybeDebug(info: SendDebugInfo) {
    if (!this.debug.enabled) return;
    try { this.debug.onSend?.(info); } catch {}
  }

  private startPingLoop() {
    if (this.pingIntervalId) clearInterval(this.pingIntervalId);
    this.pingIntervalId = setInterval(() => {
      const ts = performance.now();
      const ping = JSON.stringify({ t: "ping", ts });
      for (const peer of this.peers.values()) {
        if (peer.dcUnreliable?.readyState === "open") peer.dcUnreliable.send(ping);
      }
      for (const target of this.relayed.keys()) {
        try { this.sendProbe(target, ping); } catch {}
      }
    }, this.pingIntervalMs);
  }

  private getMaxRemotePeers(): number {
    if (!this.maxPlayers) return Number.POSITIVE_INFINITY;
    return Math.max(0, this.maxPlayers - 1);
  }

  /**
   * Remote slots in use: connected peers, pending attempts (both sides) and relayed players, to
   * avoid overshooting capacity. `except`: a player whose own slot must not count against it.
   */
  private getInUseRemoteSlots(except?: PlayerId): number {
    let slots = this.peers.size + this.pendingInitiators.size + this.pendingResponders.size;
    // A relayed player whose direct connection is being attempted is already counted
    for (const id of this.relayed.keys()) if (!this.currentConnection(id)) slots++;
    if (except !== undefined && (this.relayed.has(except) || this.currentConnection(except))) slots--;
    return slots;
  }
}

