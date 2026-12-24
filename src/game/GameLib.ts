import { EventBus } from "../events/EventBus.js";
import { PeerManager, SignalingAdapter } from "../net/PeerManager.js";
import { PingOverlay } from "../overlay/PingOverlay.js";
import { StateManager } from "../sync/StateManager.js";
import { VoiceManager } from "../voice/VoiceManager.js";
import { TransferManager } from "../transfer/TransferManager.js";
import { MovementSystem } from "./MovementSystem.js";
import { toArrayBuffer, toBytes } from "../net/frames.js";
import { isValidNetMessage, readRotation } from "../net/netMessageGuards.js";
import { STATE_HANDOVER_TIMEOUT_MS } from "../defaults.js";
import {
  BinarySendOptions,
  ConnectionState,
  ConnectionStatus,
  DeltaStateMessage,
  EventHandlerMap,
  EventName,
  FullStateMessage,
  GameLibOptions,
  GlobalGameState,
  InventoryItem,
  InventoryUpdateMessage,
  MoveMessage,
  NetMessage,
  NetMessageMeta,
  ObjectTransferMessage,
  PeerConnectionStatus,
  PlayerId,
  SendOptions,
  SharedPayloadMessage,
  SignalingStatus,
} from "../types.js";

export class P2PGameLibrary {
  private readonly bus = new EventBus();
  private readonly state: StateManager;
  private readonly peers: PeerManager;
  /** Absent when there is no canvas to draw on (no `pingOverlay.canvas` and no DOM: Node, workers). */
  private overlay: PingOverlay | undefined;
  private readonly movement: MovementSystem;
  /** Selective peer voice (`talk` / `listen`) over the existing peer connections. */
  readonly voice: VoiceManager;
  /** File / blob transfers to a peer, with progress and resume, over the reliable channel. */
  readonly transfers: TransferManager;
  private readonly localId: PlayerId;
  private readonly signaling: SignalingAdapter;
  private readonly options: Required<Pick<GameLibOptions, "conflictResolution" | "maxPlayers">> & GameLibOptions;
  private readonly unsubs: Array<() => void> = [];
  private disposed = false;
  /**
   * True once this peer holds the room's shared state: it was alone when it entered the room,
   * or it has applied the state of a peer that held it. Until then its own state is not
   * authoritative, even if it is elected host (see "State authority and host changes" in the README).
   */
  private synced = false;
  /** A roster has been received since the room was (re)joined */
  private rosterSeen = false;
  /** Elected host without the room's state: deadline for a peer to hand it over */
  private handoverTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly handoverTimeoutMs: number;
  /** Peers already answered with our state on their current connection */
  private readonly handedOverTo = new Set<PlayerId>();
  /** Players who left and whose entries the host must remove (`cleanupOnPeerLeave`) */
  private readonly pendingCleanup = new Set<PlayerId>();
  /** Link to the signaling server, as reported by the adapter (or deduced when it does not report it) */
  private signalingStatus: SignalingStatus = "idle";
  private signalingReason: string | undefined;
  /** Last connection state emitted (JSON), to emit `connectionState` only when something changed */
  private lastConnectionState = "";

