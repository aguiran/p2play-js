# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.6.1] - 2026-12-24

Documentation only: the code is the same as in 0.6.0. The README was compared with the code line by line.

### Fixed
- **Persisting a payload (HP example):** every player wrote the state at once, in the name of the host, under a key that did not match the object's `id`. Only the host writes now. A path cannot go through a key that contains a dot.
- **`smoothing`** was described the wrong way round: it is the share of the velocity applied while extrapolating. The defaults of the movement options are given.
- **TURN:** the README pointed to an internal function instead of the `iceServers` option.
- **Promises of the queued sends:** only `sendReliable` and `sendBinary` reject when the peer leaves; the two broadcasts resolve.
- **Demos:** features they do not have are no longer announced.

### Added
- The `backpressure` strategies, `voice.getActiveLinks()`, `voice.isMuted()`, the `options` argument of the payload methods and the protections of the public test server are documented.
- The consistency model states that deltas have no owner: any player of the room can change any path of the shared state.

## [0.6.0] - 2026-12-24

Two new features, and the fixes found by a full review of the code. The relay is opt-in and the connection state is a new event: defaults and existing behaviour are unchanged, except for the fixes below. No API removed or renamed; the test suite of 0.5.0 passes unmodified against this version, and the public type declarations only gain members.

### Added
- **Connection state:** a `connectionState` event and `getConnectionState()` give the status of the connection to the room in one object: `status` (`"idle"`, `"connecting"`, `"alone"`, `"connected"`, `"reconnecting"`, `"disconnected"`, `"closed"`), `signaling` (link to the signaling server), `peers`, `relayed`, `pending` (players of the room not reachable yet) and `reason` (`"signaling_unreachable"`, `"duplicate_id"`, or a code sent by the server). A game no longer has to combine the roster, the peer list and the signaling callbacks to show "connecting…" or "reconnecting…". See "Connection state" in the README.
- **The loss of the signaling server is reported, with or without reconnection.** Without `reconnect`, a signaling server that went away was noticed by nobody: the connected players kept playing (their links are peer-to-peer) but no one could join any more. The connection state now says `signaling: "closed"`. `WebSocketSignaling` gains `onStateChange(cb)`, and `SignalingAdapter` an optional method of the same name for custom adapters.
- **Relay through a common peer** (`relay: { enabled: true }`, opt-in): two players who cannot establish a direct connection (strict NAT or firewall, no TURN server) are reached through a player connected to both, the host whenever it is one of them. A relayed player is a regular peer: `peerJoin` / `peerLeave`, host election, full state from the host, moves, deltas, payloads, binary messages, `sendReliable`, transfers and ping all work; `getPeerConnectionStatus()` returns `"relayed"`. The direct connection keeps being attempted and takes over without the player leaving and joining again. Voice is not relayed, a room of two has nobody to relay (TURN is still the answer there), and every player must enable the option. See "Relay through a common peer" in the README.

### Compatibility
- `PeerConnectionStatus` gains the value `"relayed"`, only ever returned with the `relay` option.
- With the `relay` option, `getPeerIds()` and the host election include the relayed players. Without it, nothing is sent or interpreted differently; peers older than 0.6.0 ignore the relay frames and are neither relayed nor used as relays.
- `NetMessageBase.ttl` ("relay budget") was never read and is now marked deprecated: relaying happens below the messages and is limited to one hop.

