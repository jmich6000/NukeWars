# Peer-hosted multiplayer (friends lobbies)

## Intended experience

A player creates a private friends lobby from the main menu, copies a Discord-friendly invite URL, and sends it to friends. Each friend opens the link, enters the same lobby roster, and sees the host's settings. The host presses **Play** and the browsers run the same match.

The peer-hosted path is for private, casual friend matches. Public lobbies, matchmaking, ranked play, account progression, and competitive anti-cheat remain on the existing server-hosted path.

## Current implementation on this branch

The main-menu host lobby now creates a room through the `/p2p` signalling endpoint. Its invite URL has the form:

`/join/<invite-token>?signal=<signalling-origin>`

The join URL is parsed by the main app and opens the existing join-lobby screen. The invite token is a cryptographically random room capability; it is not a normal game ID and does not include account or creator credentials.

The implementation currently contains:

- **Signalling service:** an in-memory room registry and a WebSocket endpoint on the master server. It handles room membership, host/guest discovery, WebRTC offer/answer/ICE forwarding, heartbeats, idle expiry, connection limits, and host/guest departure. It does not relay gameplay turns.
- **WebRTC transport:** a browser connection manager with reliable, ordered data channels. Guests connect directly to the host in a star topology.
- **Host authority:** assigns client IDs, publishes per-player lobby snapshots, applies game-config patches, supports team assignment and spectating, applies name/clan-tag privacy rules, runs the lobby start countdown, admits guests only before prestart, stamps guest intents, and sends one ordered turn stream to all connected clients.
- **Client integration:** the existing `Transport` and `ClientGameRunner` accept the peer-hosted session, so the normal game client and engine worker receive lobby, prestart, start, and turn messages.
- **Host/join screens:** the host's copy control uses the peer invite; the `/join/<token>` route opens the existing guest lobby screen. The ordinary server-hosted join path remains available.
- **Server routing:** `/p2p` is attached to the master HTTP server, proxied by the development Vite config, and has an explicit WebSocket-upgrade location in `nginx.conf`.

The room registry and host authority are memory-only. A master restart or host departure ends the room. Host migration is not implemented.

## Lobby and match behaviour

The peer-hosted lobby supports the existing stock-map and game-config controls that are sent through `update_game_config`, player limits, the lobby start delay and Start/Cancel countdown, team assignment, spectating, and the configured name/clan-tag privacy options.

Controls that the peer authority cannot safely enforce are hidden or disabled in peer-hosted lobbies. In particular, public listing, account-ID allowlists, server kick/moderation, custom-map and scenario flows are not part of this first path.

Each browser still runs the deterministic engine in its existing Web Worker. The host orders accepted intents into numbered turns and sends those turns over each peer's WebRTC data channel. The host browser is the authority for admission and turn ordering, but it is not a trusted server: a host can modify the match running on their own machine. This design must not be used for ranked or prize matches.

## Known limitations

- **TURN is not configured.** The connection manager currently has a STUN default and accepts optional ICE-server configuration, but this branch does not provision a TURN relay or inject production TURN credentials. Some NAT/firewall combinations will therefore fail to connect.
- **Automatic reconnect and host migration are not implemented.** If the direct host connection is lost, guests are asked to return to the menu and use the invite again. A started match cannot currently be resumed from a fresh peer connection.
- **Server-side result handling is not integrated.** Peer mode currently does not send the normal server winner/live-stats/hash messages. Match-end archival, server consensus, and desync detection are not provided by the peer authority.
- **No real-browser network test has been completed.** Separate-device and cross-network WebRTC behaviour still needs verification, particularly on restrictive NATs.
- **The new tests have been committed but not executed.** The repository returned no GitHub Actions runs for the current pull-request head. A local clone/build could not be run in this environment because GitHub could not be resolved from the shell.

## Verification status

This branch has been edited through GitHub's repository API. The source files and pull request were re-fetched after the changes, but that is not equivalent to compiling or running them.

Before treating the feature as ready to ship, run:

1. `npm run typecheck`
2. `npm test`
3. `npm run build-prod`
4. A two-browser same-network test, followed by a two-network test using a configured TURN relay.
5. A full lobby-to-match run covering settings changes, guest leave, host leave, spectators, and the start countdown.

Until those checks pass, this is an integrated implementation under test, not a verified production release.