  constructor(options: GameLibOptions & { signaling: SignalingAdapter }) {
    this.signaling = options.signaling;
    this.options = {
      maxPlayers: options.maxPlayers ?? 4,
      conflictResolution: options.conflictResolution ?? "timestamp",
      ...options,
    };

    this.state = new StateManager(
      this.bus,
      this.options.conflictResolution,
      () => this.localId,
      options.debug
    );

    this.peers = new PeerManager(
      this.bus,
      options.signaling,
      options.serialization ?? "json",
      options.iceServers,
      options.debug,
      options.backpressure,
      this.options.maxPlayers,
      options.timing,
      options.flowControl,
      options.relay
    );
    this.localId = options.signaling.localId;

    this.voice = new VoiceManager(this.peers, this.bus);
    this.transfers = new TransferManager(this.peers, this.bus, options.transfers);
    this.handoverTimeoutMs = options.timing?.stateHandoverTimeoutMs ?? STATE_HANDOVER_TIMEOUT_MS;
    this.overlay = this.createOverlay();
    this.movement = new MovementSystem(this.bus, () => this.state.getState(), this.options.movement ?? {}, () => this.localId);

    // Route network messages to state manager
    this.unsubs.push(this.bus.on("netMessage", (msg: NetMessage, meta?: NetMessageMeta) => this.routeNetMessage(msg, meta)));

    // Entering a room where nobody else is: our state is the room's state
    this.unsubs.push(this.bus.on("roster", (roster: PlayerId[]) => {
      if (this.rosterSeen) return;
      this.rosterSeen = true;
      if (roster.every((id) => id === this.localId)) this.synced = true;
    }));

    // When we become host, push a full state to stabilize all peers. A host that does not
    // hold the room's state yet (newcomer or returning player with the smallest id) marks it
    // "unsynced": peers that hold the state keep theirs and hand it over instead.
    this.unsubs.push(this.bus.on("hostChange", (hostId: PlayerId) => {
      if (hostId !== this.localId) {
        this.stopHandoverTimer();
        this.pendingCleanup.clear(); // the new host cleans up
        return;
      }
      // Players who left while the host was leaving too (or was the one leaving)
      this.flushCleanup();
      this.broadcastHostState();
      if (!this.synced && this.peers.getConnectedPeerIds().length > 0) this.startHandoverTimer();
    }));

    // Host: insert joiner into state.players (so the host's own UI is not
    // stuck at N-1), send a state_full to the joiner, and emit stateDelta
    // locally for the host's listeners. The delta is intentionally NOT
    // broadcast: <peerId> is the sender-owned authority for its own
    // players.<peerId> path, and a host-broadcast snapshot at {0,0} would
    // race with the joiner's announcePresence on the unreliable channel
    // (overwriting the real position on other peers).
    this.unsubs.push(this.bus.on("peerJoin", (peerId: PlayerId) => {
      // New connection, possibly a new session of that player (page reload under the
      // same id): its sequence numbers start again, forget the ones seen before.
      this.state.resetPeerSequence(peerId);
      this.handedOverTo.delete(peerId);
      // Host without the room's state: this peer may be the one holding it, give it time to answer
      if (!this.synced && this.peers.getHostId() === this.localId) this.startHandoverTimer();
      // micro-task to let hostChange propagate first
      setTimeout(() => {
        if (this.disposed) return;
        const hostIdNow = this.peers.getHostId();
        if (!hostIdNow || hostIdNow !== this.localId) return;
        // Peer may have disconnected before this deferred task runs.
        if (!this.peers.hasPeer(peerId)) return;
        const st = this.state.getState();
        const isNewPlayer = !st.players[peerId];
        if (isNewPlayer) {
          st.players[peerId] = { id: peerId, position: { x: 0, y: 0 } };
        }
        const fullMsg: FullStateMessage = {
          t: "state_full",
          from: this.localId,
          ts: performance.now(),
          state: this.state.getState(),
        };
        if (!this.synced) fullMsg.unsynced = true;
        this.peers.send(peerId, fullMsg);
        if (isNewPlayer) {
          const delta = this.state.buildDeltaFromPaths([`players.${peerId}`]);
          this.bus.emit("stateDelta", delta);
        }
      }, 0);
    }));

    // Cleanup option: if we are the host, remove the leaving player and broadcast
    this.unsubs.push(this.bus.on("peerLeave", (peerId: PlayerId) => {
      this.state.resetPeerSequence(peerId);
      this.handedOverTo.delete(peerId);
      if (!this.options.cleanupOnPeerLeave) return;
      this.pendingCleanup.add(peerId);
      if (this.peers.getHostId() === this.localId) {
        this.flushCleanup();
      } else {
        // `peerLeave` comes before the election it may trigger: when the leaving player was
        // the host, `hostChange` (emitted right after, synchronously) cleans up if we are
        // elected. Otherwise the cleanup is the host's job: forget it.
        queueMicrotask(() => this.pendingCleanup.clear());
      }
    }));

    // Connection state: registered last, so that it is computed once the handlers above have run
    const refresh = () => this.refreshConnectionState();
    this.unsubs.push(this.bus.on("roster", refresh), this.bus.on("peerJoin", refresh), this.bus.on("peerLeave", refresh));
    this.peers.setReachabilityListener(refresh);
  }

