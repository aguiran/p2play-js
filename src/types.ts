export type ConflictResolution = "timestamp";
export type SerializationStrategy = "json" | "binary-min";

export interface GameLibOptions {
  maxPlayers?: number;
  conflictResolution?: ConflictResolution;
  serialization?: SerializationStrategy;
  iceServers?: RTCIceServer[]; // STUN/TURN configuration
  cleanupOnPeerLeave?: boolean; // if true and we are host: remove leaving player and broadcast state
  debug?: DebugOptions;
  backpressure?: BackpressureOptions; // send-rate control strategy
  pingOverlay?: {
    enabled?: boolean;
    position?: "top-left" | "top-right" | "bottom-left" | "bottom-right";
    canvas?: HTMLCanvasElement | null;
  };
  /** Movement system configuration (interpolation/extrapolation) */
  movement?: MovementOptions;
  /** Override P2P timing (offer timeout, ping interval). Defaults from internal constants if omitted. Use positive values. */
  timing?: PeerTimingOptions;
  /** Flow control of the reliable channel (send queue, large messages). Everything is opt-in. */
  flowControl?: FlowControlOptions;
  /** File / blob transfers (`multiplayer.transfers`). */
  transfers?: TransferOptions;
  /** Relay through a common peer for players who cannot connect directly. Opt-in. */
  relay?: RelayOptions;
}

/**
 * Relay for two players of a room who cannot establish a direct connection (strict NAT or
 * firewall, no TURN server). When both are connected to a third player, that one passes their
 * messages on: the host when it is connected to both, otherwise the common peer with the
 * smallest id. A relayed player is a regular peer for the application (`peerJoin`, state, moves,
 * payloads, binary messages, transfers); only voice needs a direct connection.
 *
 * Every player of the room must enable it: a player that does not is never relayed nor used as
 * a relay. A room of two has no third player to relay: it still needs a TURN server.
 */
export interface RelayOptions {
  /** Default: false. */
  enabled?: boolean;
  /**
   * How long (ms) a player listed by the roster may stay without a direct connection before its
   * messages go through a relay. The direct connection keeps being attempted and takes over as
   * soon as it is established. Default: 3000.
   */
  delayMs?: number;
}

/**
 * Flow control of the reliable DataChannel. The queue is always used by `sendReliable`,
 * `sendBinary` and transfers; `reliable: true` also routes every other reliable message through it.
 */
export interface FlowControlOptions {
  /**
   * Route all reliable game messages (`sendPayload`, `broadcastPayload`, state, inventory...) through
   * the flow-controlled queue, and split those larger than `maxMessageBytes`. Default: false
   * (they are handed to the DataChannel immediately, as before).
   */
  reliable?: boolean;
  /** Queued messages wait while the channel's `bufferedAmount` is at or above this. Default: 1048576 (1 MiB). */
  highWaterMarkBytes?: number;
  /** Bulk data (transfers) only goes out while `bufferedAmount` is under this. Default: 262144 (256 KiB). */
  lowWaterMarkBytes?: number;
  /**
   * Largest single DataChannel message. Larger queued messages are split and reassembled by the receiver.
   * Capped by the connection's own limit when the browser reports it. Default: 65536 (64 KiB).
   */
  maxMessageBytes?: number;
  /** Largest message accepted for reassembly from a peer; bigger ones are dropped. Default: 16777216 (16 MiB). */
  maxReassembledBytes?: number;
}

/** Options of `sendBinary` / `broadcastBinary`. */
export interface BinarySendOptions {
  /**
   * Send on the unreliable channel: no queue, no retransmission, dropped when the channel is not
   * open, and the data must fit in one message (`maxMessageBytes`). Default: false.
   */
  unreliable?: boolean;
}

export interface SendDebugInfo {
  type: "broadcast" | "send";
  to: PlayerId | "all";
  payloadBytes: number;
  delivered: number;
  queued: number;
  channel: "reliable" | "unreliable";
  serialization: SerializationStrategy;
  timestamp: number;
}

