import { afterEach, describe, expect, test, vi } from "vitest";
import type { ClientID, GameID, Intent } from "@openfront/engine-api/Schemas";
import type { PeerHostedConnection } from "../../src/client/p2p/PeerHostedConnection";
import {
  defaultPeerHostedGameConfig,
  PeerHostedAuthority,
} from "../../src/client/p2p/PeerHostedAuthority";
import { P2P_PROTOCOL_VERSION } from "@openfront/shared/PeerHostedProtocol";
import type { ServerMessage } from "@openfront/shared/WireSchemas";

function makeConnection() {
  const dataListeners = new Set<
    (peerId: string, payload: unknown) => void
  >();
  const peerLeftListeners = new Set<(peerId: string) => void>();
  const sent: Array<{ peerId: string; message: unknown }> = [];
  const connection = {
    subscribeData(listener: (peerId: string, payload: unknown) => void) {
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },
    subscribePeerLeft(listener: (peerId: string) => void) {
      peerLeftListeners.add(listener);
      return () => peerLeftListeners.delete(listener);
    },
    sendToPeer(peerId: string, message: unknown) {
      sent.push({ peerId, message });
      return true;
    },
  } as unknown as PeerHostedConnection;

  return {
    connection,
    sent,
    receive(peerId: string, message: unknown) {
      for (const listener of dataListeners) listener(peerId, message);
    },
    disconnect(peerId: string) {
      for (const listener of peerLeftListeners) listener(peerId);
    },
  };
}

function peerMessage(type: "hello", username: string) {
  return {
    type,
    version: P2P_PROTOCOL_VERSION,
    username,
    clanTag: null,
  };
}