  /**
   * Where the connection to the room stands: one status for the UI ("connecting", "alone",
   * "connected", "reconnecting"...), the link to the signaling server, and the players that are
   * reachable, relayed or still awaited. The `connectionState` event passes the same object
   * each time it changes. Can be called before `start()` and after `stop()`.
   */
  getConnectionState(): ConnectionState {
    const signaling = this.signalingStatus;
    if (this.disposed) return { status: "closed", signaling: signaling === "idle" ? "idle" : "closed", peers: [], relayed: [], pending: [] };
    const peers = this.peers.getConnectedPeerIds();
    const relayed = this.peers.getRelayedPeerIds();
    const reachable = new Set(peers);
    // Without the signaling server the roster is out of date and nobody can connect any more
    const others = signaling === "open" ? this.peers.getRoster().filter((id) => id !== this.localId) : [];
    const pending = others.filter((id) => !reachable.has(id));
    let status: ConnectionStatus;
    if (signaling === "idle") status = "idle";
    else if (signaling === "reconnecting") status = "reconnecting";
    else if (signaling === "closed") status = peers.length > 0 ? "connected" : "disconnected";
    else if (signaling === "connecting" || !this.rosterSeen) status = "connecting";
    else if (peers.length > 0) status = "connected";
    else status = others.length > 0 ? "connecting" : "alone";
    const state: ConnectionState = { status, signaling, peers, relayed, pending };
    if (this.signalingReason !== undefined) state.reason = this.signalingReason;
    return state;
  }

  private refreshConnectionState(): void {
    const state = this.getConnectionState();
    const key = JSON.stringify(state);
    if (key === this.lastConnectionState) return;
    this.lastConnectionState = key;
    this.bus.emit("connectionState", state);
  }

  private setSignalingStatus(status: SignalingStatus, reason?: string): void {
    this.signalingStatus = status;
    this.signalingReason = reason;
    this.refreshConnectionState();
  }

  /** The ping overlay needs a canvas: the one supplied, or one it creates in the page. */
  private createOverlay(): PingOverlay | undefined {
    const options = this.options.pingOverlay;
    if (options?.canvas == null && typeof document === "undefined") {
      if (options?.enabled && this.options.debug?.enabled) console.debug("[p2play] ping overlay disabled: no canvas and no DOM");
      return undefined;
    }
    return new PingOverlay(this.bus, options);
  }

  /** Host-side removal of the players who left (`cleanupOnPeerLeave`), broadcast as one delta. */
  private flushCleanup(): void {
    if (this.pendingCleanup.size === 0) return;
    const st = this.state.getState();
    const paths: string[] = [];
    for (const peerId of this.pendingCleanup) {
      delete st.players[peerId];
      delete st.inventories[peerId];
      paths.push(`players.${peerId}`, `inventories.${peerId}`);
    }
    this.pendingCleanup.clear();
    this.broadcastDelta(this.localId, paths);
  }

  /**
   * Full states received from peers decide whether we hold the room's state:
   * - from a host that does not hold it ("unsynced"): if we do, we keep ours and hand it over.
   *   Same if we are not sure to hold it but ours is more advanced (higher tick: it has seen
   *   changes the host's has not, e.g. we were first in a room that still listed a player
   *   who was gone). Otherwise it is applied as before: nobody has anything better;
   * - a handover answer that comes after we got the state is ignored;
   * - anything else is applied and makes us a holder of the room's state.
   */
  private routeNetMessage(msg: NetMessage, meta?: NetMessageMeta): void {
    if (msg && msg.t === "state_full" && msg.from !== this.localId && isValidNetMessage(msg)) {
      if (msg.unsynced === true) {
        const theirTick = typeof msg.state.tick === "number" ? msg.state.tick : 0;
        if (this.synced || this.state.getState().tick > theirTick) {
          this.handOverState(msg.from);
          return;
        }
      } else if (msg.handover === true && this.synced) {
        return;
      }
      this.state.handleNetMessage(msg, meta);
      if (msg.unsynced !== true) this.becomeSynced();
      return;
    }
    this.state.handleNetMessage(msg, meta);
  }

  /** Send our state to a host that announced it does not hold the room's state (once per connection). */
  private handOverState(to: PlayerId): void {
    if (this.handedOverTo.has(to) || !this.peers.hasPeer(to)) return;
    this.handedOverTo.add(to);
    const msg: FullStateMessage = { t: "state_full", from: this.localId, ts: performance.now(), state: this.state.getState(), handover: true };
    this.peers.send(to, msg);
  }

