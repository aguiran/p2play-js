import { EventBus } from "../events/EventBus.js";
import { BACKPRESSURE_THRESHOLD_BYTES, CONNECT_TIMEOUT_MS, MAX_MESSAGE_BYTES, MAX_REASSEMBLED_BYTES, OFFER_RETRY_DELAY_MS, PENDING_OFFER_TIMEOUT_MS, PING_INTERVAL_MS, QUEUE_POLL_INTERVAL_MS, RELIABLE_HIGH_WATER_MARK_BYTES, RELIABLE_LOW_WATER_MARK_BYTES } from "../defaults.js";
import { BackpressureOptions, BackpressureStrategy, DebugOptions, FlowControlOptions, NetMessage, NetMessageMeta, PeerConnectionStatus, PlayerId, PeerTimingOptions, SendDebugInfo, SendOptions, SerializationStrategy } from "../types.js";
import { createSerializer, Serializer } from "./serialization.js";
import { ReliableSendQueue, SendLane } from "./ReliableSendQueue.js";
import { isSafePlayerId } from "./netMessageGuards.js";
import { byteLengthOf, decodeBinaryFrame, decodeFragment, decodeText, encodeBinaryFrame, exactBuffer, fragmentMessage, frameKind, isFrame, toArrayBuffer, FRAME_BINARY, FRAME_FRAGMENT } from "./frames.js";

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

constructor(bus: EventBus, signaling: SignalingAdapter, serializationStrategy: SerializationStrategy = "json", iceServers?: RTCIceServer[], debug?: DebugOptions, backpressure?: BackpressureOptions, maxPlayers?: number, timing?: PeerTimingOptions, flowControl?: FlowControlOptions) {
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
  }

  getPeerIds(): PlayerId[] {
    return Array.from(this.peers.keys());
  }

  /** Peers whose connection is established (the ones announced by `peerJoin` and not gone since). */
  getConnectedPeerIds(): PlayerId[] {
    return [...this.peers.values()].filter((info) => info.joined).map((info) => info.id);
  }

  /** Last roster received from the signaling server. */
  getRoster(): PlayerId[] {
    return [...this.lastRoster];
  }

  getConnectionStatus(id: PlayerId): PeerConnectionStatus {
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
      for (const [pid, info] of [...this.peers.entries()]) {
        if (!rosterSet.has(pid)) {
          try { info.rtc.close(); } catch {}
          this.peers.delete(pid);
          this.releaseQueues(info);
          removedPeers = true;
          if (info.joined) this.bus.emit("peerLeave", pid);
        }
      }
      // Closing a connection locally fires no connectionstatechange: re-elect here,
      // otherwise a host that left through the roster would stay host forever.
      if (removedPeers) this.electHost();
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
        // Capacity check: do not initiate beyond max remote peers allowed
        if (this.getInUseRemoteSlots() >= this.getMaxRemotePeers()) {
          if (this.maxPlayers) this.bus.emit("maxCapacityReached", this.maxPlayers);
          continue;
        }
        // Deterministic initiation: only smaller id (same order as host election) initiates towards bigger id
        if (this.comparePlayerIds(this.localId, pid) < 0) {
          this.createOfferTo(pid).catch(() => {});
        }
      }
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
        const replacedSlots = !info && this.pendingResponders.has(from) ? 1 : 0;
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
          const list = this.bufferedRemoteIce.get(from) ?? [];
          list.push(candidate);
          this.bufferedRemoteIce.set(from, list);
        } else {
          await this.safeAddIceCandidate(info, candidate);
        }
      } else {
        // buffer until peer is known
        const list = this.bufferedRemoteIce.get(from) ?? [];
        list.push(candidate);
        this.bufferedRemoteIce.set(from, list);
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
          this.electHost();
          this.bus.emit("peerJoin", info.id);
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
        if (existed && info.joined) {
          info.joined = false;
          this.bus.emit("peerLeave", info.id);
        }
        // host migration: if we lost host, re-elect
        if (this.hostId === info.id) {
          this.hostId = undefined;
          this.electHost();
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
    dc.onmessage = (ev) => this.onMessage(info.id, ev.data, kind);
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
      if (this.getInUseRemoteSlots() >= this.getMaxRemotePeers()) return;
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
    try { info.rtc.close(); } catch {}
    if (info.joined) {
      info.joined = false;
      this.bus.emit("peerLeave", info.id);
    }
    if (this.hostId === info.id) this.hostId = undefined;
    this.electHost();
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
    for (const [pid, info] of [...this.peers.entries()]) {
      try { info.rtc.close(); } catch {}
      this.peers.delete(pid);
      this.releaseQueues(info);
      if (info.joined) this.bus.emit("peerLeave", pid);
    }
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
        try { this.getPeer(from)?.dcUnreliable?.send(JSON.stringify({ t: "pong", ts: m.ts })); } catch {}
        return;
      }
      if (m.t === "pong" && typeof m.ts === "number") {
        const now = performance.now();
        const rtt = now - m.ts;
        const peer = this.getPeer(from);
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
    this.bufferedRemoteIce.clear();
    this.hostId = undefined;
    this.hostConfirmedWithPeers = false;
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
    this.maybeDebug({ type: "broadcast", to: "all", payloadBytes: this.sizeOf(payload), delivered, queued, channel: kind, serialization: this.serializationStrategy, timestamp: performance.now() });
  }

  send(to: PlayerId, message: NetMessage, options?: SendOptions): void {
    const peer = this.peers.get(to);
    const payload = this.serializer.encode(message);
    const kind = this.pickChannel(message, options);
    let delivered = 0, queued = 0;
    if (peer && kind === "reliable" && this.flowControl.reliable) {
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
    const peer = this.peers.get(to);
    if (!peer) return Promise.reject(new Error(`Cannot send: unknown peer "${to}"`));
    let frame: Uint8Array;
    try {
      frame = encodeBinaryFrame(channel, data);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.sendBinaryFrame(peer, frame, options);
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
    const sends = [...this.peers.values()].map((peer) => this.sendBinaryFrame(peer, frame, options));
    return Promise.allSettled(sends).then(() => undefined);
  }

  private sendBinaryFrame(peer: PeerInfo, frame: Uint8Array, options?: { unreliable?: boolean }): Promise<void> {
    if (!options?.unreliable) return this.enqueueReliable(peer, frame, "normal");
    if (frame.byteLength > this.maxMessageBytesFor(peer)) {
      return Promise.reject(new Error(`Unreliable binary message too large: ${frame.byteLength} bytes`));
    }
    this.trySend(peer.dcUnreliable, exactBuffer(frame), true);
    return Promise.resolve();
  }

  /** Bytes for this peer's reliable channel that are still waiting: in the queue plus in the channel's own buffer. */
  getReliableBacklog(to: PlayerId): number {
    const peer = this.peers.get(to);
    if (!peer) return 0;
    return (peer.sendQueue?.pendingBytes ?? 0) + (peer.dcReliable?.bufferedAmount ?? 0);
  }

  /** Largest single message that can be sent to this peer (configured limit, capped by what the connection reports). */
  getMaxMessageBytes(to: PlayerId): number {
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
    }, this.pingIntervalMs);
  }

  private getMaxRemotePeers(): number {
    if (!this.maxPlayers) return Number.POSITIVE_INFINITY;
    return Math.max(0, this.maxPlayers - 1);
  }

  private getInUseRemoteSlots(): number {
    // Count connected peers plus pending attempts (both sides) to avoid overshooting capacity
    return this.peers.size + this.pendingInitiators.size + this.pendingResponders.size;
  }
}