### Security
- **Reference signaling server: room tokens were relayed to the other players.** The `register` envelope was forwarded as received, `roomToken` included, to every socket of the room: any player could read the token of the others (and, with `ENFORCE_SESSION_IDENTITY=1`, register under their identity). The server no longer passes `roomToken` on, in any envelope. Token signatures are now compared in constant time. **The deployed signaling server must be redeployed to get this.**
- **Player ids naming inherited properties are refused.** Player ids are keys of `state.players` and `state.inventories`: a peer joining as `"__proto__"` and sending a move wrote `position`, `velocity` and `rotation` on `Object.prototype` of every other player's page. Such ids (`"__proto__"`, `"constructor"`, `"toString"`...) are never connected to, messages from or to them are rejected, and a full state does not import entries under them.
- **Item transfers with a negative quantity.** `transferItem` with a negative quantity passed the stock check, credited the sender and debited the receiver. A transfer now needs a finite quantity above zero, and a sender stock that is a number.
- **State paths reaching functions shared by the page.** A `state_delta` with a path such as `"players.hasOwnProperty.call"` modified the native function itself, for every script of the receiving page. Paths now only follow own properties, and refuse every name inherited from `Object.prototype`.
- **One crafted delta could leave the state unusable.** A path going through a plain value (`"tick.a"`) threw half-way through the delta. Such a change is now ignored, and the shape of the state is repaired whatever happens.
- **ICE candidates received for a player who is not connected yet are bounded**, in number, size and number of unknown players, and forgotten when the roster does not list the player. They used to pile up for as long as the page was open.
- **Reference signaling server: clients could speak in the name of the server.** A `sys` field was passed on as is: a client could send a false roster (every other player dropped its connections) or a false `duplicate_id` error (every other player left signaling for good), even with tokens and `ENFORCE_SESSION_IDENTITY=1`. The server now removes it. **Custom signaling servers should do the same.**
- **Reference signaling server: identities.** With `ENFORCE_SESSION_IDENTITY=1`, a connection that never announced itself could send under any id: nothing is relayed for it any more. Entering a second room under another id no longer changes the identity of the connection in the first one.
- **Reference signaling server: a client could stop it** with a message over 100 MiB, a malformed frame or a room id that is an object. Messages are now limited to 256 KiB (`MAX_PAYLOAD_BYTES`), and these only affect the connection that sent them.
- Example static server (`serve:http`): it now only listens on this computer (`HOST=0.0.0.0` to open it to the network) and never serves hidden files (`.git`, `.env`...). The path check also let sibling folders whose name starts like the project folder through.