  /** We now hold the room's state; if we are the host, everyone is realigned on it. */
  private becomeSynced(): void {
    if (this.synced) return;
    this.synced = true;
    this.stopHandoverTimer();
    if (this.peers.getHostId() === this.localId && this.peers.getPeerIds().length > 0) this.broadcastHostState();
  }

  private startHandoverTimer(): void {
    this.stopHandoverTimer();
    this.handoverTimer = setTimeout(() => {
      this.handoverTimer = undefined;
      // Nobody handed a state over (peers running an older version, or as new as we are):
      // ours becomes the room's state, as it always did before.
      this.becomeSynced();
    }, this.handoverTimeoutMs);
  }

  private stopHandoverTimer(): void {
    if (this.handoverTimer !== undefined) {
      clearTimeout(this.handoverTimer);
      this.handoverTimer = undefined;
    }
  }

  /** The host's own full-state broadcast, marked "unsynced" while we do not hold the room's state. */
  private broadcastHostState(): void {
    const msg: FullStateMessage = { t: "state_full", from: this.localId, ts: performance.now(), seq: this.nextSeq(this.localId), state: this.state.getState() };
    if (!this.synced) msg.unsynced = true;
    this.peers.broadcast(msg);
    this.bus.emit("stateSync", this.state.getState());
  }

  stop(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopHandoverTimer();
    this.refreshConnectionState(); // "closed", for whoever still listens
    for (const u of this.unsubs) u();
    this.voice.dispose();
    this.transfers.dispose();
    this.peers.dispose();
    this.signaling?.close?.();
    this.overlay?.dispose();
    this.movement.dispose();
    this.bus.clear();
  }

  async start(): Promise<void> {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    const sig = this.signaling as SignalingAdapter & { setReconnectCallbacks?: (onDisconnect: () => void, onReconnect: () => void) => void };
    // An adapter that reports the state of its link is believed; for the others it is deduced below
    const reportsState = typeof sig.onStateChange === "function";
    this.setSignalingStatus("connecting");
    if (reportsState) {
      sig.onStateChange!((status, reason) => {
        if (!this.disposed) this.setSignalingStatus(status, reason);
      });
    }
    try {
      await this.peers.createOrJoin();
    } catch (error) {
      if (!reportsState && !this.disposed) this.setSignalingStatus("closed");
      throw error;
    }
    if (this.disposed) return;
    if (!reportsState) this.setSignalingStatus("open");
    if (typeof sig.setReconnectCallbacks === "function") {
      sig.setReconnectCallbacks(
        () => {
          // Out of the room: whatever happens there from now on is unknown to us
          this.synced = false;
          this.rosterSeen = false;
          this.stopHandoverTimer();
          if (!reportsState) this.setSignalingStatus("reconnecting");
          this.peers.handleSignalingDisconnect();
          this.refreshConnectionState();
        },
        () => {
          this.state.prepareForResync();
          if (!reportsState) this.setSignalingStatus("open");
        }
      );
    }
  }

  on<N extends EventName>(name: N, fn: EventHandlerMap[N]): () => void {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    return this.bus.on(name, fn);
  }

  /** Returns a deep copy of the current game state. Mutations on this object do not affect the internal state. Use setStateAndBroadcast(), broadcastMove(), announcePresence(), etc. to mutate and sync state. */
  getState(): GlobalGameState {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    return structuredClone(this.state.getState());
  }

  /**
   * Mutate local state at the given paths and broadcast the corresponding delta.
   * The local sender receives a `stateDelta` event too. Returns the paths used
   * for the delta.
   */
  setStateAndBroadcast(selfId: PlayerId, changes: Array<{ path: string; value: unknown }>): string[] {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    this.state.setPathsValues(changes);
    const paths = changes.map((c) => c.path);
    this.broadcastDelta(selfId, paths);
    return paths;
  }