describe("PeerHostedAuthority", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("publishes lobby snapshots and gives each guest a host-assigned client id", () => {
    const peer = makeConnection();
    const localMessages: ServerMessage[] = [];
    const authority = new PeerHostedAuthority({
      connection: peer.connection,
      gameID: "Abcdefgh" as GameID,
      gameConfig: defaultPeerHostedGameConfig(),
      hostName: "Host",
      hostClanTag: null,
      onLocalMessage: (message) => localMessages.push(message),
    });

    expect(localMessages[0]).toMatchObject({
      type: "lobby_info",
      lobby: {
        gameID: "Abcdefgh",
        clients: [{ username: "Host" }],
      },
    });

    peer.receive("peer-guest-1", peerMessage("hello", "Friend"));

    expect(authority.getPlayers()).toHaveLength(2);
    const guest = authority.getPlayers().find((player) => player.peerId !== null);
    expect(guest?.clientID).toMatch(/^[A-Za-z0-9]{8,10}$/);
    expect(localMessages.slice(-1)[0]).toMatchObject({
      type: "lobby_info",
      lobby: {
        clients: [
          { username: "Host" },
          { clientID: guest?.clientID, username: "Friend" },
        ],
      },
    });
    expect(peer.sent.slice(-1)[0]).toMatchObject({
      peerId: "peer-guest-1",
      message: {
        type: "lobby",
        lobby: { gameID: "Abcdefgh" },
        myClientID: guest?.clientID,
      },
    });

    authority.dispose();
  });

  test("strips account allowlists and name-reveal account IDs from lobby snapshots", () => {
    const peer = makeConnection();
    const localMessages: ServerMessage[] = [];
    const authority = new PeerHostedAuthority({
      connection: peer.connection,
      gameID: "Abcdefgh" as GameID,
      gameConfig: {
        ...defaultPeerHostedGameConfig(),
        allowedPublicIds: ["account-secret"],
        nameRevealPublicIds: ["reveal-secret"],
      },
      hostName: "Host",
      hostClanTag: null,
      onLocalMessage: (message) => localMessages.push(message),
    });

    const snapshot = localMessages[0] as Extract<
      ServerMessage,
      { type: "lobby_info" }
    >;
    expect(snapshot.lobby.gameConfig).toBeDefined();
    expect(snapshot.lobby.gameConfig).not.toHaveProperty("allowedPublicIds");
    expect(snapshot.lobby.gameConfig).not.toHaveProperty("nameRevealPublicIds");
    authority.dispose();
  });
  test("uses per-viewer aliases when lobby name anonymisation is enabled", () => {
    const peer = makeConnection();
    const localMessages: ServerMessage[] = [];
    const hostClientID = "Host1234" as ClientID;
    const authority = new PeerHostedAuthority({
      connection: peer.connection,
      gameID: "Abcdefgh" as GameID,
      hostClientID,
      gameConfig: { ...defaultPeerHostedGameConfig(), anonymizeNames: true },
      hostName: "OriginalHost",
      hostClanTag: "HOST",
      onLocalMessage: (message) => localMessages.push(message),
    });

    peer.receive("peer-guest-1", {
      type: "hello",
      version: P2P_PROTOCOL_VERSION,
      username: "OriginalFriend",
      clanTag: "FRND",
    });
    const friend = authority.getPlayers().find(
      (player) => player.peerId === "peer-guest-1",
    )!;
    const guestFrame = peer.sent.filter(
      (entry) =>
        entry.peerId === "peer-guest-1" &&
        (entry.message as { type?: string }).type === "lobby",
    ).slice(-1)[0]!.message as {
      lobby: { clients: Array<{ clientID: string; username: string; clanTag: string | null }> };
    };
    const hostAsSeenByFriend = guestFrame.lobby.clients.find(
      (client) => client.clientID === hostClientID,
    )!;
    const friendAsSeenBySelf = guestFrame.lobby.clients.find(
      (client) => client.clientID === friend.clientID,
    )!;
    expect(hostAsSeenByFriend.username).not.toBe("OriginalHost");
    expect(hostAsSeenByFriend.clanTag).toBeNull();
    expect(friendAsSeenBySelf.username).toBe("OriginalFriend");
    expect(friendAsSeenBySelf.clanTag).toBe("FRND");

    const hostFrame = localMessages.slice(-1)[0]! as unknown as {
      type: string;
      lobby: { clients: Array<{ clientID: string; username: string }> };
    };
    expect(
      hostFrame.lobby.clients.find((client) => client.clientID === hostClientID)?.username,
    ).toBe("OriginalHost");
    expect(
      hostFrame.lobby.clients.find((client) => client.clientID === friend.clientID)?.username,
    ).not.toBe("OriginalFriend");
    authority.dispose();
  });
  test("keeps per-viewer clan-tag reveals in the start message", async () => {
    vi.useFakeTimers();
    const peer = makeConnection();
    const localMessages: ServerMessage[] = [];
    const hostClientID = "Host1234" as ClientID;
    const authority = new PeerHostedAuthority({
      connection: peer.connection,
      gameID: "Abcdefgh" as GameID,
      hostClientID,
      gameConfig: {
        ...defaultPeerHostedGameConfig(),
        anonymizeNames: true,
        nameReveals: [hostClientID],
        startDelay: 0,
      },
      hostName: "OriginalHost",
      hostClanTag: "HOST",
      onLocalMessage: (message) => localMessages.push(message),
    });
    peer.receive("peer-guest-1", {
      type: "hello",
      version: P2P_PROTOCOL_VERSION,
      username: "OriginalFriend",
      clanTag: "FRND",
    });

    authority.receiveLocalIntent({ type: "toggle_game_start_timer" } as Intent);
    await vi.advanceTimersByTimeAsync(2_000);

    const hostStart = localMessages.find(
      (message) => message.type === "start",
    ) as Extract<ServerMessage, { type: "start" }>;
    expect(hostStart.gameStartInfo.players).toMatchObject([
      { username: "OriginalHost", clanTag: "HOST" },
      { username: "OriginalFriend", clanTag: "FRND" },
    ]);

    const guestStart = peer.sent.find(
      (entry) =>
        (entry.message as { type?: string }).type === "server_message" &&
        (entry.message as { message?: { type?: string } }).message?.type ===
          "start",
    )?.message as { message: Extract<ServerMessage, { type: "start" }> };
    expect(guestStart.message.gameStartInfo.players).toMatchObject([
      { clanTag: null },
      { username: "OriginalFriend", clanTag: "FRND" },
    ]);
    authority.dispose();
  });
  test("clears an optional player cap using the same patch semantics as the game server", () => {
    const peer = makeConnection();
    const authority = new PeerHostedAuthority({
      connection: peer.connection,
      gameID: "Abcdefgh" as GameID,
      hostName: "Host",
      hostClanTag: null,
      onLocalMessage: () => {},
    });

    authority.updateGameConfig({ maxPlayers: 2 });
    expect(authority.getGameConfig().maxPlayers).toBe(2);

    authority.updateGameConfig({ maxPlayers: null });
    expect(authority.getGameConfig().maxPlayers).toBeUndefined();

    authority.dispose();
  });

  test("locks admission when Play is pressed and sends an error to late joiners", async () => {
    vi.useFakeTimers();
    const peer = makeConnection();
    const authority = new PeerHostedAuthority({
      connection: peer.connection,
      gameID: "Abcdefgh" as GameID,
      hostName: "Host",
      hostClanTag: null,
      onLocalMessage: () => {},
    });

    authority.receiveLocalIntent({
      type: "toggle_game_start_timer",
    } as Intent);
    // Zero-delay start still sends the usual prestart notification first.
    await vi.advanceTimersByTimeAsync(0);

    peer.receive("late-peer", peerMessage("hello", "Late friend"));

    expect(authority.getPlayers()).toHaveLength(1);
    expect(peer.sent.slice(-1)[0]).toMatchObject({
      peerId: "late-peer",
      message: {
        type: "server_message",
        message: { type: "error", error: "game-started" },
      },
    });

    authority.dispose();
  });

  test("uses the configured start delay and allows the host to cancel it", async () => {
    vi.useFakeTimers();
    const peer = makeConnection();
    const localMessages: ServerMessage[] = [];
    const config = {
      ...defaultPeerHostedGameConfig(),
      startDelay: 5,
    };
    const authority = new PeerHostedAuthority({
      connection: peer.connection,
      gameID: "Abcdefgh" as GameID,
      gameConfig: config,
      hostName: "Host",
      hostClanTag: null,
      onLocalMessage: (message) => localMessages.push(message),
    });

    const now = Date.now();
    authority.receiveLocalIntent({
      type: "toggle_game_start_timer",
    } as Intent);
    expect(localMessages.slice(-1)[0]).toMatchObject({
      type: "lobby_info",
      lobby: { startsAt: now + 5_000 },
    });

    await vi.advanceTimersByTimeAsync(2_000);
    expect(localMessages.some((message) => message.type === "prestart")).toBe(
      false,
    );

    // The second click is the existing Start/Cancel button.
    authority.receiveLocalIntent({
      type: "toggle_game_start_timer",
    } as Intent);
    expect(localMessages.slice(-1)[0]).toMatchObject({
      type: "lobby_info",
      lobby: { startsAt: undefined },
    });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(localMessages.some((message) => message.type === "prestart")).toBe(
      false,
    );
    expect(localMessages.some((message) => message.type === "start")).toBe(
      false,
    );
    authority.dispose();
  });

  test("stamps guest intents and broadcasts the same numbered turns to every client", async () => {
    vi.useFakeTimers();
    const peer = makeConnection();
    const localMessages: ServerMessage[] = [];
    const authority = new PeerHostedAuthority({
      connection: peer.connection,
      gameID: "Abcdefgh" as GameID,
      hostName: "Host",
      hostClanTag: null,
      turnIntervalMs: 100,
      onLocalMessage: (message) => localMessages.push(message),
    });
    peer.receive("peer-guest-1", peerMessage("hello", "Friend"));
    const guestClientId = authority
      .getPlayers()
      .find((player) => player.peerId === "peer-guest-1")!.clientID;

    authority.receiveLocalIntent({
      type: "toggle_game_start_timer",
    } as Intent);
    await vi.advanceTimersByTimeAsync(2_000);

    const hostStart = localMessages.find(
      (message) => message.type === "start",
    );
    const guestStart = peer.sent.find(
      (entry) =>
        (entry.message as { type?: string }).type === "server_message" &&
        (entry.message as { message?: { type?: string } }).message?.type ===
          "start",
    );
    expect(hostStart).toMatchObject({
      gameStartInfo: {
        players: [
          { username: "Host" },
          { clientID: guestClientId, username: "Friend" },
        ],
      },
    });
    expect(guestStart).toBeDefined();

    peer.receive("peer-guest-1", {
      type: "intent",
      version: P2P_PROTOCOL_VERSION,
      intent: { type: "spawn", tile: 42 },
    });
    await vi.advanceTimersByTimeAsync(100);

    const hostTurn = localMessages.filter(
      (message) => message.type === "turn",
    ).slice(-1)[0];
    const guestTurns = peer.sent.filter(
      (entry) =>
        (entry.message as { type?: string }).type === "server_message" &&
        (entry.message as { message?: { type?: string } }).message?.type ===
          "turn",
    );
    expect(hostTurn).toMatchObject({
      turn: {
        turnNumber: 0,
        intents: [{ type: "spawn", tile: 42, clientID: guestClientId }],
      },
    });
    expect(guestTurns.slice(-1)[0]?.message).toMatchObject({
      message: {
        turn: {
          turnNumber: 0,
          intents: [{ type: "spawn", tile: 42, clientID: guestClientId }],
        },
      },
    });

    authority.dispose();
  });
});
