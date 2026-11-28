# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

Everything below is opt-in: defaults and existing behaviour are unchanged, except for the fix listed first.

### Fixed
- **Reliable messages dropped when overtaken by unreliable ones.** A sender's sequence counter is shared by both DataChannels and receivers dropped anything not newer than the last sequence seen. A reliable message that was retransmitted (packet loss) or delayed arrived after a later unreliable one (moves, payloads sent with `unreliable: true`) and was discarded. The sequence filter now only applies to messages that did not arrive on the reliable channel, which is ordered and exactly-once by itself.

### Added
- **Binary messages:** `sendBinary(to, data, channel?, options?)`, `broadcastBinary(data, channel?, options?)` and the `binaryPayload` event carry raw bytes without JSON or base64 (`{ unreliable: true }` for the unreliable channel).
- **Flow control on the reliable channel:** a per-peer send queue respects `bufferedAmount` (water marks) and the maximum message size (large messages are split and reassembled). `sendReliable(to, payload, channel?)` / `broadcastReliable(payload, channel?)` return a promise resolved once the message has been handed to the DataChannel; `getSendBacklog(peerId)` reports what is still waiting. `flowControl: { reliable: true }` routes every reliable game message through the queue (`highWaterMarkBytes`, `lowWaterMarkBytes`, `maxMessageBytes`, `maxReassembledBytes`).
- **File / blob transfers:** `multiplayer.transfers.send(to, data, { id?, name?, type?, meta? })` with `offer`, `progress`, `complete` and `error` events, cancellation, accept/reject by the receiver (`transfers: { autoAccept: false }`), and resume of an interrupted transfer from the bytes already received, including from another sender offering the same `id`.
- **Movement options:** `worldBox` (bounds that can be centred or negative, per axis, optionally per player), `groundAxes: "xz"`, `remoteMotion: "smooth"` with `smoothingTimeMs` and `snapDistance`.
- **Collision options:** `movement.collision` with `mode` (`"push"` default, `"slide"`, `"off"`), `verticalTolerance`, `filter` and `validatePosition`; exported helper `slideAgainstCircles`.
- **Introspection:** `roster` event, `getRoster()`, `getPeerIds()`, `getPeerConnectionStatus(peerId)`.
- `netMessage` listeners receive an optional second argument (`{ reliable }`); `StateManager.handleNetMessage` accepts it too.
- `PeerManager`: `sendQueued`, `sendMessageQueued`, `sendBinary`, `broadcastBinary`, `getReliableBacklog`, `getMaxMessageBytes`, `registerFrameHandler`, `getConnectedPeerIds`, `getRoster`, `getConnectionStatus`; optional ninth constructor argument `flowControl`.

### Compatibility
- Binary messages, fragments and transfers use binary frames that peers running an older version ignore: use these features only when every player runs a version that has them.

## [0.3.1] - 2026-11-28

### Fixed
- **ICE candidates lost on the answering side.** A connection created from a remote offer was only stored once connected, so the candidates trickled by the offerer in the meantime were buffered and never applied; connections relied on candidates flowing one way and failed at random. Answering connections are now tracked from the start, and buffered candidates are applied only after the remote description is set (they were previously flushed too early and rejected).
- **Lost offers are sent again.** An offer left unanswered, a negotiated connection that never reaches `connected`, or a connection that fails is dropped and offered again (after `timing.offerRetryDelayMs`, default 1 s) for as long as the roster lists the peer. Previously nothing happened until the roster changed.
- **Connections stuck in `new`/`connecting` no longer block new offers.** A negotiated connection now has a deadline (`timing.connectTimeoutMs`, default 30 s) on both sides. Failed connections are closed instead of leaking.
- **Host re-election when the host leaves through the roster.** The roster handler emitted `peerLeave` but never re-ran the election, so `getHostId()` kept returning the departed host and no `hostChange` was emitted.
- **Wrong host after a brief disconnection.** A late `failed`/`closed` event from a connection that had been replaced removed the *new* connection of the same peer and, for the host, elected someone else while the real host was connected. Events from replaced connections are now ignored.
- **`start()` no longer waits forever when the signaling server is unreachable.** `WebSocketSignaling` calls `onError("signaling_unreachable")` once and, without `reconnect`, `register()` / `start()` reject. With `reconnect: true`, a pending `register()` now goes through as soon as an attempt succeeds (it previously stayed stuck on the first socket).
- **First messages dropped after rejoining under the same player id.** The per-sender sequence used for deduplication was kept after a peer left; a player reloading the page restarts at 1 and its messages were dropped as stale until the counter caught up. The sequence is reset on `peerLeave` / `peerJoin`.
- **ESM output loadable by Node.** Relative imports now carry the `.js` extension; `import "@p2play-js/p2p-game"` no longer fails with `ERR_MODULE_NOT_FOUND` outside a bundler.
- **Reference signaling server (`examples/server/ws-server.mjs`):** a player id stays in the roster while at least one of its sockets is connected. Closing one of two sockets registered under the same id (reload that registers before the old socket closes, two tabs) removed the player from every later roster. **Redeploy the server to get this fix.**