  // Movement API
  /**
   * Send the local player's position, with its velocity and its orientation (`rotation`: Euler
   * angles in radians, axis order chosen by the game) when given. Sending the same position with
   * a new rotation is a valid update (a player who stops and turns). Once the player has a
   * rotation, a move sent without one carries the last one: a move that replaces a queued one
   * (backpressure) or that follows a lost one never loses the orientation. A rotation that is not
   * three finite numbers (or `null`) counts as no rotation.
   */
  broadcastMove(
    selfId: PlayerId,
    position: { x: number; y: number; z?: number },
    velocity?: { x: number; y: number; z?: number },
    rotation?: { x: number; y: number; z: number } | null
  ) {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    const msg: MoveMessage = { t: "move", from: selfId, ts: performance.now(), seq: this.nextSeq(selfId), position, velocity };
    const turned = readRotation(rotation) ?? this.lastRotation(selfId);
    if (turned) msg.rotation = turned;
    this.applyLocalAndBroadcast(msg);
  }

  /** The local player's current rotation (a copy), if it has one. */
  private lastRotation(selfId: PlayerId): { x: number; y: number; z: number } | undefined {
    return readRotation(this.state.getState().players[selfId]?.rotation);
  }

  // Presence API: ensure local player exists (or update position) and broadcast a move to announce presence
  announcePresence(selfId: PlayerId, position: { x: number; y: number; z?: number } = { x: 0, y: 0 }) {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    const msg: MoveMessage = { t: "move", from: selfId, ts: performance.now(), seq: this.nextSeq(selfId), position };
    // Same rule as broadcastMove: a player that has a rotation keeps announcing it
    const turned = this.lastRotation(selfId);
    if (turned) msg.rotation = turned;
    this.applyLocalAndBroadcast(msg);
  }

  // Inventory API
  updateInventory(selfId: PlayerId, items: InventoryItem[], options?: SendOptions) {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    const msg: InventoryUpdateMessage = { t: "inventory", from: selfId, ts: performance.now(), seq: this.nextSeq(selfId), items };
    this.applyLocalAndBroadcast(msg, options);
  }

  // Transfer API
  transferItem(selfId: PlayerId, to: PlayerId, item: InventoryItem, options?: SendOptions) {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    const msg: ObjectTransferMessage = { t: "transfer", from: selfId, ts: performance.now(), seq: this.nextSeq(selfId), to, item };
    this.applyLocalAndBroadcast(msg, options);
  }

  // Generic payload sharing API (broadcast)
  broadcastPayload(selfId: PlayerId, payload: unknown, channel?: string, options?: SendOptions) {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    const msg: SharedPayloadMessage = { t: "payload", from: selfId, ts: performance.now(), seq: this.nextSeq(selfId), payload, channel };
    this.applyLocalAndBroadcast(msg, options);
  }

  // Generic payload sharing API (targeted)
  sendPayload(selfId: PlayerId, to: PlayerId, payload: unknown, channel?: string, options?: SendOptions) {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    // No DataChannel to self: emit locally instead of dropping silently.
    if (to === this.localId) {
      this.bus.emit("sharedPayload", selfId, payload, channel);
      return;
    }
    const msg: SharedPayloadMessage = { t: "payload", from: selfId, ts: performance.now(), seq: this.nextSeq(selfId), payload, channel };
    this.peers.send(to, msg, options);
  }

  /**
   * Send an application payload to one peer on the reliable channel, with flow control:
   * the message waits in a queue while the channel is saturated or not open yet, and is split
   * when larger than the maximum message size (the receiver gets it whole, as `sharedPayload`).
   * Resolves once it has been handed to the DataChannel; rejects if the peer is unknown or
   * leaves first.
   */
  sendReliable(to: PlayerId, payload: unknown, channel?: string): Promise<void> {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    if (to === this.localId) {
      this.bus.emit("sharedPayload", this.localId, payload, channel);
      return Promise.resolve();
    }
    const msg: SharedPayloadMessage = { t: "payload", from: this.localId, ts: performance.now(), seq: this.nextSeq(this.localId), payload, channel };
    return this.peers.sendMessageQueued(to, msg);
  }

  /**
   * Same as `sendReliable` towards every connected peer (the local sender receives
   * `sharedPayload` too, like `broadcastPayload`). Resolves once every copy was handed over
   * or given up (peer left).
   */
  broadcastReliable(payload: unknown, channel?: string): Promise<void> {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    const msg: SharedPayloadMessage = { t: "payload", from: this.localId, ts: performance.now(), seq: this.nextSeq(this.localId), payload, channel };
    const sends = this.peers.getPeerIds().map((id) => this.peers.sendMessageQueued(id, msg));
    this.state.handleNetMessage(msg);
    return Promise.allSettled(sends).then(() => undefined);
  }

