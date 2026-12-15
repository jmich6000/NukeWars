# Peer-hosted multiplayer (friends lobbies)

## Goal

Let a player create a private NukeWars lobby in their browser, copy a link into Discord, have friends join in their browsers, and let the host press **Play** to start the same match for everyone.

The game simulation should run on the host's browser. Other players connect to the host and receive the host's ordered game turns. No dedicated game-simulation server should be needed for a private friends match.

This is a private-match feature, not a replacement for public matchmaking, ranked games, accounts, archives, or the existing hosted-server path.

## Important networking distinction

A browser-hosted match can avoid a dedicated *game server*, but browsers cannot reliably discover one another across the public internet without an initial rendezvous. The design therefore still needs a small signalling endpoint to exchange WebRTC connection offers, answers, and ICE candidates. That endpoint does not run the game or carry normal gameplay traffic.

WebRTC may establish a direct peer connection. Some network combinations cannot connect directly; a TURN relay is the compatibility fallback. Without a configured TURN service, those players may be unable to join. The app must show a useful connection error rather than leaving them in a loading state.

## Topology

Use a host-and-guests (star) topology, not a full peer mesh:

- The host browser is the sole match authority and owns the lobby roster, player IDs, settings, start decision, turn sequence, and match lifetime.
- Each guest establishes a WebRTC data channel to the host.
- Guests send untrusted player-intent requests to the host. The host validates packet shape, applies rate limits, assigns the sender's player ID, and orders accepted intents into turns.
- The host broadcasts each authoritative turn to every connected player.
- Every browser continues to run the deterministic game engine in its existing Web Worker and applies the same ordered turns. This retains the current renderer and much of the client gameplay path.

The host is authoritative for ordering and admission, not cryptographically trusted. A host can always manipulate a match running on their own computer. This is suitable for friends matches; it is not an anti-cheat design for ranked or prize matches.

## Existing code to reuse

- `src/client/LocalServer.ts` already collects intents, stamps a local player ID, creates numbered `Turn` objects, and feeds them back into the browser client. It is currently single-player/replay-only and must be extended or replaced for multiple connected players.
- `src/client/WorkerClient.ts` and `packages/engine/src/worker/Worker.worker.ts` already run the deterministic engine in a browser worker and accept ordered turns.
- `src/client/ClientGameRunner.ts` already consumes `start` and `turn` messages and feeds turns to the local engine worker.
- `src/client/Transport.ts` currently sends player intents and lobby messages to a WebSocket game server. It is the main client seam to refactor behind a transport interface.
- `src/client/HostLobbyModal.ts` currently calls `createLobby()` and depends on a server-minted lobby ID. It needs a peer-hosted lobby creation path and a shareable invite token.
- `src/client/JoinLobbyModal.ts` / URL routing need to accept an invite token and join the signalling room before connecting to the host.

The existing `GameServer` / `Worker` path should remain available while the peer-hosted path is built and tested. Do not remove or silently change the existing server-hosted mode.

## Expected user flow

1. Host selects **Create friends lobby**.
2. The browser generates a high-entropy invite token and registers a short-lived room with the signalling service.
3. The host copies a stable URL such as `https://<game-site>/join/<invite-token>` into Discord.
4. A friend opens the URL, chooses a display name, and joins the signalling room.
5. The signalling service forwards only connection setup messages. The guest then establishes a WebRTC data channel to the host.
6. The host sees the guest in the lobby and chooses settings. The lobby snapshot is sent over the host data channel.
7. When the host presses **Play**, the host creates the shared game-start payload and sends it to all admitted peers.
8. Player intents are sent to the host. The host assigns each peer a player ID and creates a single ordered `Turn` stream. All clients process those same turns.
9. If the host closes the tab or loses the connection, the first release ends the match and tells guests the host disconnected. Host migration is a later feature.

## Protocol requirements