export interface DebugOptions {
  enabled?: boolean;
  onSend?: (info: SendDebugInfo) => void;
}

export interface SendOptions {
  /** Force sending via the unreliable DataChannel (no retransmission). By default, only move/ping use unreliable. */
  unreliable?: boolean;
}

export type BackpressureStrategy = "off" | "drop-moves" | "coalesce-moves";
export interface BackpressureOptions {
  strategy?: BackpressureStrategy;
  thresholdBytes?: number; // bufferedAmount threshold triggering the strategy (default: 262144 = 256KB)
}

/**
 * P2P timing overrides. Use positive values.
 */
export interface PeerTimingOptions {
  /** Timeout for pending WebRTC offer (ms). Past it the offer is dropped, then sent again while the roster still lists the peer. Default: 30000. */
  pendingOfferTimeoutMs?: number;
  /** Interval between P2P ping messages (ms). Default: 2000. */
  pingIntervalMs?: number;
  /**
   * Deadline (ms) for a connection whose offer has been answered to actually reach "connected".
   * Past it the attempt is dropped (and offered again by the initiating side). Default: 30000.
   */
  connectTimeoutMs?: number;
  /**
   * Delay (ms) before offering again to a roster peer whose attempt was dropped
   * (unanswered offer, connection timeout or failure). Default: 1000.
   */
  offerRetryDelayMs?: number;
  /**
   * How long (ms) a peer elected host without holding the room's state waits for another peer
   * to hand that state over, before treating its own state as the room's. Default: 2000.
   */
  stateHandoverTimeoutMs?: number;
}

export type PlayerId = string;

export interface PlayerState {
  id: PlayerId;
  position: { x: number; y: number; z?: number };
  velocity?: { x: number; y: number; z?: number };
  /**
   * Orientation as Euler angles in radians, optional. The library only carries and smooths the
   * three angles; the axis order is the game's choice (e.g. three.js default "XYZ"). A game that
   * only turns around the vertical axis sends that one (e.g. `{ x: 0, y: angle, z: 0 }`).
   */
  rotation?: { x: number; y: number; z: number };
}

export interface InventoryItem {
  id: string;
  type: string;
  quantity: number;
}

export interface InventoryState {
  [playerId: PlayerId]: InventoryItem[];
}

export interface GameObjectState {
  id: string;
  kind: string;
  data: Record<string, unknown>;
}

export interface GlobalGameState {
  players: Record<PlayerId, PlayerState>;
  inventories: InventoryState;
  objects: Record<string, GameObjectState>;
  tick: number;
}

export interface StateDelta {
  tick: number;
  changes: Array<{
    path: string; // e.g. players.<id>.position
    value: unknown;
  }>;
}

export interface NetMessageBase {
  t: string; // message type
  ts: number; // sender timestamp
  from: PlayerId;
  seq?: number; // per-sender monotonic sequence for dedup/ordering
  /** @deprecated Never read. Relaying (`relay` option) happens below the messages and is limited to one hop. */
  ttl?: number;
}

export interface MoveMessage extends NetMessageBase {
  t: "move";
  position: { x: number; y: number; z?: number };
  velocity?: { x: number; y: number; z?: number };
  /** Euler angles in radians (see `PlayerState.rotation`). Ignored by receivers unless x, y and z are all finite numbers. */
  rotation?: { x: number; y: number; z: number };
}

export interface InventoryUpdateMessage extends NetMessageBase {
  t: "inventory";
  items: InventoryItem[];
}

export interface ObjectTransferMessage extends NetMessageBase {
  t: "transfer";
  to: PlayerId;
  item: InventoryItem;
}

export interface FullStateMessage extends NetMessageBase {
  t: "state_full";
  state: GlobalGameState;
  /**
   * Set by a host that does not hold the room's state yet (it just entered a room where others
   * already were). Peers that hold the state do not apply it: they answer with their own.
   */
  unsynced?: boolean;
  /** Set on the state sent in answer to an `unsynced` host. */
  handover?: boolean;
}