  /**
   * Send raw bytes to one peer, without JSON or base64. The receiver gets a `binaryPayload`
   * event with an `ArrayBuffer`. Reliable by default (queued with flow control, any size);
   * `{ unreliable: true }` sends immediately on the unreliable channel (one message, may be lost).
   */
  sendBinary(to: PlayerId, data: ArrayBuffer | ArrayBufferView, channel?: string, options?: BinarySendOptions): Promise<void> {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    const bytes = toBytes(data);
    if (to === this.localId) {
      this.bus.emit("binaryPayload", this.localId, toArrayBuffer(bytes), channel);
      return Promise.resolve();
    }
    return this.peers.sendBinary(to, bytes, channel, options);
  }

  /** Send raw bytes to every connected peer (the local sender receives `binaryPayload` too). */
  broadcastBinary(data: ArrayBuffer | ArrayBufferView, channel?: string, options?: BinarySendOptions): Promise<void> {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    const bytes = toBytes(data);
    const sent = this.peers.broadcastBinary(bytes, channel, options);
    this.bus.emit("binaryPayload", this.localId, toArrayBuffer(bytes), channel);
    return sent;
  }

  /**
   * Bytes still waiting to leave towards a peer on the reliable channel (send queue plus the
   * DataChannel's own buffer). 0 when everything has been sent, or when the peer is unknown.
   */
  getSendBacklog(peerId: PlayerId): number {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    return this.peers.getReliableBacklog(peerId);
  }

  // State sync strategies
  broadcastFullState(selfId: PlayerId) {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    const msg: FullStateMessage = { t: "state_full", from: selfId, ts: performance.now(), seq: this.nextSeq(selfId), state: this.state.getState() };
    // Broadcast first: peers.broadcast() serializes the msg synchronously,
    // so listeners on the local emit cannot mutate the wire payload.
    this.peers.broadcast(msg);
    this.bus.emit("stateSync", this.state.getState());
  }

  broadcastDelta(selfId: PlayerId, paths: string[]) {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    const delta = this.state.buildDeltaFromPaths(paths);
    const msg: DeltaStateMessage = { t: "state_delta", from: selfId, ts: performance.now(), seq: this.nextSeq(selfId), delta };
    this.peers.broadcast(msg);
    this.bus.emit("stateDelta", delta);
  }

  /**
   * Apply a locally-originated NetMessage to the StateManager (mutating state
   * and emitting the corresponding event) and broadcast it to peers. Local
   * application goes through the same path as remote messages. The broadcast
   * runs before handleNetMessage so listeners cannot mutate the wire payload.
   */
  private applyLocalAndBroadcast(msg: NetMessage, options?: SendOptions) {
    this.peers.broadcast(msg, options);
    this.state.handleNetMessage(msg);
  }

  setPingOverlayEnabled(enabled: boolean) {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    // No canvas at construction time (headless): try again now, the page may exist by then
    this.overlay ??= this.createOverlay();
    this.overlay?.setEnabled(enabled);
  }

  // Game loop helpers
  tick(now = performance.now()) {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    this.movement.interpolate(now);
    this.movement.resolveCollisions();
  }

  getHostId(): PlayerId | undefined {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    return this.peers.getHostId();
  }

  /** Players reachable right now: connected directly or, with the `relay` option, through a common peer. */
  getPeerIds(): PlayerId[] {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    return this.peers.getConnectedPeerIds();
  }

  /**
   * Players present in the room according to the signaling server (last roster received; empty
   * before the first one or while signaling is down). Compare with `getPeerIds()` to tell
   * "alone in the room" from "others are here but not connected yet", or with `maxPlayers` to
   * tell that the room holds more players than this client accepts.
   */
  getRoster(): PlayerId[] {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    return this.peers.getRoster();
  }

  /** Where the connection to a player stands: "connected", "relayed", "connecting" or "none". */
  getPeerConnectionStatus(peerId: PlayerId): PeerConnectionStatus {
    if (this.disposed) throw new Error("P2PGameLibrary has been disposed");
    return this.peers.getConnectionStatus(peerId);
  }

  // Sequence generator per local sender
  private seqCounters: Record<string, number> = {};
  private nextSeq(sender: PlayerId): number {
    const v = (this.seqCounters[sender] ?? 0) + 1;
    this.seqCounters[sender] = v;
    return v;
  }
}

