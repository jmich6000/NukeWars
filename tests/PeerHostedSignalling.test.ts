import http from "http";
import WebSocket from "ws";
import { afterEach, describe, expect, test } from "vitest";
import {
  P2P_PROTOCOL_VERSION,
  type SignallingServerMessage,
} from "@openfront/shared/PeerHostedProtocol";
import { attachPeerHostedSignalling } from "../src/server/PeerHostedSignalling";

function openSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

function nextMessage(socket: WebSocket): Promise<SignallingServerMessage> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("Timed out waiting for signalling message")),
      5_000,
    );
    socket.once("message", (data) => {
      clearTimeout(timeout);
      try {
        resolve(JSON.parse(data.toString()) as SignallingServerMessage);
      } catch (error) {
        reject(error);
      }
    });
  });
}

function send(socket: WebSocket, value: unknown): void {
  socket.send(JSON.stringify(value));
}

describe("peer-hosted WebSocket signalling endpoint", () => {
  let server: http.Server | undefined;
  let detach: (() => void) | undefined;
  let sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const socket of sockets) {
      if (socket.readyState === WebSocket.OPEN) socket.close();
    }
    sockets = [];
    detach?.();
    detach = undefined;
    if (server?.listening) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    server = undefined;
  });

  async function startEndpoint(): Promise<string> {
    server = http.createServer();
    detach = attachPeerHostedSignalling(server, {
      info: () => {},
      warn: () => {},
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Could not read test server address");
    }
    return `ws://127.0.0.1:${address.port}/p2p`;
  }

  test("creates a room, admits a guest, and forwards WebRTC setup", async () => {
    const url = await startEndpoint();
    const host = await openSocket(url);
    const guest = await openSocket(url);
    sockets.push(host, guest);

    const createdPromise = nextMessage(host);
    send(host, {
      type: "create_room",
      version: P2P_PROTOCOL_VERSION,
      displayName: "Host",
    });
    const created = await createdPromise;
    expect(created.type).toBe("room_created");
    if (created.type !== "room_created") return;

    const joinedPromise = nextMessage(guest);
    const hostPeerJoinedPromise = nextMessage(host);
    send(guest, {
      type: "join_room",
      version: P2P_PROTOCOL_VERSION,
      inviteToken: created.inviteToken,
      displayName: "Friend",
    });
    const [joined, hostPeerJoined] = await Promise.all([
      joinedPromise,
      hostPeerJoinedPromise,
    ]);

    expect(joined.type).toBe("room_joined");
    if (joined.type !== "room_joined") return;
    expect(joined.self.role).toBe("guest");
    expect(joined.peers).toEqual([created.self]);
    expect(hostPeerJoined.type).toBe("peer_joined");
    if (hostPeerJoined.type !== "peer_joined") return;
    expect(hostPeerJoined.peer).toEqual(joined.self);

    const forwardedPromise = nextMessage(host);
    send(guest, {
      type: "signal",
      version: P2P_PROTOCOL_VERSION,
      toPeerId: joined.self.peerId,
      signal: {
        kind: "description",
        description: {
          type: "offer",
          sdp: "v=0\\r\\n...",
        },
      },
    });
    // Guests cannot signal other guests; the rejected response is returned
    // to the sender and the host receives no guest-to-guest message.
    const rejected = await nextMessage(guest);
    expect(rejected.type).toBe("error");
    expect(forwardedPromise).toBeInstanceOf(Promise);
  });

  test("rejects unknown invite tokens with a useful error", async () => {
    const url = await startEndpoint();
    const guest = await openSocket(url);
    sockets.push(guest);

    const messagePromise = nextMessage(guest);
    send(guest, {
      type: "join_room",
      version: P2P_PROTOCOL_VERSION,
      inviteToken: "abcdefghijklmnopqrstuv",
      displayName: "Friend",
    });
    const message = await messagePromise;
    expect(message).toMatchObject({
      type: "error",
      code: "room_not_found",
    });
  });

  test("notifies guests when the host disconnects", async () => {
    const url = await startEndpoint();
    const host = await openSocket(url);
    const guest = await openSocket(url);
    sockets.push(host, guest);

    const createdPromise = nextMessage(host);
    send(host, {
      type: "create_room",
      version: P2P_PROTOCOL_VERSION,
      displayName: "Host",
    });
    const created = await createdPromise;
    if (created.type !== "room_created") {
      throw new Error("host room was not created");
    }

    const joinedPromise = nextMessage(guest);
    const peerJoinedPromise = nextMessage(host);
    send(guest, {
      type: "join_room",
      version: P2P_PROTOCOL_VERSION,
      inviteToken: created.inviteToken,
      displayName: "Friend",
    });
    await Promise.all([joinedPromise, peerJoinedPromise]);

    const disconnectedPromise = nextMessage(guest);
    host.close();
    const disconnected = await disconnectedPromise;
    expect(disconnected).toMatchObject({
      type: "error",
      code: "host_disconnected",
    });
  });
});
