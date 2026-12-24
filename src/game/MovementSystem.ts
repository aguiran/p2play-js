import { EventBus } from "../events/EventBus.js";
import { CollisionOptions, GlobalGameState, MovementOptions, PlayerId, PlayerState, WorldBox } from "../types.js";
import { readRotation } from "../net/netMessageGuards.js";

type Position = PlayerState["position"];
type Rotation = NonNullable<PlayerState["rotation"]>;

interface RemoteTarget {
  /** Last position received from the network */
  position: Position;
  /** Reception time (ms, same clock as `tick(now)`) */
  receivedAt: number;
}

/**
 * Signed angle (radians) to turn by to go from `from` to `to` the shortest way, in [-π, π):
 * from 3 rad to -3 rad is +0.28 rad across ±π, not -6 rad.
 */
export function shortestAngleDelta(from: number, to: number): number {
  const fullTurn = 2 * Math.PI;
  let delta = (to - from) % fullTurn;
  if (delta >= Math.PI) delta -= fullTurn;
  else if (delta < -Math.PI) delta += fullTurn;
  return delta;
}

/**
 * One smoothing step of an angle towards `target`, by the shortest way. The result is expressed
 * next to `target` (within π of it) and equals it exactly once reached, so that a player who
 * keeps turning never piles up whole turns in the displayed value.
 */
function turnTowards(shown: number, target: number, blend: number): number {
  const remaining = shortestAngleDelta(shown, target) * (1 - blend);
  return Math.abs(remaining) <= 1e-9 ? target : target - remaining;
}

/** Where a move from `from` to `to` ends against one disc: stopped at its edge, keeping the motion along it. */
function slideAgainstCircle(from: readonly [number, number], to: readonly [number, number], centre: readonly [number, number], minDistance: number): [number, number] {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const fx = from[0] - centre[0];
  const fy = from[1] - centre[1];
  const distanceBefore = Math.hypot(fx, fy);
  if (distanceBefore < minDistance) {
    // Already overlapping (spawned on the spot): free to part or circle, never to get closer
    if (distanceBefore < 1e-9 || Math.hypot(to[0] - centre[0], to[1] - centre[1]) >= distanceBefore) return [to[0], to[1]];
    const nx = fx / distanceBefore;
    const ny = fy / distanceBefore;
    // Drop the part of the move that goes towards the centre: what is left cannot get closer
    const inward = Math.min(0, dx * nx + dy * ny);
    return [to[0] - inward * nx, to[1] - inward * ny];
  }
  // Outside: first point where the path touches the disc, if any
  const a = dx * dx + dy * dy;
  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - minDistance * minDistance;
  const discriminant = b * b - 4 * a * c;
  if (a < 1e-18 || discriminant <= 0 || b >= 0) return [to[0], to[1]]; // not moving, missing it, or moving away
  const t = (-b - Math.sqrt(discriminant)) / (2 * a);
  if (t > 1) return [to[0], to[1]]; // stops before reaching it
  const hit = Math.max(0, t);
  const ex = from[0] + dx * hit;
  const ey = from[1] + dy * hit;
  const nx = (ex - centre[0]) / minDistance;
  const ny = (ey - centre[1]) / minDistance;
  // What is left of the move, without its part going into the disc
  const rx = dx * (1 - hit);
  const ry = dy * (1 - hit);
  const into = rx * nx + ry * ny;
  return [ex + rx - into * nx, ey + ry - into * ny];
}

/**
 * Position reached when going from `previous` to `wanted` on the ground without entering the
 * disc of another player: the mover is stopped at the edge of the disc and slides along it,
 * even when the step is long enough to jump over it. A mover that already overlaps someone
 * (spawned on the spot) is not pushed out but can only part or circle. When avoiding one player
 * would lead into another (two players side by side), the mover stays at `previous`.
 * Coordinates are in the ground plane; `radius` is the radius of every player.
 */
export function slideAgainstCircles(
  previous: readonly [number, number],
  wanted: readonly [number, number],
  others: ReadonlyArray<readonly [number, number]>,
  radius: number
): [number, number] {
  const minDistance = 2 * radius;
  let position: [number, number] = [wanted[0], wanted[1]];
  for (const other of others) position = slideAgainstCircle(previous, position, other, minDistance);
  for (const [ox, oy] of others) {
    const allowed = Math.min(Math.hypot(previous[0] - ox, previous[1] - oy), minDistance);
    if (Math.hypot(position[0] - ox, position[1] - oy) < allowed - 1e-9) return [previous[0], previous[1]];
  }
  return position;
}

