import { ConflictResolver } from "./ConflictResolver.js";
import { applyAtPath, getAtPath, repairStateShape } from "./pathUtils.js";
import {
  ConflictResolution,
  DebugOptions,
  DeltaStateMessage,
  FullStateMessage,
  GlobalGameState,
  NetMessage,
  NetMessageMeta,
  PlayerId,
  PlayerState,
  StateDelta,
} from "../types.js";
import { EventBus } from "../events/EventBus.js";
import { isSafePlayerId, isValidNetMessage, readRotation } from "../net/netMessageGuards.js";

/** A player entry is an object; what it holds beyond that is the application's business. */
function isPlayerEntry(value: unknown): value is PlayerState {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class StateManager {
  private state: GlobalGameState;
  private bus: EventBus;
  private resolver: ConflictResolver;
  private getLocalId: () => PlayerId | undefined;
  private lastAppliedSeq: Map<PlayerId, number> = new Map();
  private debug: DebugOptions;

  constructor(
    bus: EventBus,
    mode: ConflictResolution,
    getLocalId: () => PlayerId | undefined,
    debug?: DebugOptions
  ) {
    this.bus = bus;
    this.debug = debug ?? {};
    this.state = {
      players: {},
      inventories: {},
      objects: {},
      tick: 0,
    };
    this.resolver = new ConflictResolver(mode);
    this.getLocalId = getLocalId;
  }

  getState(): GlobalGameState {
    return this.state;
  }

  /**
   * Clear local sequence so the next state_full received will be applied for the local player too.
   * Call this when reconnecting so the host snapshot is accepted as a full resync.
   */
  prepareForResync(): void {
    const localId = this.getLocalId();
    if (localId !== undefined) this.lastAppliedSeq.delete(localId);
  }

  /**
   * Forget the last sequence number seen from a peer. Sequence numbers are only monotonic
   * within one session of the sender: a peer that comes back under the same id (page reload,
   * reconnection) starts again at 1, and its first messages would otherwise be dropped as
   * "stale" until its counter caught up with the previous session.
   */
  resetPeerSequence(peerId: PlayerId): void {
    this.lastAppliedSeq.delete(peerId);
  }

  /**
   * Apply a set of path-based changes to the local state without emitting network traffic.
   * Use together with broadcastDelta(paths) to propagate to peers. A change whose value is
   * `undefined` removes the key, here and on the peers that receive the delta.
   */
  setPathsValues(changes: Array<{ path: string; value: unknown }>): void {
    try {
      for (const change of changes) {
        applyAtPath(this.state as unknown as Record<string, unknown>, change.path, structuredClone(change.value));
      }
    } finally {
      repairStateShape(this.state);
    }
  }

  applyFullState(msg: FullStateMessage) {
    const incoming = msg.state;
    const localId = this.getLocalId();
    // Merge with overwrite for remote players to realign diverged states (keep local player's live state)
    // Entries that are not what they should be (or sit under an unsafe key) are skipped: one
    // bad entry must not abort the sync half-way nor break every later loop over the players.
    for (const [pid, pstate] of Object.entries(incoming.players)) {
      if (pid === localId || !isSafePlayerId(pid) || !isPlayerEntry(pstate)) continue;
      this.state.players[pid] = structuredClone(pstate);
    }
    for (const [pid, items] of Object.entries(incoming.inventories)) {
      if (pid === localId || !isSafePlayerId(pid) || !Array.isArray(items)) continue;
      this.state.inventories[pid] = items.map((it) => ({ ...it }));
    }
    // If this is an initial join/rejoin (no seq seen for local), accept host snapshot for localId too
    if (localId && this.lastAppliedSeq.get(localId) === undefined) {
      const localIncoming = isSafePlayerId(localId) ? incoming.players[localId] : undefined;
      if (isPlayerEntry(localIncoming)) this.state.players[localId] = structuredClone(localIncoming);
      const localInv = isSafePlayerId(localId) ? incoming.inventories[localId] : undefined;
      if (Array.isArray(localInv)) this.state.inventories[localId] = localInv.map((it) => ({ ...it }));
    }
    // Objects: replace wholesale (not player-owned)
    this.state.objects = structuredClone(incoming.objects);
    // Tick: take the max
    if (Number.isFinite(incoming.tick)) this.state.tick = Math.max(this.state.tick, incoming.tick);
    this.bus.emit("stateSync", this.state);
  }

  applyDeltaMessage(msg: DeltaStateMessage) {
    this.resolver.applyDelta(this.state, msg.delta);
    this.bus.emit("stateDelta", msg.delta);
  }

  handleNetMessage(msg: NetMessage, meta?: NetMessageMeta) {
    if (!isValidNetMessage(msg as unknown)) {
      if (this.debug.enabled) {
        const m = msg as unknown as Record<string, unknown> | null;
        console.debug("[p2play] netMessage rejected", {
          t: m && typeof m === "object" ? m.t : undefined,
          from: m && typeof m === "object" ? m.from : undefined,
        });
      }
      return;
    }
    // Drop old/duplicate messages using per-sender sequence. Only where it can happen: the
    // reliable channel is ordered and exactly-once, and a sender's counter is shared by both
    // channels, so a reliable message overtaken by a later unreliable one (retransmission,
    // send queue) must not be mistaken for a stale one and lost.
    if (msg.seq !== undefined && !meta?.reliable) {
      const last = this.lastAppliedSeq.get(msg.from) ?? -1;
      if (msg.seq <= last) return; // stale or duplicate
      this.lastAppliedSeq.set(msg.from, msg.seq);
    }
    switch (msg.t) {
      case "move": {
        const accepted = this.resolver.resolveMove(this.state, msg);
        if (accepted) {
          const rotation = readRotation(msg.rotation);
          if (rotation) this.bus.emit("playerMove", msg.from, msg.position, rotation);
          else this.bus.emit("playerMove", msg.from, msg.position);
        }
        break;
      }
      case "inventory": {
        const accepted = this.resolver.resolveInventory(this.state, msg);
        if (accepted) this.bus.emit("inventoryUpdate", msg.from, msg.items);
        break;
      }
      case "transfer": {
        const ok = this.resolver.resolveTransfer(this.state, msg);
        if (ok) this.bus.emit("objectTransfer", msg.from, msg.to, msg.item);
        break;
      }
      case "state_full":
        this.applyFullState(msg);
        break;
      case "state_delta":
        this.applyDeltaMessage(msg);
        break;
      case "payload":
        this.bus.emit("sharedPayload", msg.from, msg.payload, msg.channel);
        break;
    }
  }

  buildDeltaFromPaths(paths: string[]): StateDelta {
    const changes = paths.map((path) => ({ path, value: this.getPathValue(path) }));
    return { tick: ++this.state.tick, changes };
  }

  private getPathValue(path: string): unknown {
    const value = getAtPath(this.state as unknown as Record<string, unknown>, path);
    return structuredClone(value);
  }
}