export interface DeltaStateMessage extends NetMessageBase {
  t: "state_delta";
  delta: StateDelta;
}

// Generic payload sharing (application-defined content)
export interface SharedPayloadMessage extends NetMessageBase {
  t: "payload";
  payload: unknown;
  channel?: string; // optional routing hint for applications
}

// Consensus-related messages intentionally omitted

export type NetMessage =
  | MoveMessage
  | InventoryUpdateMessage
  | ObjectTransferMessage
  | FullStateMessage
  | DeltaStateMessage
  | SharedPayloadMessage;

/** How a network message reached us. */
export interface NetMessageMeta {
  /** True when the message arrived on the reliable (ordered, exactly-once) DataChannel. */
  reliable?: boolean;
}

export type EventHandlerMap = {
  /** `rotation` is passed only when the move carried a valid one (as received, not smoothed). */
  playerMove: (playerId: PlayerId, position: { x: number; y: number; z?: number }, rotation?: { x: number; y: number; z: number }) => void;
  inventoryUpdate: (playerId: PlayerId, inventory: InventoryItem[]) => void;
  objectTransfer: (fromPlayer: PlayerId, toPlayer: PlayerId, item: InventoryItem) => void;
  stateSync: (state: GlobalGameState) => void;
  stateDelta: (delta: StateDelta) => void;
  peerJoin: (playerId: PlayerId) => void;
  peerLeave: (playerId: PlayerId) => void;
  ping: (playerId: PlayerId, ms: number) => void;
  sharedPayload: (from: PlayerId, payload: unknown, channel?: string) => void;
  /** Raw bytes sent by a peer with `sendBinary` / `broadcastBinary`. */
  binaryPayload: (from: PlayerId, data: ArrayBuffer, channel?: string) => void;
  netMessage: (msg: NetMessage, meta?: NetMessageMeta) => void;
  hostChange: (hostId: PlayerId) => void;
  maxCapacityReached: (maxPlayers: number) => void;
  /** The signaling server sent the list of players present in the room (local player included when the server lists it). */
  roster: (roster: PlayerId[]) => void;
  /** The connection to the room changed: see `ConnectionState`. Also available from `getConnectionState()`. */
  connectionState: (state: ConnectionState) => void;
};

/**
 * Where the connection to another player stands: "connected" (direct, usable), "relayed"
 * (usable through a common peer, with the `relay` option), "connecting" (offer sent or being
 * answered, not usable yet) or "none" (nothing in progress).
 */
export type PeerConnectionStatus = "connected" | "relayed" | "connecting" | "none";

/** State of the link to the signaling server ("idle": `start()` not called yet). */
export type SignalingStatus = "idle" | "connecting" | "open" | "reconnecting" | "closed";

/**
 * One word for the status line of a game:
 * - "idle": `start()` has not been called;
 * - "connecting": joining the room (signaling server not reached yet, or no roster yet), or other
 *   players are in the room and none is reachable yet;
 * - "alone": in the room, nobody else is;
 * - "connected": at least one other player is reachable (`pending` lists those who are not yet);
 * - "reconnecting": the signaling server was lost and is being reached again (`reconnect: true`);
 * - "disconnected": the signaling server is lost for good (unreachable, or lost without
 *   `reconnect`, or the player id is already in use) and no player is reachable;
 * - "closed": `stop()` was called.
 */
export type ConnectionStatus = "idle" | "connecting" | "alone" | "connected" | "reconnecting" | "disconnected" | "closed";

/** Snapshot of the connection to the room, passed to the `connectionState` event. */
export interface ConnectionState {
  status: ConnectionStatus;
  /**
   * Link to the signaling server. Players already connected stay connected when it is "closed",
   * but nobody can join any more: `status` is then still "connected".
   */
  signaling: SignalingStatus;
  /** Players reachable right now (same as `getPeerIds()`). */
  peers: PlayerId[];
  /** Those of `peers` reached through a common peer rather than directly (`relay` option). */
  relayed: PlayerId[];
  /** Players the roster lists who are not reachable yet. */
  pending: PlayerId[];
  /**
   * Last error code of the signaling layer while it applies: "signaling_unreachable",
   * "duplicate_id", or a code sent by the server (e.g. "auth_required").
   */
  reason?: string;
}