export class MovementSystem {
  private cfg: Required<Pick<MovementOptions, "maxSpeed" | "smoothing" | "extrapolationMs" | "worldBounds" | "ignoreWorldBounds" | "playerRadius" | "groundAxes" | "remoteMotion" | "smoothingTimeMs" | "snapDistance">>;
  private worldBox: MovementOptions["worldBox"];
  private collision: CollisionOptions;
  private lastMoveTsByPlayer: Map<PlayerId, number> = new Map();
  private lastFrameTsByPlayer: Map<PlayerId, number> = new Map();
  /** "smooth" mode: what the network last said, and what is shown, per remote player */
  private targets: Map<PlayerId, RemoteTarget> = new Map();
  private displayed: Map<PlayerId, Position> = new Map();
  /** "smooth" mode: last received and displayed rotation, per remote player that sends one */
  private rotationTargets: Map<PlayerId, Rotation> = new Map();
  private displayedRotation: Map<PlayerId, Rotation> = new Map();
  private lastSmoothTs: number | undefined;
  /** "slide" mode: where the local player stood after the previous collision pass */
  private lastLocalPosition: Position | undefined;
  private unsubs: Array<() => void> = [];
  private localId: () => PlayerId | undefined;

  constructor(private bus: EventBus, private state: () => GlobalGameState, cfg: MovementOptions = {}, localId?: () => PlayerId | undefined) {
    this.localId = localId ?? (() => undefined);
    this.cfg = {
      maxSpeed: cfg.maxSpeed ?? 400,
      smoothing: cfg.smoothing ?? 0.2,
      extrapolationMs: cfg.extrapolationMs ?? 120,
      worldBounds: cfg.worldBounds ?? { width: 2000, height: 2000 },
      ignoreWorldBounds: cfg.ignoreWorldBounds ?? false,
      playerRadius: cfg.playerRadius ?? 16,
      groundAxes: cfg.groundAxes ?? "xy",
      remoteMotion: cfg.remoteMotion ?? "extrapolate",
      smoothingTimeMs: cfg.smoothingTimeMs ?? 100,
      snapDistance: cfg.snapDistance ?? Number.POSITIVE_INFINITY,
    };
    this.worldBox = cfg.worldBox;
    this.collision = cfg.collision ?? {};

    this.unsubs.push(this.bus.on("playerMove", (playerId: PlayerId, _position: Position, rotation?: Rotation) => {
      try {
        const now = performance.now();
        this.lastMoveTsByPlayer.set(playerId, now);
        this.lastFrameTsByPlayer.set(playerId, now);
        if (this.cfg.remoteMotion === "smooth") this.receiveRemotePosition(playerId, now, false, rotation);
      } catch (error) {
        console.warn(`Failed to update movement timestamps for player ${playerId}:`, error);
      }
    }));
    if (this.cfg.remoteMotion === "smooth") {
      // A full state from the host is one more "received position" for every remote player
      this.unsubs.push(this.bus.on("stateSync", () => {
        const now = performance.now();
        for (const id of Object.keys(this.state().players)) this.receiveRemotePosition(id, now, true);
      }));
      this.unsubs.push(this.bus.on("peerLeave", (playerId: PlayerId) => {
        this.targets.delete(playerId);
        this.displayed.delete(playerId);
        this.rotationTargets.delete(playerId);
        this.displayedRotation.delete(playerId);
      }));
    }
  }

  dispose(): void {
    for (const unsub of this.unsubs) unsub();
    this.unsubs = [];
    this.lastMoveTsByPlayer.clear();
    this.lastFrameTsByPlayer.clear();
    this.targets.clear();
    this.displayed.clear();
    this.rotationTargets.clear();
    this.displayedRotation.clear();
  }

  /** Clamp a position to the configured world: `worldBox` when set, the legacy 0-based `worldBounds` otherwise. */
  private clampToWorld(player: PlayerState, x: number, y: number, z: number): Position {
    if (this.worldBox !== undefined) {
      const box: WorldBox | undefined = typeof this.worldBox === "function" ? this.worldBox(player) : this.worldBox;
      if (!box) return { x, y, z };
      const clamp = (value: number, min?: number, max?: number) => Math.max(min ?? Number.NEGATIVE_INFINITY, Math.min(max ?? Number.POSITIVE_INFINITY, value));
      return { x: clamp(x, box.minX, box.maxX), y: clamp(y, box.minY, box.maxY), z: clamp(z, box.minZ, box.maxZ) };
    }
    if (this.cfg.ignoreWorldBounds === true) return { x, y, z }; // No clamping at all: open world
    const depth = this.cfg.worldBounds.depth ?? 0;
    return {
      x: Math.max(0, Math.min(this.cfg.worldBounds.width, x)),
      y: Math.max(0, Math.min(this.cfg.worldBounds.height, y)),
      z: depth > 0 ? Math.max(0, Math.min(depth, z)) : z, // free z if no bound set
    };
  }

