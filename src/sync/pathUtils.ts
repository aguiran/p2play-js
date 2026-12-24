import type { GlobalGameState } from "../types.js";

/**
 * Internal path utilities for dot-separated paths (e.g. "a.b.c").
 * Used by StateManager and ConflictResolver. Not exported from the public API.
 */

// Keys that would let a remote-controlled path escape the target object and
// walk into the prototype chain (prototype pollution). Paths containing any of
// these segments are rejected since state deltas can originate from untrusted peers.
// Every name inherited from Object.prototype is one of them ("__proto__", "constructor",
// "toString", "hasOwnProperty"...): a path through it would change a function shared by the
// whole page. On top of that, only own properties are ever followed.
function isUnsafeSegment(seg: string): boolean {
  return seg === "prototype" || seg in Object.prototype;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";
const ownValue = (obj: Record<string, unknown>, key: string): unknown =>
  Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;

export function getAtPath(obj: Record<string, unknown>, path: string): unknown {
  const segments = path.split(".");
  let cursor: unknown = obj;
  for (const seg of segments) {
    if (!isObject(cursor) || isUnsafeSegment(seg)) return undefined;
    cursor = ownValue(cursor, seg);
  }
  return cursor;
}

/**
 * Set the value at `path`, creating the missing intermediate objects. A path that goes through
 * something else than an object (e.g. "tick.a") leads nowhere: it is ignored.
 */
export function setAtPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split(".");
  if (segments.length === 0) return;
  // Reject the whole path if any segment could pollute the prototype chain.
  if (segments.some(isUnsafeSegment)) return;
  let cursor: Record<string, unknown> = obj;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    const next = ownValue(cursor, seg) ?? (cursor[seg] = {});
    if (!isObject(next)) return;
    cursor = next;
  }
  cursor[segments[segments.length - 1]] = value;
}

/** Remove the key at `path`, if it exists. Missing intermediate objects are left alone (nothing is created). */
export function deleteAtPath(obj: Record<string, unknown>, path: string): void {
  const segments = path.split(".");
  if (segments.some(isUnsafeSegment)) return;
  let cursor: unknown = obj;
  for (let i = 0; i < segments.length - 1; i++) {
    if (!isObject(cursor)) return;
    cursor = ownValue(cursor, segments[i]);
  }
  if (!isObject(cursor)) return;
  delete cursor[segments[segments.length - 1]];
}

/**
 * Apply one change of a delta: a change without a value removes the key. That is what a
 * deleted path looks like once it went over the wire (JSON drops `undefined`), and leaving
 * the key behind with an `undefined` value would break every loop over the collection.
 */
export function applyAtPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  if (value === undefined) deleteAtPath(obj, path);
  else setAtPath(obj, path, value);
}

const isCollection = (value: unknown): boolean => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Paths are free-form: a change (local or received) may replace or remove one of the root
 * collections. Everything else relies on them being there, so a broken one is reset instead
 * of making every later message and every `tick()` throw.
 */
export function repairStateShape(state: GlobalGameState): void {
  if (!isCollection(state.players)) state.players = {};
  if (!isCollection(state.inventories)) state.inventories = {};
  if (!isCollection(state.objects)) state.objects = {};
  if (!Number.isFinite(state.tick)) state.tick = 0;
}