export type EventName = keyof EventHandlerMap;

// Voice: selective peer audio over existing RTCPeerConnections
export type VoiceMode = "talk" | "listen";

export type VoiceState = "connecting" | "connected" | "disconnected" | "failed";

export interface VoiceOptions {
  /** "talk" = bidirectional (sendrecv), "listen" = receive-only (local recvonly, remote sendonly) */
  mode: VoiceMode;
  /** talk only — custom outgoing stream; ignored for listen. Defaults to getUserMedia({ audio: true }). */
  localStream?: MediaStream;
}

export type VoiceEventHandlerMap = {
  remoteStream: (peerId: PlayerId, stream: MediaStream) => void;
  remoteStreamRemoved: (peerId: PlayerId) => void;
  state: (peerId: PlayerId, state: VoiceState) => void;
  error: (peerId: PlayerId, error: Error) => void;
};

export type VoiceEventName = keyof VoiceEventHandlerMap;

// Transfers: files / blobs sent to one peer over the reliable channel
export interface TransferOptions {
  /**
   * Accept incoming transfers without asking. Default: true. Set to false to decide in the
   * `offer` event (`offer.accept()` / `offer.reject()`), e.g. when the data may already be cached.
   */
  autoAccept?: boolean;
  /** Largest incoming transfer accepted (it is held in memory). Default: 67108864 (64 MiB). */
  maxSizeBytes?: number;
  /**
   * Upper bound for the announced sizes of all unfinished incoming transfers together (in
   * progress, waiting for an answer, or kept for a resume): what peers can make this client hold
   * in memory. An offer that does not fit first evicts interrupted transfers kept for a resume
   * (oldest first), then is refused with "busy". Default: 4 × `maxSizeBytes`.
   */
  maxTotalBytes?: number;
  /** Upper bound for the size of a data chunk. Default: whatever fits in one message (`flowControl.maxMessageBytes`). */
  chunkBytes?: number;
  /** How long a sender waits for the receiver to accept or reject (ms). Default: 30000. */
  offerTimeoutMs?: number;
  /** How long the receiver keeps the bytes of an interrupted transfer so it can be resumed (ms). Default: 300000. */
  keepPartialMs?: number;
}

/** What identifies and describes a transfer; `id` is chosen by the sender (e.g. a content hash). */
export interface TransferInfo {
  id: string;
  /** The other side of the transfer */
  peerId: PlayerId;
  direction: "send" | "receive";
  /** Total size in bytes */
  size: number;
  name?: string;
  /** MIME type */
  type?: string;
  /** Free-form JSON description supplied by the sender */
  meta?: unknown;
}

export interface TransferProgress extends TransferInfo {
  /** Bytes handed to the channel (send) or received so far (receive) */
  transferredBytes: number;
}

export interface IncomingTransferOffer extends TransferInfo {
  /** Bytes already held from an earlier, interrupted transfer with the same id and size: the transfer resumes there */
  receivedBytes: number;
  accept(): void;
  reject(reason?: string): void;
}

export interface CompletedTransfer extends TransferInfo {
  /** The received bytes (receiving side only) */
  data?: Uint8Array;
}

export interface FailedTransfer extends TransferProgress {
  /** "peer-left", "rejected: <reason>" (e.g. "rejected: too-large", "rejected: busy"), "cancelled", "timeout", "send-failed", "disposed" */
  reason: string;
}

/** Handle returned by `transfers.send()`. */
export interface OutgoingTransfer {
  readonly id: string;
  readonly peerId: PlayerId;
  readonly size: number;
  /** Resolves when the receiver has confirmed every byte; rejects when the transfer fails or is cancelled */
  readonly done: Promise<void>;
  /** Bytes handed to the channel so far */
  readonly sentBytes: number;
  cancel(): void;
}