  private clampSpeed(value: number): number {
    return Math.max(-this.cfg.maxSpeed, Math.min(this.cfg.maxSpeed, value));
  }

  /**
   * "smooth" mode: the state holds a freshly received position (and maybe rotation); keep it as
   * the target and show the glide instead. `rotation` is the one the move carried; after a state
   * sync, the rotation found in the state is used.
   */
  private receiveRemotePosition(playerId: PlayerId, now: number, fromSync = false, rotation?: Rotation): void {
    if (playerId === this.localId()) return;
    const player = this.state().players[playerId];
    if (!player?.position) return;
    const received = { ...player.position };
    const shown = this.displayed.get(playerId);
    let jumped = false;
    // A state sync that left this player where it is shown carries no new position
    const unchanged = fromSync && shown && shown.x === received.x && shown.y === received.y && (shown.z ?? 0) === (received.z ?? 0);
    if (!unchanged) {
      this.targets.set(playerId, { position: received, receivedAt: now });
      const distance = shown ? Math.hypot(received.x - shown.x, received.y - shown.y, (received.z ?? 0) - (shown.z ?? 0)) : 0;
      if (!shown || distance > this.cfg.snapDistance) {
        // First sighting, or too far to glide: jump
        this.displayed.set(playerId, received);
        jumped = true;
      } else {
        player.position = { ...shown };
      }
    }
    const receivedRotation = fromSync ? readRotation(player.rotation) : rotation;
    if (receivedRotation) this.receiveRemoteRotation(player, receivedRotation, fromSync, jumped);
  }

  /** "smooth" mode: same as the position, for the rotation; a teleport turns the player at once too. */
  private receiveRemoteRotation(player: PlayerState, received: Rotation, fromSync: boolean, jump: boolean): void {
    const shown = this.displayedRotation.get(player.id);
    if (!shown || jump) {
      this.displayedRotation.set(player.id, { ...received });
      this.rotationTargets.set(player.id, { ...received });
      player.rotation = { ...received };
      return;
    }
    // A state sync that left this player turned as it is shown carries no new rotation
    if (fromSync && shown.x === received.x && shown.y === received.y && shown.z === received.z) return;
    this.rotationTargets.set(player.id, { ...received });
    player.rotation = { ...shown };
  }

  /** "smooth" mode: glide every remote player towards its target, prolonged along its velocity. */
  private smooth(now: number): void {
    const dtMs = this.lastSmoothTs === undefined ? 0 : Math.max(0, now - this.lastSmoothTs);
    this.lastSmoothTs = now;
    const blend = this.cfg.smoothingTimeMs > 0 ? 1 - Math.exp(-dtMs / this.cfg.smoothingTimeMs) : 1;
    const players = this.state().players;
    for (const [playerId, target] of this.targets) {
      const player = players[playerId];
      const shown = this.displayed.get(playerId);
      if (!player?.position || !shown) continue;
      const aheadSec = Math.max(0, Math.min(now - target.receivedAt, this.cfg.extrapolationMs)) / 1000;
      const velocity = player.velocity;
      const aimX = target.position.x + (velocity ? this.clampSpeed(velocity.x) * aheadSec : 0);
      const aimY = target.position.y + (velocity ? this.clampSpeed(velocity.y) * aheadSec : 0);
      const aimZ = (target.position.z ?? 0) + (velocity ? this.clampSpeed(velocity.z ?? 0) * aheadSec : 0);
      const next = this.clampToWorld(
        player,
        shown.x + (aimX - shown.x) * blend,
        shown.y + (aimY - shown.y) * blend,
        (shown.z ?? 0) + (aimZ - (shown.z ?? 0)) * blend
      );
      if (target.position.z === undefined && shown.z === undefined) delete next.z;
      this.displayed.set(playerId, next);
      player.position = { ...next };
    }
    // Rotation: each angle turns towards the received one by the shortest way, no extrapolation
    for (const [playerId, target] of this.rotationTargets) {
      const player = players[playerId];
      const shown = this.displayedRotation.get(playerId);
      if (!player || !shown) continue;
      const next = {
        x: turnTowards(shown.x, target.x, blend),
        y: turnTowards(shown.y, target.y, blend),
        z: turnTowards(shown.z, target.z, blend),
      };
      this.displayedRotation.set(playerId, next);
      player.rotation = { ...next };
    }
  }

