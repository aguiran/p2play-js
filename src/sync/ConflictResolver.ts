import { ConflictResolution, GlobalGameState, NetMessage, StateDelta } from "../types.js";
import { applyAtPath, repairStateShape } from "./pathUtils.js";
import { readRotation } from "../net/netMessageGuards.js";

export class ConflictResolver {
  constructor(_mode: ConflictResolution) {}

  // Movement: each sender owns updates for their own position/velocity/rotation.
  resolveMove(current: GlobalGameState, msg: NetMessage): boolean {
    if (msg.t !== "move") return false;
    // Last-writer-wins by per-sender sequence (checked in StateManager)
    const player = (current.players[msg.from] =
      current.players[msg.from] ?? { id: msg.from, position: { x: 0, y: 0 } });
    // Message ordering is enforced in StateManager via per-sender sequence.
    if (msg.position) player.position = { ...player.position, ...msg.position };
    if (msg.velocity) player.velocity = { ...player.velocity, ...msg.velocity };
    // Optional orientation: kept only when well-formed; a bad one leaves the previous rotation
    const rotation = readRotation(msg.rotation);
    if (rotation) player.rotation = rotation;
    return true;
  }

  // Inventory: last-writer-wins per player
  resolveInventory(current: GlobalGameState, msg: NetMessage): boolean {
    if (msg.t !== "inventory") return false;
    current.inventories[msg.from] = msg.items.map((it) => ({ ...it }));
    return true;
  }

  // Transfer: ensure item exists in sender's inventory
  resolveTransfer(current: GlobalGameState, msg: NetMessage): boolean {
    if (msg.t !== "transfer") return false;
    // A transfer moves a positive amount: a negative one would take items from the receiver,
    // and zero or NaN would leave empty or broken entries behind.
    const quantity = msg.item.quantity;
    if (!Number.isFinite(quantity) || quantity <= 0) return false;
    const fromInv = current.inventories[msg.from];
    if (!Array.isArray(fromInv)) return false;
    const held = current.inventories[msg.to];
    const toInv = Array.isArray(held) ? held : [];
    const idx = fromInv.findIndex((i) => i?.id === msg.item.id);
    if (idx === -1) return false;
    const item = fromInv[idx];
    if (!Number.isFinite(item.quantity) || item.quantity < quantity) return false;
    item.quantity -= quantity;
    if (item.quantity === 0) fromInv.splice(idx, 1);
    const existing = toInv.find((i) => i?.id === msg.item.id);
    if (existing) existing.quantity += quantity;
    else toInv.push({ ...msg.item });
    current.inventories[msg.from] = fromInv;
    current.inventories[msg.to] = toInv;
    return true;
  }

  applyDelta(current: GlobalGameState, delta: StateDelta) {
    try {
      for (const change of delta.changes) {
        applyAtPath(current as unknown as Record<string, unknown>, change.path, structuredClone(change.value));
      }
      if (Number.isFinite(delta.tick)) current.tick = Math.max(current.tick, delta.tick);
    } finally {
      // Whatever a change did, the state must stay usable by everything that comes next
      repairStateShape(current);
    }
  }
}