### Added
- `PeerTimingOptions.connectTimeoutMs` and `PeerTimingOptions.offerRetryDelayMs` (both optional).
- `StateManager.resetPeerSequence(peerId)`.
- `SIGNALING_UNREACHABLE` constant (`"signaling_unreachable"`), the code passed to `WebSocketSignaling`'s `onError`.

### Changed
- Pending answering-side connections now count towards `maxPlayers`, like pending offers already did.

### Migration
- No breaking changes, no API removed or renamed. Things you may notice:
  - `start()` can now reject (unreachable signaling server without `reconnect`): add a `catch` if you relied on it never settling.
  - `onError` can receive the new code `"signaling_unreachable"`.
  - Offers are retried on their own: application-level retry loops and workarounds reaching into `PeerManager` internals (`peers`, `pendingInitiators`, `createOfferTo`, `createPeer`) can be removed.
  - `hostChange` is now emitted when the host leaves through the roster and is no longer emitted spuriously after a replaced connection dies.

## [0.3.0] - 2026-06-19

### Added
- `P2PGameLibrary.voice` API: selective peer audio (`talk` bidirectional, `listen` one-way) via SDP renegotiation on the existing `RTCPeerConnection`s. No signaling protocol changes: renegotiation reuses the existing `desc`/`ice` envelopes, so custom `SignalingAdapter` implementations and the reference WS server work unchanged.
- Voice methods: `voice.start(peerId, { mode, localStream? })`, `voice.stop(peerId)`, `voice.stopAll()`, `voice.setMuted(muted)`, `voice.isMuted()`, `voice.getActiveLinks()`.
- Voice events (dedicated emitter): `remoteStream`, `remoteStreamRemoved`, `state` (`connecting`/`connected`/`disconnected`/`failed`), `error`.
- Remote auto-answer: only the caller of `voice.start()` initiates; the remote library handles the incoming renegotiation (attaching its microphone when the link requests it — the browser permission prompt is the consent gate; on denial the negotiation completes without audio and `error` is emitted).
- Shared microphone lifecycle: one `MediaStreamTrack` reused across all peer connections; the library-owned mic track is stopped once no link sends audio anymore. App-provided `localStream`s are never stopped by the library.
- `PeerManager.renegotiate(peerId)` and `setMediaNegotiationHooks(...)`: explicit, serialized SDP renegotiation on connected peers with glare handling (perfect negotiation; politeness derived from the same deterministic id order as host election).
- New types: `VoiceMode`, `VoiceState`, `VoiceOptions`, `VoiceEventHandlerMap`.
- Example: `examples/voice/index.html` (per-peer Talk/Listen/Stop, global mute, remote audio playback, 3-tab listen scenario).

### Changed
- `PeerManager` accepts renegotiation offers from already-connected peers (previously ignored) without tearing down DataChannels; audio transceivers are reused across `start`/`stop` cycles (`direction: "inactive"`, no m-line growth). Renegotiation offers from existing peers bypass the room capacity check.
- `broadcastMove`, `announcePresence` and the `playerMove` event now expose the optional `z` axis in their TypeScript signatures, matching `MoveMessage` / `PlayerState`. No runtime change: the third axis already flowed through at runtime but was not typed on the public surface.

