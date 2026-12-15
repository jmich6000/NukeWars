import http, { IncomingMessage } from "http";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  P2P_PROTOCOL_VERSION,
  SignallingClientMessageSchema,
  SignallingServerMessage,
} from "@openfront/shared/PeerHostedProtocol";
import { PeerHostedRooms, type PeerRoomErrorCode } from "./PeerHostedRooms";

const P2P_PATH = "/p2p";
const MAX_MESSAGE_BYTES = 300_000;
const RATE_WINDOW_MS = 10_000;
const MAX_MESSAGES_PER_WINDOW = 60;
const ROOM_SWEEP_INTERVAL_MS = 30_000;

interface PeerSocketSession {
  inviteToken: string;
  peerId: string;
  role: "host" | "guest";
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
  const socketsByPeer = new Map<string, WebSocket>();

  const send = (socket: WebSocket, message: SignallingServerMessage) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(message));
  };

  const sendError = (
    socket: WebSocket,
    code: SignallingServerMessage extends infer _T
      ? string
      : never,
    message: string,
  ) => {
    // Keep the error code constrained to the shared wire protocol at runtime.
    const allowed = new Set([
      "room_not_found",
      "room_full",
      "server_full",
      "room_expired",
      "peer_not_found",
      "invalid_signal_route",
      "already_in_room",
      "invalid_message",
      "unsupported_version",
      "rate_limited",
      "invite_token_collision",
      "host_disconnected",
      "internal_error",
    ]);
    const safeCode = allowed.has(code) ? code : "internal_error";
    send(socket, {
      type: "error",
      version: P2P_PROTOCOL_VERSION,
      code: safeCode as SignallingServerMessage & never,
      message: message.slice(0, 256),
    } as SignallingServerMessage);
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

  const errorCodeForRoom = (code: PeerRoomErrorCode): string => {
    return code;
  };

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
    if (session) {
      if (now - session.windowStartedAt >= RATE_WINDOW_MS) {
        session.windowStartedAt = now;
        session.messageCount = 0;
      }
      session.messageCount++;
      if (session.messageCount > MAX_MESSAGES_PER_WINDOW) {
        sendError(socket, "rate_limited", "Too many lobby messages. Try again shortly.");
        socket.close(4008, "rate_limited");
        closeSession(socket);
        return;
      }
    }

    if (isBinary) {
      sendError(socket, "invalid_message", "Signalling messages must be JSON text.");
      return;
    }

    const text = typeof raw === "string" ? raw : raw.toString();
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
        windowStartedAt: now,
        messageCount: 0,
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
        windowStartedAt: now,
        messageCount: 0,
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

  const onUpgrade = (request: IncomingMessage, socket: import("net").Socket, head: Buffer) => {
    let pathname: string;
    try {
      pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== P2P_PATH) return;
    wss.handleUpgrade(request, socket, head, (webSocket) => {
      wss.emit("connection", webSocket, request);
    });
  };

  server.on("upgrade", onUpgrade);
  wss.on("connection", (socket) => {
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