- Version every signalling and peer data-channel message. Reject unsupported versions cleanly.
- Treat the invite token as a capability: use a cryptographically random value, never a sequential lobby ID. Do not expose account tokens, creator tokens, or API secrets in the invite URL.
- Bind each WebRTC connection to the peer identity admitted by the room. Never trust a guest-supplied `clientID`; the host assigns it.
- Validate every peer message with a runtime schema, including `IntentSchema` / `TurnSchema` where applicable.
- Cap message size, lobby size, and intent rate per peer.
- Only the host may change lobby settings, admit/kick players, start or end the game, and publish turns.
- Do not accept a guest's claim that it is the host. Host authority comes from the host-created room and authenticated peer connection state.
- Add sequence numbers and reject duplicate, stale, or out-of-order control messages.
- Avoid logging invite tokens, WebRTC SDP, ICE candidates, or other connection secrets.
- Keep the initial feature private and friend-focused. Do not route public/ranked games through this client-authoritative path.

## Delivery plan

### Phase 1 — Protocol and signalling
- Add versioned, schema-validated signalling message types.
- Implement room creation/join/leave, peer discovery, and offer/answer/ICE forwarding.
- Deploy the signalling endpoint separately from match simulation.
- Configure STUN and a TURN fallback for production HTTPS hosting.

### Phase 2 — Peer connection layer
- Add a host/guest WebRTC connection manager with a reliable ordered data channel.
- Add reconnect/timeout handling, room expiry, player limits, and clear UI states.
- Test two browsers on one machine, two devices on one network, and two devices on different networks.

### Phase 3 — Browser-hosted lobby authority
- Introduce a peer-hosted local authority that can manage multiple player IDs and a lobby roster.
- Reuse the existing lobby/game-start message shapes where possible.
- Route guest intents to the host, validate/stamp them, and broadcast numbered turns.
- Add host-only lobby controls and guest disconnect/rejoin handling.

### Phase 4 — Game UI and invite links
- Add the **Create friends lobby** mode.
- Add `/join/<invite-token>` deep links and a copy-invite control.
- Make the lobby show connected players and connection state.
- Make **Play** start all connected clients from one authoritative start message.

### Phase 5 — Hardening
- Add packet/schema tests, turn-order tests, disconnect tests, and browser end-to-end tests.
- Test TURN fallback and poor connections.
- Retain the current server-based path until the peer-hosted mode is proven stable.

## Out of scope for the first release

- Host migration.
- Public lobby browser, matchmaking, ranked play, progression rewards, or competitive anti-cheat.
- Persistent match hosting after the host closes their browser.
- Guaranteed connectivity without a TURN relay.

## Current status

The current branch contains:
- Shared, versioned Zod schemas for signalling messages and strict error codes.
- An in-memory room registry for secure invite tokens, host/guest membership, host-and-guests-only signalling routes, player caps, and idle expiry.
- A WebSocket signalling endpoint attached to the existing master HTTP server at `/p2p`. It forwards WebRTC setup messages only, rate-limits sockets, expires idle rooms, and notifies guests when the host leaves.
- A Vite development proxy for `/p2p`.
- A browser `PeerHostedConnection` manager that creates the host offer, handles guest answers and ICE candidates, and opens reliable ordered WebRTC data channels.
- Unit and WebSocket integration tests for protocol validation, room lifecycle, room creation/join, signalling forwarding, invalid invites, and host disconnects.

Still required before this is playable:
- Configure and test a TURN relay for restrictive NAT/firewall combinations. The browser connection manager currently has a STUN default and accepts optional ICE server configuration.
- A multi-player browser lobby authority that assigns client IDs, validates/stamps guest intents, and broadcasts authoritative turns and lobby snapshots.
- Integrate that authority into `Transport` / `LocalServer` and the existing `ClientGameRunner` start/turn lifecycle.
- Integrate host lobby creation, guest URL joining, roster display, game settings, and the Play button with the peer-hosted room.
- Test two or more real browsers on separate networks, including host disconnects and reconnection behaviour.

The current main-menu host/join flow therefore continues to use its existing server-hosted multiplayer transport. The new peer-hosted path is not yet wired into the UI or game simulation, and must not be described as playable until those steps are implemented and tested.