export type TransferEventHandlerMap = {
  /** Incoming transfer announced by a peer (also emitted when auto-accepted) */
  offer: (offer: IncomingTransferOffer) => void;
  progress: (progress: TransferProgress) => void;
  complete: (transfer: CompletedTransfer) => void;
  error: (failure: FailedTransfer) => void;
};

export type TransferEventName = keyof TransferEventHandlerMap;

// Movement: configuration options for smoothing and extrapolation
export interface MovementOptions {
  /** Maximum speed bound in units per second */
  maxSpeed?: number;
  /** Smoothing factor [0..1] applied each tick during interpolation */
  smoothing?: number;
  /** Max extrapolation window (ms) when an update is late */
  extrapolationMs?: number;
  /** World bounds to constrain positions (3D). depth is optional for back-compat */
  worldBounds?: { width: number; height: number; depth?: number };
  /** If true, disables all clamping against world bounds (infinite/open world) */
  ignoreWorldBounds?: boolean;
  /** Sphere radius for player-player collisions */
  playerRadius?: number;
  /**
   * Explicit world box, per axis; takes precedence over `worldBounds` (whose box starts at 0).
   * It can be centred on 0 or negative, and an axis without `min`/`max` is free. A function
   * gives a box per player (e.g. the room the player is in); `undefined` means no bound.
   */
  worldBox?: WorldBox | ((player: PlayerState) => WorldBox | undefined);
  /**
   * Axes of the ground plane. "xy" (default): z is the third axis, as before. "xz": players walk
   * on x/z and y is the vertical axis. Used by the "slide" collision mode, which works in that plane.
   */
  groundAxes?: "xy" | "xz";
  /**
   * How remote players move between two updates. "extrapolate" (default): the received position
   * is applied at once, then prolonged along the velocity. "smooth": the displayed position
   * glides towards the received one (prolonged along the velocity for `extrapolationMs` at most)
   * and `getState()` exposes that displayed position. A received `rotation` is applied at once
   * with "extrapolate"; with "smooth", each angle turns towards the received one by the shortest
   * way (across ±π) with the same `smoothingTimeMs`, and `getState()` exposes the displayed angles.
   */
  remoteMotion?: "extrapolate" | "smooth";
  /** "smooth" only: time constant (ms) of the glide towards the received position (and rotation). Default: 100. */
  smoothingTimeMs?: number;
  /**
   * Distance beyond which a move is a teleport rather than a walk (respawn, room change). With
   * "smooth", a remote player further than this from its received position jumps to it instead
   * of gliding (its rotation too). With the "slide" collision mode, a local step longer than this is not swept
   * against the other players. Default: no limit.
   */
  snapDistance?: number;
  /** Player-player collision behaviour. Default: `{ mode: "push" }`, as before. */
  collision?: CollisionOptions;
}

/** Axis-aligned box; a missing bound leaves that side open. */
export interface WorldBox {
  minX?: number;
  maxX?: number;
  minY?: number;
  maxY?: number;
  minZ?: number;
  maxZ?: number;
}

export interface CollisionOptions {
  /**
   * "push" (default): the local player is pushed straight out of any other player's sphere (3D).
   * "slide": in the ground plane, the local player is stopped at the edge of the other player's
   * disc and slides along it; it is never moved when it is not getting closer, and it stays in
   * place rather than being squeezed between two players. "off": no player-player collision.
   */
  mode?: "push" | "slide" | "off";
  /**
   * Return false for pairs that must not collide: another room or floor, a spectator, a
   * team-mate... Called with the local player and each other player, in every mode.
   */
  filter?: (local: PlayerState, other: PlayerState) => boolean;
  /**
   * Called when a collision moved the local player, to check the corrected position against the
   * application's level (walls, floors). Return a position to use instead, `false` to send the
   * player back to its previous position, or nothing to accept the correction.
   */
  validatePosition?: (
    candidate: { x: number; y: number; z?: number },
    context: { previous: { x: number; y: number; z?: number }; player: PlayerState }
  ) => { x: number; y: number; z?: number } | boolean | null | undefined | void;
}