  // Interpolate towards new remote positions to reduce jitter (3D)
  interpolate(now: number) {
    if (this.cfg.remoteMotion === "smooth") {
      this.smooth(now);
      return;
    }
    const gs = this.state();
    for (const player of Object.values(gs.players)) {
      // An entry the application keeps without a position is not something that moves
      if (!player?.position) continue;
      const lastMoveTs = this.lastMoveTsByPlayer.get(player.id);
      const lastFrameTs = this.lastFrameTsByPlayer.get(player.id) ?? now;

      // No movement info received yet for this player
      if (lastMoveTs === undefined || !player.velocity) {
        this.lastFrameTsByPlayer.set(player.id, now);
        continue;
      }

      const frameDtSec = Math.max(0, (now - lastFrameTs) / 1000);
      // Additional extrapolation budget remaining relative to the last frame we advanced
      const alreadyExtrapolatedMs = Math.max(0, lastFrameTs - lastMoveTs);
      const remainingMs = Math.max(0, this.cfg.extrapolationMs - alreadyExtrapolatedMs);
      const allowedDtSec = Math.max(0, Math.min(frameDtSec, remainingMs / 1000));

      if (allowedDtSec > 0) {
        const vx = this.clampSpeed(player.velocity.x);
        const vy = this.clampSpeed(player.velocity.y);
        const vz = this.clampSpeed(player.velocity.z ?? 0);
        const next = this.clampToWorld(
          player,
          player.position.x + vx * allowedDtSec * this.cfg.smoothing,
          player.position.y + vy * allowedDtSec * this.cfg.smoothing,
          (player.position.z ?? 0) + vz * allowedDtSec * this.cfg.smoothing
        );
        player.position.x = next.x;
        player.position.y = next.y;
        player.position.z = next.z;
      }
      this.lastFrameTsByPlayer.set(player.id, now);
    }
  }

  // Collision resolution: only the local player is moved away from remote players.
  // Remote positions are the network source of truth and are never modified locally.
  resolveCollisions() {
    const mode = this.collision.mode ?? "push";
    if (mode === "off") return;
    const gs = this.state();
    const lid = this.localId();
    const local = lid ? gs.players[lid] : undefined;
    if (!local?.position) return;
    const filter = this.collision.filter;
    // Entries without a position (kept by the application for something else) are nobody to collide with
    const others = Object.values(gs.players).filter((p) => p?.position && p.id !== lid && (!filter || filter(local, p)));
    const wanted: Position = { ...local.position };
    const previous: Position = this.lastLocalPosition ?? wanted;
    if (mode === "slide") this.slide(local, previous, others);
    else this.push(local, others);

    const moved = local.position.x !== wanted.x || local.position.y !== wanted.y || (local.position.z ?? 0) !== (wanted.z ?? 0);
    if (moved && this.collision.validatePosition) {
      const verdict = this.collision.validatePosition({ ...local.position }, { previous: { ...previous }, player: local });
      if (verdict === false || verdict === null) local.position = { ...previous };
      else if (typeof verdict === "object") local.position = { ...verdict };
    }
    this.lastLocalPosition = { ...local.position };
  }

  /** Legacy behaviour: push the local player straight out of every overlapping sphere. */
  private push(local: PlayerState, others: PlayerState[]): void {
    for (const other of others) {
      const az = local.position.z ?? 0;
      const bz = other.position.z ?? 0;
      const dx = other.position.x - local.position.x;
      const dy = other.position.y - local.position.y;
      const dz = bz - az;
      const distSq = dx * dx + dy * dy + dz * dz;
      const minDist = this.cfg.playerRadius * 2;
      if (distSq < minDist * minDist) {
        const dist = Math.sqrt(distSq);
        const eps = 1e-6;
        const overlap = minDist - Math.max(eps, dist);
        let nx: number, ny: number, nz: number;
        if (dist < eps) {
          // Exactly on top of each other (same spawn point): each client moves its own player,
          // so both must not pick the same way out or they would stay stacked and drift together.
          nx = local.id < other.id ? 1 : -1; ny = 0; nz = 0;
        } else {
          nx = dx / dist; ny = dy / dist; nz = dz / dist;
        }
        local.position.x -= nx * overlap;
        local.position.y -= ny * overlap;
        local.position.z = (local.position.z ?? 0) - nz * overlap;
      }
    }
  }

  /** Stop the local player at the edge of other players' discs, in the ground plane. */
  private slide(local: PlayerState, previous: Position, others: PlayerState[]): void {
    const xz = this.cfg.groundAxes === "xz";
    const ground = (p: Position): [number, number] => (xz ? [p.x, p.z ?? 0] : [p.x, p.y]);
    const from = ground(previous);
    const to = ground(local.position);
    // A step longer than `snapDistance` is a teleport, not a walk: nothing lies "on the way"
    if (Math.hypot(to[0] - from[0], to[1] - from[1]) > this.cfg.snapDistance) return;
    const [u, v] = slideAgainstCircles(from, to, others.map((o) => ground(o.position)), this.cfg.playerRadius);
    local.position.x = u;
    if (xz) local.position.z = v;
    else local.position.y = v;
  }
}