### Fixed
- `EventBus` isolates listener exceptions: a throwing application listener no longer breaks internal message routing nor prevents the remaining listeners from running (the error is reported via `console.error`).
- Remote ICE candidates that fail to apply (e.g. stale candidates after a renegotiation rollback) are now swallowed instead of surfacing as unhandled promise rejections.
- `WebSocketSignaling` no longer fires the `onDisconnect` callback twice when a socket failure emits both `error` and `close`; the guard resets on a successful reconnect.

### Security
- Hardened internal path-based state updates (`state_delta`, `setStateAndBroadcast`) against prototype pollution: path segments `__proto__`, `prototype` and `constructor` are rejected, so a malicious peer can no longer reach `Object.prototype` through a crafted delta path.

### Migration
- No breaking changes. `SignalingAdapter` and the WS server protocol are unchanged; existing apps and custom adapters keep working as-is. Voice is opt-in via `multiplayer.voice`.

## [0.2.1] - 2026-05-15

### Fixed
- `setStateAndBroadcast`, `broadcastDelta` and `broadcastFullState` emit `stateDelta` / `stateSync` locally for the sender (previously only receiving peers got the event).
- `updateInventory` and `transferItem` apply the mutation to the local `StateManager` (via the conflict resolver) and emit `inventoryUpdate` / `objectTransfer` locally before broadcasting. Previously only remote peers' states were updated, leaving the sender's `getState().inventories[selfId]` stale.
- `broadcastMove` and `announcePresence` go through the same local-apply path, so the sender receives a `playerMove` event. `announcePresence` now includes a per-sender `seq` for ordering.
- `broadcastPayload` emits `sharedPayload` locally for the sender.
- Host inserts the joining peer into `state.players` in the `peerJoin` handler and emits `stateDelta` locally. Previously the host relied on the joiner's `announcePresence`, leaving the host's UI (player count, lobby roster, etc.) stuck at N-1 until the first move from the joiner reached the host. The host does not re-broadcast `players.<peerId>` to other peers: `<peerId>` is the sender-owned authority for that path, and a snapshot at `{0,0}` would race with the joiner's `announcePresence` on the unreliable channel (the joiner's own broadcast is the source of truth for its position on all peers).
- `sendPayload(selfId, selfId, payload, channel)` emits `sharedPayload` locally instead of silently dropping (there is no `DataChannel` to self).

### Migration
- No public API changes. Workarounds that re-emit events manually or call `setStateAndBroadcast` after every mutation can be removed.
- `stateDelta`, `stateSync`, `playerMove`, `inventoryUpdate`, `objectTransfer` and `sharedPayload` now fire on the sender too. Code that re-applied changes inside these listeners (e.g. mutating state in response to its own `playerMove`) must guard against the new local emission.

## [0.2.0] - 2026-05-13

> Note: in semver `0.x`, minor bumps can include breaking changes.

### Added
- `PeerTimingOptions` (`pendingOfferTimeoutMs`, `pingIntervalMs`).
- `WebSocketSignaling.onError(code)` callback and `reconnectOptions`.
- Signaling server JWT `roomId` claim validation.
- Centralized defaults in `src/defaults.ts`.
- Shared path helpers in `src/sync/pathUtils.ts`.
- Guard against duplicate `peerJoin` emission when `onconnectionstatechange` re-fires `connected`.

### Changed (Breaking)
- `ConflictResolution` now supports only `"timestamp"`.
- `MovementSystem.resolveCollisions()` now pushes only the local player; remote positions are never mutated locally.
- Network guard now requires `transfer.item.type` to be a string.
- `StateManager` constructor signature changed (removed authority-related callbacks).

### Fixed
- Timers now use global `setInterval` / `clearInterval` instead of `window.*`.
- Verbose console output in `PeerManager` is gated behind `debug.enabled`.

### Removed
- `GameLibOptions.authoritativeClientId`.
- `evolution.md`.

### Migration
- Replace `conflictResolution: "authoritative"` with `conflictResolution: "timestamp"`.
- Remove any usage of `authoritativeClientId`.
- If your app relied on host-only writes, enforce that policy in your application layer.
- Re-deploy any public demos consuming this package version after publish.