### Fixed
- **Malformed state messages no longer break the state.** A `state_full` without its collections, or a `state_delta` whose changes are not a list of `{ path }`, is rejected instead of being applied half-way; a missing tick no longer turns `state.tick` into `NaN`; entries of a full state that are not objects (players) or lists (inventories) are skipped. A change that removes or replaces `players`, `inventories`, `objects` or `tick` as a whole (received, or through `setStateAndBroadcast`) resets it to an empty one instead of making every later message throw.
- **Signaling failures no longer surface as unhandled rejections** (which stop a Node process): an offer or answer that cannot be applied (malformed SDP), an answer that cannot be sent, or an ICE candidate emitted while signaling is down only affect that connection attempt. A ping read while its channel is closing no longer throws.
- **`voice.start()` rejected although the link came up.** A `start()` requested while another renegotiation was in flight for the same peer (a `stop()` just before, or the remote's offer winning a glare) was judged on that negotiation, which did not carry it: the promise was rejected with "rejected by the remote peer" and the state went through `failed`, then the queued negotiation established the link anyway. It now waits for its own negotiation. `MediaNegotiationHooks.onNegotiationSettled` receives a second argument, `another`, true when a queued renegotiation is about to start.
- **Unreliable messages held back by backpressure were never sent.** A message queued because the unreliable channel was saturated was only flushed when a channel opened, that is never: the last move of a burst was lost (a player who stopped right then stayed at its previous position for the others) and other unreliable payloads piled up. They now leave when the channel drains, before any newer message.
- **`maxCapacityReached` emitted for a peer that already holds its slot**, when a roster was received again while the connection to it was still being established.
- **"push" collisions of two players on the very same point** (same spawn position): both clients pushed their own player the same way, so they stayed stacked and drifted together. The two now part in opposite directions.
- `tick()` no longer throws when `state.players` holds an entry without a position.
- The ping overlay no longer keeps the players who left.
- Reference signaling server: a refused registration (missing or invalid token) no longer leaves an empty room behind; a player id that is not a string is not listed.

## [0.5.0] - 2026-12-05

The new feature is opt-in: games that never send a rotation behave exactly as before. The test suite of 0.4.0 passes unmodified against this version, and the public type declarations only gain members.

### Added
- **Player orientation in moves:** `broadcastMove(selfId, position, velocity?, rotation?)` takes an optional `rotation` (`{ x, y, z }`, Euler angles in radians), carried by `MoveMessage.rotation` and kept in `PlayerState.rotation`. The library only carries and smooths the angles; the axis order is the game's choice (e.g. three.js default `"XYZ"`), and a game that only turns around its vertical axis sends just that angle. Sending the same position with a new rotation is a valid update (a player who stops and turns). Receivers keep a rotation only when its three angles are finite numbers: a malformed one is ignored without dropping the position. As for the position, only the sender's own player is turned.
- **Smoothed rotation:** with the default remote motion the received rotation is applied at once. With `remoteMotion: "smooth"`, each angle turns towards the received one by the shortest way across ±π, with the same `smoothingTimeMs` as the position; `getState()` exposes the displayed angles, which settle on the received ones. A teleport beyond `snapDistance` turns the player at once.
- The `playerMove` event receives the rotation as an optional third argument when the move carried a valid one.
- Exported helper `shortestAngleDelta(from, to)`.

### Compatibility
- No API removed or renamed; `broadcastMove` keeps its three-argument form. A game that never sends a rotation sends exactly the same moves as in 0.4.0 (no `rotation` field on the wire).
- Once a player has a rotation, every move it sends (`broadcastMove` without rotation, `announcePresence`) carries the last one, so that a move replacing a queued one under backpressure, or following a lost one, never loses the orientation. `null` or a malformed rotation passed to `broadcastMove` counts as none.
- Peers older than 0.5.0 ignore the field: they keep moving the player without turning it.

## [0.4.0] - 2026-11-28

New features are opt-in: defaults and existing behaviour are unchanged, except for the fixes below. The test suites of 0.3.0 and 0.3.1 pass unmodified against this version, and the public type declarations only gain members.

### Fixed
- **Reliable messages dropped when overtaken by unreliable ones.** A sender's sequence counter is shared by both DataChannels and receivers dropped anything not newer than the last sequence seen. A reliable message that was retransmitted (packet loss) or delayed arrived after a later unreliable one (moves, payloads sent with `unreliable: true`) and was discarded. The sequence filter now only applies to messages that did not arrive on the reliable channel, which is ordered and exactly-once by itself.
- **Two connections under the same player id are now detected.** Neither the library nor the reference signaling server refused a second connection under an id already in the room (same player in two tabs or on two devices): one of them stayed alone, silently. The reference server now checks whether the connection that already carries the id is alive (it pings it): if so, the newcomer receives the error `duplicate_id`; if not (page reload, lost network), the old connection is dropped and the newcomer takes over. `WebSocketSignaling` passes the code to `onError` (exported as `SIGNALING_DUPLICATE_ID`) and then stops signaling for good, so the connection that was there first is not disturbed. With a server that does not make the check, nothing changes. **The deployed signaling server must be redeployed to get this.**
- **A newly elected host no longer overwrites the shared state with its own.** A newcomer with the smallest id, or the host after a page reload, was elected and broadcast its empty state: `objects` were wiped for everyone. A player now knows whether it holds the room's state (it was alone when it entered, or it has applied the state of a player that holds it). A host that does not hold it marks its full states `unsynced`; the players that hold the state keep theirs and hand it over, the host applies it and realigns everyone. If nobody answers within `timing.stateHandoverTimeoutMs` (default 2 s), the host's state becomes the room's state as before. See "State authority and host changes" in the README. Every player must run this version for the protection to hold.
- **`cleanupOnPeerLeave` when the leaving player is the host.** `peerLeave` is emitted before the election it triggers, so nobody removed the departed host's entries. The newly elected host now does it (and removes the other players that left in the same roster update).
- **A removed key stays removed on the other peers.** A delta for a deleted path (the host's cleanup, or a change whose value is `undefined`) left the key behind with an `undefined` value on receivers, and `tick()` then threw while looping over `players`. A change without a value now removes the key, on the sender and on the receivers.
- **`P2PGameLibrary` can be built without a DOM.** The ping overlay created its canvas in the constructor and threw under Node. Without a supplied canvas and without a DOM the overlay is not created (`setPingOverlayEnabled()` then does nothing); in a page nothing changes.
- **A peer that starts over is reconnected at once.** A fresh offer from a peer whose previous connection still looked `connected` (page reload noticed by nobody yet) was applied to the old connection as a renegotiation and could not work; the retry only caught up once the old connection timed out (about 30 s). An offer whose SDP carries another session id now replaces the connection: `peerLeave`, then `peerJoin` when the new one is up. Renegotiation offers (same session, e.g. voice) are handled as before.
- **Signaling server errors reach `onError`.** The reference server sent `{ sys: 'error', code }` without the room id, and the client dropped any message without its room id: `auth_required` and `invalid_envelope` were never reported. The server now names the room when it knows it, and the client accepts errors that do not name one.
- `WebSocketSignaling` closes the previous socket when it reconnects and ignores its late events, so that it never holds two sockets under the same player id.

### Added
- **Binary messages:** `sendBinary(to, data, channel?, options?)`, `broadcastBinary(data, channel?, options?)` and the `binaryPayload` event carry raw bytes without JSON or base64 (`{ unreliable: true }` for the unreliable channel).
- **Flow control on the reliable channel:** a per-peer send queue respects `bufferedAmount` (water marks) and the maximum message size (large messages are split and reassembled). `sendReliable(to, payload, channel?)` / `broadcastReliable(payload, channel?)` return a promise resolved once the message has been handed to the DataChannel; `getSendBacklog(peerId)` reports what is still waiting. `flowControl: { reliable: true }` routes every reliable game message through the queue (`highWaterMarkBytes`, `lowWaterMarkBytes`, `maxMessageBytes`, `maxReassembledBytes`).
- **File / blob transfers:** `multiplayer.transfers.send(to, data, { id?, name?, type?, meta? })` with `offer`, `progress`, `complete` and `error` events, cancellation, accept/reject by the receiver (`transfers: { autoAccept: false }`), and resume of an interrupted transfer from the bytes already received, including from another sender offering the same `id`. `maxSizeBytes` bounds one incoming transfer and `maxTotalBytes` (default 4 × `maxSizeBytes`) what all unfinished ones may hold together.
- **Movement options:** `worldBox` (bounds that can be centred or negative, per axis, optionally per player), `groundAxes: "xz"`, `remoteMotion: "smooth"` with `smoothingTimeMs` and `snapDistance`.
- **Collision options:** `movement.collision` with `mode` (`"push"` default, `"slide"`, `"off"`), `filter` (pairs that must not collide: another room or floor, spectators, teams) and `validatePosition` (check a corrected position against your own level); exported helper `slideAgainstCircles`.
- **Introspection:** `roster` event, `getRoster()`, `getPeerIds()`, `getPeerConnectionStatus(peerId)`.
- `SIGNALING_DUPLICATE_ID` constant (`"duplicate_id"`), a code passed to `WebSocketSignaling`'s `onError`.
- `timing.stateHandoverTimeoutMs`; optional `unsynced` and `handover` fields on `FullStateMessage`.
- Deleting from the shared state: a change whose value is `undefined` removes the key (`setStateAndBroadcast(id, [{ path, value: undefined }])`).
- `netMessage` listeners receive an optional second argument (`{ reliable }`); `StateManager.handleNetMessage` accepts it too.
- `PeerManager`: `sendQueued`, `sendMessageQueued`, `sendBinary`, `broadcastBinary`, `getReliableBacklog`, `getMaxMessageBytes`, `registerFrameHandler`, `getConnectedPeerIds`, `getRoster`, `getConnectionStatus`; optional ninth constructor argument `flowControl`.
- Reference signaling server: `REJECT_DUPLICATE_IDS=1` (close a duplicate instead of only telling it) and `DUPLICATE_PROBE_MS` (default 2000).

### Compatibility
- No API removed or renamed. Behaviour that can be noticed, all part of the fixes: `onError` can receive `"duplicate_id"`, after which that `WebSocketSignaling` is closed; `peerLeave` / `peerJoin` fire when a peer replaces its connection; a host that just entered a room waits for the room's state (at most `timing.stateHandoverTimeoutMs`) before its own state counts; the new host cleans up after a departed host when `cleanupOnPeerLeave` is on; a key removed by a delta is absent instead of present with `undefined`; server errors without a room id reach `onError`.
- Messages on the wire stay readable by 0.3.x peers, with two limits. Binary messages, fragments (`flowControl.reliable` with large messages) and transfers use binary frames that older peers ignore. The protection of the shared state needs every player on this version: an older host does not mark its states, and older players apply marked ones.
- The reference signaling server keeps admitting a duplicate by default after telling it, as it always did, so that older clients behave as before; clients from this version stand down by themselves.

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
