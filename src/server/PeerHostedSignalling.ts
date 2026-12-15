import http, { IncomingMessage } from "http";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  P2P_PROTOCOL_VERSION,
  SignallingClientMessageSchema,
} from "@openfront/shared/PeerHostedProtocol";
import type {
  PeerSignallingErrorCode,
  SignallingServerMessage,
} from "@openfront/shared/PeerHostedProtocol";
import { PeerHostedRooms, type PeerRoomErrorCode } from "./PeerHostedRooms";

const P2P_PATH = "/p2p";
const MAX_MESSAGE_BYTES = 300_000;
const RATE_WINDOW_MS = 10_000;
const MAX_MESSAGES_PER_WINDOW = 60;
const MAX_SIGNALLING_CLIENTS = 1000;
const ROOM_SWEEP_INTERVAL_MS = 30_000;

interface PeerSocketSession {
  inviteToken: string;
  peerId: string;
  role: "host" | "guest";
}

interface SocketRateState {
  windowStartedAt: number;
  messageCount: number;
}

/**
 * Attaches a small WebSocket rendezvous endpoint to the master HTTP server.
 * It only handles temporary room membership and WebRTC negotiation messages.
 * Gameplay traffic must stay on peer data channels.
 */
export function attachPeerHostedSignalling(
  server: http.Server,
  log: { info: (message: string) => void; warn: (message: string) => void },
): () => void {
  const rooms = new PeerHostedRooms();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
  });
  const sessions = new Map<WebSocket, PeerSocketSession>();
  const socketRates = new WeakMap<WebSocket, SocketRateState>();
  const socketsByPeer = new Map<string, WebSocket>();

  const send = (socket: WebSocket, message: SignallingServerMessage) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(message));
  };

  const sendError = (
    socket: WebSocket,
    code: PeerSignallingErrorCode,
    message: string,
  ) => {
    send(socket, {
      type: "error",
      version: P2P_PROTOCOL_VERSION,
      code,
      message: message.slice(0, 256),
    });
  };

  const roomErrorMessage = (code: PeerRoomErrorCode): string => {
    switch (code) {
      case "room_not_found":
        return "That invite link is invalid or the lobby has expired.";
      case "room_full":
        return "That lobby is full.";
      case "server_full":
        return "The lobby service is temporarily full. Please try again.";
      case "peer_not_found":
        return "That player is no longer connected.";
      case "invalid_signal_route":
        return "Peer connection setup was rejected.";
      case "invite_token_collision":
        return "Could not create a unique invite. Please try again.";
      case "invalid_message":
        return "The lobby request was invalid.";
    }
  };

  const errorCodeForRoom = (
    code: PeerRoomErrorCode,
  ): PeerSignallingErrorCode => code;

  const peerKey = (inviteToken: string, peerId: string) =>
    inviteToken + ":" + peerId;

  const closeSession = (socket: WebSocket, notify = true) => {
    const session = sessions.get(socket);
    if (!session) return;
    sessions.delete(socket);
    socketsByPeer.delete(peerKey(session.inviteToken, session.peerId));

    const departed = rooms.leavePeer(session.inviteToken, session.peerId);
    if (!notify || !departed.ok) return;

    if (departed.value.hostLeft) {
      for (const [otherSocket, otherSession] of sessions) {
        if (otherSession.inviteToken !== session.inviteToken) continue;
        sendError(
          otherSocket,
          "host_disconnected",
          "The lobby host disconnected. This match is no longer available.",
        );
        sessions.delete(otherSocket);
        socketsByPeer.delete(
          peerKey(otherSession.inviteToken, otherSession.peerId),
        );
        otherSocket.close(4001, "host_disconnected");
      }
      return;
    }

    const host = departed.value.remainingPeers.find(
      (peer) => peer.role === "host",
    );
    if (host) {
      const hostSocket = socketsByPeer.get(
        peerKey(session.inviteToken, host.peerId),
      );
      if (hostSocket) {
        send(hostSocket, {
          type: "peer_left",
          version: P2P_PROTOCOL_VERSION,
          peerId: session.peerId,
        });
      }
    }
  };

  const handleMessage = (socket: WebSocket, raw: RawData, isBinary: boolean) => {
    const session = sessions.get(socket);
    const now = Date.now();
    const rate = socketRates.get(socket) ?? {
      windowStartedAt: now,
      messageCount: 0,
    };
    if (now - rate.windowStartedAt >= RATE_WINDOW_MS) {
      rate.windowStartedAt = now;
      rate.messageCount = 0;
    }
    rate.messageCount++;
    socketRates.set(socket, rate);
    if (rate.messageCount > MAX_MESSAGES_PER_WINDOW) {
      sendError(socket, "rate_limited", "Too many lobby messages. Try again shortly.");
      socket.close(4008, "rate_limited");
      closeSession(socket);
      return;
    }

    if (isBinary) {
      sendError(socket, "invalid_message", "Signalling messages must be JSON text.");
      return;
    }

    const text = Buffer.isBuffer(raw)
      ? raw.toString("utf8")
      : raw instanceof ArrayBuffer
        ? Buffer.from(raw).toString("utf8")
        : Buffer.concat(raw).toString("utf8");
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      sendError(socket, "invalid_message", "The signalling message was not valid JSON.");
      return;
    }

    const parsed = SignallingClientMessageSchema.safeParse(value);
    if (!parsed.success) {
      const suppliedVersion =
        value && typeof value === "object" && "version" in value
          ? (value as { version?: unknown }).version
          : undefined;
      if (suppliedVersion !== undefined && suppliedVersion !== P2P_PROTOCOL_VERSION) {
        sendError(socket, "unsupported_version", "Please refresh NukeWars to update the lobby connection.");
      } else {
        sendError(socket, "invalid_message", "The signalling message did not match the supported protocol.");
      }
      return;
    }

    const message = parsed.data;
    if (message.type === "create_room") {
      if (session) {
        sendError(socket, "already_in_room", "This connection already belongs to a lobby.");
        return;
      }
      const created = rooms.createRoom(message.displayName);
      if (!created.ok) {
        sendError(socket, errorCodeForRoom(created.code), roomErrorMessage(created.code));
        return;
      }
      const { inviteToken, self, peers } = created.value;
      sessions.set(socket, {
        inviteToken,
        peerId: self.peerId,
        role: "host",
      });
      socketsByPeer.set(peerKey(inviteToken, self.peerId), socket);
      send(socket, {
        type: "room_created",
        version: P2P_PROTOCOL_VERSION,
        inviteToken,
        self,
        peers,
      });
      return;
    }

    if (message.type === "join_room") {
      if (session) {
        sendError(socket, "already_in_room", "This connection already belongs to a lobby.");
        return;
      }
      const joined = rooms.joinRoom(message.inviteToken, message.displayName);
      if (!joined.ok) {
        sendError(socket, errorCodeForRoom(joined.code), roomErrorMessage(joined.code));
        return;
      }
      const { self, peers } = joined.value;
      sessions.set(socket, {
        inviteToken: message.inviteToken,
        peerId: self.peerId,
        role: "guest",
      });
      socketsByPeer.set(peerKey(message.inviteToken, self.peerId), socket);
      send(socket, {
        type: "room_joined",
        version: P2P_PROTOCOL_VERSION,
        self,
        peers,
      });

      // This is a star topology: only the host needs to create a peer
      // connection to a newly joined guest. Existing guests see the roster
      // through the host's peer data channel once it is established.
      const host = peers.find((peer) => peer.role === "host");
      if (host) {
        const hostSocket = socketsByPeer.get(
          peerKey(message.inviteToken, host.peerId),
        );
        if (hostSocket) {
          send(hostSocket, {
            type: "peer_joined",
            version: P2P_PROTOCOL_VERSION,
            peer: self,
          });
        }
      }
      return;
    }

    if (!session) {
      sendError(socket, "invalid_message", "Join a lobby before sending this message.");
      return;
    }

    if (message.type === "signal") {
      const forwarded = rooms.forwardSignal(
        session.inviteToken,
        session.peerId,
        message.toPeerId,
        message.signal,
      );
      if (!forwarded.ok) {
        sendError(socket, errorCodeForRoom(forwarded.code), roomErrorMessage(forwarded.code));
        return;
      }
      const target = socketsByPeer.get(
        peerKey(session.inviteToken, forwarded.value.toPeerId),
      );
      if (!target || target.readyState !== WebSocket.OPEN) {
        sendError(socket, "peer_not_found", "The other player disconnected during connection setup.");
        return;
      }
      send(target, {
        type: "signal",
        version: P2P_PROTOCOL_VERSION,
        fromPeerId: session.peerId,
        signal: forwarded.value.signal,
      });
      return;
    }

    if (message.type === "heartbeat") {
      if (!rooms.heartbeat(session.inviteToken, session.peerId)) {
        sendError(socket, "room_expired", "The lobby expired. Create a new invite link.");
        socket.close(4002, "room_expired");
        closeSession(socket, false);
        return;
      }
      send(socket, {
        type: "heartbeat_ack",
        version: P2P_PROTOCOL_VERSION,
      });
      return;
    }

    if (message.type === "leave_room") {
      closeSession(socket);
      socket.close(1000, "left_room");
    }
  };

  const onUpgrade = (
    request: IncomingMessage,
    socket: import("net").Socket,
    head: Buffer,
  ) => {
    let pathname: string;
    try {
      pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== P2P_PATH) return;
    if (wss.clients.size >= MAX_SIGNALLING_CLIENTS) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (webSocket) => {
      wss.emit("connection", webSocket, request);
    });
  };

  server.on("upgrade", onUpgrade);
  wss.on("connection", (socket) => {
    socketRates.set(socket, {
      windowStartedAt: Date.now(),
      messageCount: 0,
    });
    socket.on("message", (raw, isBinary) => handleMessage(socket, raw, isBinary));
    socket.on("close", () => closeSession(socket));
    socket.on("error", (error) => {
      log.warn("Peer-hosted signalling socket error: " + error.message);
      closeSession(socket);
    });
  });

  const sweeper = setInterval(() => {
    const expired = new Set(rooms.removeExpiredRooms());
    if (expired.size === 0) return;
    for (const [socket, session] of sessions) {
      if (!expired.has(session.inviteToken as never)) continue;
      sendError(socket, "room_expired", "The lobby expired. Create a new invite link.");
      sessions.delete(socket);
      socketsByPeer.delete(peerKey(session.inviteToken, session.peerId));
      socket.close(4002, "room_expired");
    }
  }, ROOM_SWEEP_INTERVAL_MS);
  sweeper.unref?.();

  log.info("Peer-hosted WebRTC signalling endpoint enabled at /p2p");

  return () => {
    clearInterval(sweeper);
    server.off("upgrade", onUpgrade);
    for (const socket of wss.clients) {
      closeSession(socket, false);
      socket.close(1001, "server_shutdown");
    }
    wss.close();
  };
}
