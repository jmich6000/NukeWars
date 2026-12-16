import {
  P2P_PROTOCOL_VERSION,
  SignallingServerMessageSchema,
  type InviteToken,
  type PeerDescriptor,
  type PeerSignal,
  type SignallingClientMessage,
  type SignallingServerMessage,
} from "@openfront/shared/PeerHostedProtocol";

export interface PeerHostedRoom {
  inviteToken: InviteToken;
  self: PeerDescriptor;
  peers: PeerDescriptor[];
}

export interface PeerHostedConnectionCallbacks {
  onPeerJoined?: (peer: PeerDescriptor) => void;
  onPeerLeft?: (peerId: string) => void;
  onData?: (peerId: string, message: unknown) => void;
  onConnectionState?: (
    peerId: string,
    state: RTCPeerConnectionState | RTCDataChannelState,
  ) => void;
  onError?: (message: string) => void;
  onSignallingDisconnected?: () => void;
}

interface PeerConnectionEntry {
  connection: RTCPeerConnection;
  channel: RTCDataChannel | null;
  pendingCandidates: RTCIceCandidateInit[];
}

/** Build the signalling WebSocket URL for the current page origin. */
export function peerSignallingUrl(locationLike: {
  protocol: string;
  host: string;
}): string {
  const scheme = locationLike.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${locationLike.host}/p2p`;
}

export interface PeerHostedConnectionOptions {
  signallingUrl?: string;
  iceServers?: RTCIceServer[];
  callbacks?: PeerHostedConnectionCallbacks;
}

/**
 * Browser WebRTC connection manager for a host-and-guests topology.
 *
 * The signalling WebSocket is used only for room membership and exchanging
 * WebRTC descriptions/candidates. Application payloads are JSON messages sent
 * over the direct, reliable, ordered WebRTC data channels.
 */
export class PeerHostedConnection {
  private readonly signallingUrl: string;
  private readonly iceServers: RTCIceServer[];
  private readonly callbacks: PeerHostedConnectionCallbacks;
  private signalling: WebSocket | null = null;
  private heartbeatTimer: number | null = null;
  private room: PeerHostedRoom | null = null;
  private pendingInviteToken: InviteToken | null = null;
  private readonly peerConnections = new Map<string, PeerConnectionEntry>();
  private readonly dataListeners = new Set<
    (peerId: string, message: unknown) => void
  >();
  // The host can receive a guest's hello before Main finishes constructing
  // the host Transport/Authority. Buffer a small number of early messages so
  // the hello is delivered as soon as the authority subscribes.
  private readonly pendingDataMessages: Array<{
    peerId: string;
    message: unknown;
  }> = [];
  private readonly pendingPeerLeft: string[] = [];
  private static readonly MAX_PENDING_DATA_MESSAGES = 128;
  private readonly peerJoinedListeners = new Set<
    (peer: PeerDescriptor) => void
  >();
  private readonly peerLeftListeners = new Set<(peerId: string) => void>();
  private readonly connectionStateListeners = new Set<
    (
      peerId: string,
      state: RTCPeerConnectionState | RTCDataChannelState,
    ) => void
  >();
  private readonly errorListeners = new Set<(message: string) => void>();
  private readonly signallingDisconnectListeners = new Set<() => void>();
  private closed = false;
  private roomPromise:
    | {
        resolve: (room: PeerHostedRoom) => void;
        reject: (error: Error) => void;
      }
    | undefined;

  constructor(options: PeerHostedConnectionOptions = {}) {
    this.signallingUrl =
      options.signallingUrl ??
      peerSignallingUrl(window.location);
    this.iceServers =
      options.iceServers ??
      [{ urls: ["stun:stun.l.google.com:19302"] }];
    this.callbacks = options.callbacks ?? {};
  }

  async createRoom(displayName: string): Promise<PeerHostedRoom> {
    await this.openSignalling();
    return this.requestRoom({
      type: "create_room",
      version: P2P_PROTOCOL_VERSION,
      displayName,
    });
  }

  async joinRoom(
    inviteToken: InviteToken,
    displayName: string,
  ): Promise<PeerHostedRoom> {
    await this.openSignalling();
    this.pendingInviteToken = inviteToken;
    try {
      return await this.requestRoom({
        type: "join_room",
        version: P2P_PROTOCOL_VERSION,
        inviteToken,
        displayName,
      });
    } finally {
      this.pendingInviteToken = null;
    }
  }

  getRoom(): PeerHostedRoom | null {
    return this.room;
  }

  subscribeData(
    listener: (peerId: string, message: unknown) => void,
  ): () => void {
    this.dataListeners.add(listener);
    if (this.dataListeners.size === 1) {
      for (const pending of this.pendingDataMessages.splice(0)) {
        this.dispatchData(pending.peerId, pending.message);
      }
    }
    return () => this.dataListeners.delete(listener);
  }

  private dispatchData(peerId: string, message: unknown): void {
    this.callbacks.onData?.(peerId, message);
    for (const listener of this.dataListeners) {
      listener(peerId, message);
    }
  }

  subscribePeerJoined(listener: (peer: PeerDescriptor) => void): () => void {
    this.peerJoinedListeners.add(listener);
    return () => this.peerJoinedListeners.delete(listener);
  }

  subscribePeerLeft(listener: (peerId: string) => void): () => void {
    this.peerLeftListeners.add(listener);
    if (this.peerLeftListeners.size === 1) {
      for (const peerId of this.pendingPeerLeft.splice(0)) {
        this.dispatchPeerLeft(peerId);
      }
    }
    return () => this.peerLeftListeners.delete(listener);
  }

  private dispatchPeerLeft(peerId: string): void {
    this.callbacks.onPeerLeft?.(peerId);
    for (const listener of this.peerLeftListeners) listener(peerId);
  }

  subscribeConnectionState(
    listener: (
      peerId: string,
      state: RTCPeerConnectionState | RTCDataChannelState,
    ) => void,
  ): () => void {
    this.connectionStateListeners.add(listener);
    return () => this.connectionStateListeners.delete(listener);
  }

  subscribeError(listener: (message: string) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  subscribeSignallingDisconnected(listener: () => void): () => void {
    this.signallingDisconnectListeners.add(listener);
    return () => this.signallingDisconnectListeners.delete(listener);
  }

  connectedPeers(): string[] {
    return [...this.peerConnections.entries()]
      .filter(([, entry]) => entry.channel?.readyState === "open")
      .map(([peerId]) => peerId);
  }

  waitForPeerDataChannel(
    peerId: string,
    timeoutMs = 30_000,
  ): Promise<void> {
    const current = this.peerConnections.get(peerId);
    if (current?.channel?.readyState === "open") return Promise.resolve();

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timeout);
        unsubscribe();
        if (error) reject(error);
        else resolve();
      };
      const check = () => {
        const entry = this.peerConnections.get(peerId);
        if (entry?.channel?.readyState === "open") {
          finish();
        } else if (
          entry?.connection.connectionState === "failed" ||
          entry?.connection.connectionState === "closed"
        ) {
          finish(new Error("Could not establish a direct connection to the host."));
        }
      };
      const unsubscribe = this.subscribeConnectionState((changedPeerId) => {
        if (changedPeerId === peerId) check();
      });
      const timeout = window.setTimeout(
        () => finish(new Error("The host did not accept the peer connection in time.")),
        timeoutMs,
      );
      check();
    });
  }

  sendToPeer(peerId: string, message: unknown): boolean {
    const channel = this.peerConnections.get(peerId)?.channel;
    if (!channel || channel.readyState !== "open") return false;
    try {
      channel.send(JSON.stringify(message));
      return true;
    } catch (error) {
      this.callbacks.onError?.(
        error instanceof Error ? error.message : "Could not send peer message.",
      );
      return false;
    }
  }

  broadcast(message: unknown): string[] {
    const failed: string[] = [];
    for (const peerId of this.peerConnections.keys()) {
      if (!this.sendToPeer(peerId, message)) failed.push(peerId);
    }
    return failed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.roomPromise?.reject(
      new Error("The peer-hosted lobby connection was closed."),
    );
    this.roomPromise = undefined;
    if (this.signalling) {
      const socket = this.signalling;
      if (socket.readyState === WebSocket.OPEN) {
        this.sendSignalling({
          type: "leave_room",
          version: P2P_PROTOCOL_VERSION,
        });
      }
      // close() also aborts a CONNECTING WebSocket; otherwise a modal closed
      // during the initial handshake could leave an untracked open socket.
      socket.close(1000, "left_room");
    }
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const entry of this.peerConnections.values()) {
      entry.channel?.close();
      entry.connection.close();
    }
    this.peerConnections.clear();
    this.pendingDataMessages.length = 0;
    this.pendingPeerLeft.length = 0;
    this.dataListeners.clear();
    this.peerLeftListeners.clear();
    this.signalling = null;
  }

  private async openSignalling(): Promise<void> {
    if (this.closed) throw new Error("This peer session has been closed.");
    if (this.signalling?.readyState === WebSocket.OPEN) return;
    if (this.signalling?.readyState === WebSocket.CONNECTING) {
      await new Promise<void>((resolve, reject) => {
        const socket = this.signalling!;
        const opened = () => {
          cleanup();
          resolve();
        };
        const failed = () => {
          cleanup();
          reject(new Error("Could not connect to the lobby service."));
        };
        const cleanup = () => {
          socket.removeEventListener("open", opened);
          socket.removeEventListener("error", failed);
          socket.removeEventListener("close", failed);
        };
        socket.addEventListener("open", opened, { once: true });
        socket.addEventListener("error", failed, { once: true });
        socket.addEventListener("close", failed, { once: true });
      });
      return;
    }

    const socket = new WebSocket(this.signallingUrl);
    this.signalling = socket;
    socket.addEventListener("message", (event) => this.onSignallingMessage(event));
    socket.addEventListener("close", () => {
      if (this.signalling === socket) {
        this.signalling = null;
        this.stopHeartbeat();
        this.roomPromise?.reject(
          new Error("The lobby signalling connection was closed."),
        );
        this.roomPromise = undefined;
        if (!this.closed) {
          this.callbacks.onSignallingDisconnected?.();
          for (const listener of this.signallingDisconnectListeners) listener();
        }
      }
    });
    await new Promise<void>((resolve, reject) => {
      const opened = () => {
        cleanup();
        resolve();
      };
      const failed = () => {
        cleanup();
        reject(new Error("Could not connect to the lobby service."));
      };
      const cleanup = () => {
        socket.removeEventListener("open", opened);
        socket.removeEventListener("error", failed);
        socket.removeEventListener("close", failed);
      };
      socket.addEventListener("open", opened, { once: true });
      socket.addEventListener("error", failed, { once: true });
      socket.addEventListener("close", failed, { once: true });
    });
  }

  private requestRoom(
    message: Extract<
      SignallingClientMessage,
      { type: "create_room" | "join_room" }
    >,
  ): Promise<PeerHostedRoom> {
    if (this.roomPromise) {
      return Promise.reject(new Error("A lobby request is already in progress."));
    }
    return new Promise((resolve, reject) => {
      this.roomPromise = { resolve, reject };
      this.sendSignalling(message);
    });
  }

  private sendSignalling(message: SignallingClientMessage): void {
    if (!this.signalling || this.signalling.readyState !== WebSocket.OPEN) {
      throw new Error("The lobby signalling connection is not open.");
    }
    this.signalling.send(JSON.stringify(message));
  }

  private onSignallingMessage(event: MessageEvent): void {
    let raw: unknown;
    try {
      raw = JSON.parse(String(event.data));
    } catch {
      this.callbacks.onError?.("The lobby service sent an unreadable message.");
      for (const listener of this.errorListeners) {
        listener("The lobby service sent an unreadable message.");
      }
      return;
    }
    const parsed = SignallingServerMessageSchema.safeParse(raw);
    if (!parsed.success) {
      this.callbacks.onError?.("The lobby service sent an unsupported message.");
      for (const listener of this.errorListeners) {
        listener("The lobby service sent an unsupported message.");
      }
      return;
    }
    this.handleSignallingMessage(parsed.data).catch((error: unknown) => {
      const message =
        error instanceof Error ? error.message : "The peer connection failed.";
      this.callbacks.onError?.(message);
      for (const listener of this.errorListeners) listener(message);
    });
  }

  private async handleSignallingMessage(
    message: SignallingServerMessage,
  ): Promise<void> {
    if (
      message.type === "room_created" ||
      message.type === "room_joined"
    ) {
      const room: PeerHostedRoom = {
        inviteToken:
          message.type === "room_created"
            ? message.inviteToken
            : this.pendingInviteToken!,
        self: message.self,
        peers: message.peers,
      };
      this.room = room;
      this.startHeartbeat();
      this.roomPromise?.resolve(room);
      this.roomPromise = undefined;
      if (message.type === "room_joined") {
        const host = message.peers.find((peer) => peer.role === "host");
        if (!host) {
          throw new Error("The lobby has no connected host.");
        }
        await this.ensurePeerConnection(host.peerId, false);
      }
      return;
    }

    if (message.type === "peer_joined") {
      if (this.room) {
        this.room.peers = [
          ...this.room.peers.filter(
            (peer) => peer.peerId !== message.peer.peerId,
          ),
          message.peer,
        ];
      }
      this.callbacks.onPeerJoined?.(message.peer);
      for (const listener of this.peerJoinedListeners) {
        listener(message.peer);
      }
      if (this.room?.self.role === "host") {
        await this.ensurePeerConnection(message.peer.peerId, true);
      }
      return;
    }

    if (message.type === "peer_left") {
      this.peerConnections.get(message.peerId)?.channel?.close();
      this.peerConnections.get(message.peerId)?.connection.close();
      this.peerConnections.delete(message.peerId);
      if (this.room) {
        this.room.peers = this.room.peers.filter(
          (peer) => peer.peerId !== message.peerId,
        );
      }
      if (this.peerLeftListeners.size === 0 && !this.callbacks.onPeerLeft) {
        this.pendingPeerLeft.push(message.peerId);
      } else {
        this.dispatchPeerLeft(message.peerId);
      }
      return;
    }

    if (message.type === "signal") {
      await this.applyPeerSignal(message.fromPeerId, message.signal);
      return;
    }

    if (message.type === "heartbeat_ack") return;

    if (message.type === "error") {
      this.callbacks.onError?.(message.message);
      for (const listener of this.errorListeners) listener(message.message);
      this.roomPromise?.reject(new Error(message.message));
      this.roomPromise = undefined;
    }
  }

  private async ensurePeerConnection(
    peerId: string,
    createOffer: boolean,
  ): Promise<PeerConnectionEntry> {
    const existing = this.peerConnections.get(peerId);
    if (existing) return existing;

    const connection = new RTCPeerConnection({
      iceServers: this.iceServers,
    });
    const entry: PeerConnectionEntry = {
      connection,
      channel: null,
      pendingCandidates: [],
    };
    this.peerConnections.set(peerId, entry);

    connection.onicecandidate = (event) => {
      if (!event.candidate) return;
      this.sendPeerSignal(peerId, {
        kind: "candidate",
        candidate: {
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
          usernameFragment: event.candidate.usernameFragment ?? undefined,
        },
      });
    };
    connection.onconnectionstatechange = () => {
      this.callbacks.onConnectionState?.(
        peerId,
        connection.connectionState,
      );
      for (const listener of this.connectionStateListeners) {
        listener(peerId, connection.connectionState);
      }
      if (
        connection.connectionState === "failed" ||
        connection.connectionState === "closed"
      ) {
        entry.channel?.close();
      }
    };
    connection.ondatachannel = (event) => {
      this.bindDataChannel(peerId, entry, event.channel);
    };

    if (createOffer) {
      const channel = connection.createDataChannel("nukewars", {
        ordered: true,
      });
      this.bindDataChannel(peerId, entry, channel);
      const offer = await connection.createOffer();
      await connection.setLocalDescription(offer);
      if (connection.localDescription) {
        this.sendPeerSignal(peerId, {
          kind: "description",
          description: {
            type: connection.localDescription.type as "offer" | "answer",
            sdp: connection.localDescription.sdp,
          },
        });
      }
    }

    return entry;
  }

  private bindDataChannel(
    peerId: string,
    entry: PeerConnectionEntry,
    channel: RTCDataChannel,
  ): void {
    entry.channel = channel;
    channel.onopen = () => {
      this.callbacks.onConnectionState?.(peerId, channel.readyState);
      for (const listener of this.connectionStateListeners) {
        listener(peerId, channel.readyState);
      }
    };
    channel.onclose = () => {
      this.callbacks.onConnectionState?.(peerId, channel.readyState);
      for (const listener of this.connectionStateListeners) {
        listener(peerId, channel.readyState);
      }
    };
    channel.onerror = () => {
      this.callbacks.onError?.("A peer data connection reported an error.");
    };
    channel.onmessage = (event) => {
      try {
        const raw = String(event.data);
        if (raw.length > 300_000) {
          this.callbacks.onError?.("A peer sent a message that was too large.");
          return;
        }
        const message = JSON.parse(raw);
        if (this.dataListeners.size === 0 && !this.callbacks.onData) {
          if (
            this.pendingDataMessages.length >=
            PeerHostedConnection.MAX_PENDING_DATA_MESSAGES
          ) {
            this.callbacks.onError?.(
              "The lobby sent too many messages before the game client connected.",
            );
            return;
          }
          this.pendingDataMessages.push({ peerId, message });
          return;
        }
        this.dispatchData(peerId, message);
      } catch {
        this.callbacks.onError?.("A peer sent an invalid game message.");
      }
    };
  }

  private async applyPeerSignal(
    peerId: string,
    signal: PeerSignal,
  ): Promise<void> {
    const isGuest = this.room?.self.role === "guest";
    const entry = await this.ensurePeerConnection(peerId, false);

    if (signal.kind === "candidate") {
      const candidate: RTCIceCandidateInit = signal.candidate;
      if (!entry.connection.remoteDescription) {
        entry.pendingCandidates.push(candidate);
      } else {
        await entry.connection.addIceCandidate(candidate);
      }
      return;
    }

    await entry.connection.setRemoteDescription(signal.description);
    for (const candidate of entry.pendingCandidates.splice(0)) {
      await entry.connection.addIceCandidate(candidate);
    }

    if (isGuest && signal.description.type === "offer") {
      const answer = await entry.connection.createAnswer();
      await entry.connection.setLocalDescription(answer);
      if (entry.connection.localDescription) {
        this.sendPeerSignal(peerId, {
          kind: "description",
          description: {
            type: "answer",
            sdp: entry.connection.localDescription.sdp,
          },
        });
      }
    }
  }

  private sendPeerSignal(peerId: string, signal: PeerSignal): void {
    if (!this.room) return;
    try {
      this.sendSignalling({
        type: "signal",
        version: P2P_PROTOCOL_VERSION,
        toPeerId: peerId,
        signal,
      });
    } catch (error) {
      this.callbacks.onError?.(
        error instanceof Error ? error.message : "Could not send connection setup.",
      );
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer !== null) return;
    this.heartbeatTimer = window.setInterval(() => {
      if (this.signalling?.readyState === WebSocket.OPEN) {
        this.sendSignalling({
          type: "heartbeat",
          version: P2P_PROTOCOL_VERSION,
        });
      }
    }, 20_000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}
