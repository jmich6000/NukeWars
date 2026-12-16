import { randomBytes } from "crypto";
import {
  MAX_PEER_HOSTED_CONNECTIONS,
  InviteTokenSchema,
  PeerDescriptorSchema,
  PeerDisplayNameSchema,
  PeerIdSchema,
} from "@openfront/shared/PeerHostedProtocol";
import type {
  InviteToken,
  PeerDescriptor,
  PeerId,
  PeerSignal,
} from "@openfront/shared/PeerHostedProtocol";

export const DEFAULT_PEER_ROOM_TTL_MS = 60 * 60 * 1000;
export const DEFAULT_MAX_PEERS_PER_ROOM = MAX_PEER_HOSTED_CONNECTIONS;

export type PeerRoomErrorCode =
  | "room_not_found"
  | "room_full"
  | "server_full"
  | "peer_not_found"
  | "invalid_signal_route"
  | "invite_token_collision"
  | "invalid_message";

export type PeerRoomResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: PeerRoomErrorCode };

export interface PeerRoomOptions {
  now?: () => number;
  makeInviteToken?: () => string;
  makePeerId?: () => string;
  roomTtlMs?: number;
  maxPeersPerRoom?: number;
  maxRooms?: number;
}

interface PeerRoom {
  inviteToken: InviteToken;
  hostPeerId: PeerId;
  peers: Map<PeerId, PeerDescriptor>;
  lastActivityAt: number;
}

export interface CreatedPeerRoom {
  inviteToken: InviteToken;
  self: PeerDescriptor;
  peers: PeerDescriptor[];
}

export interface JoinedPeerRoom {
  self: PeerDescriptor;
  peers: PeerDescriptor[];
}

export interface ForwardedPeerSignal {
  fromPeerId: PeerId;
  toPeerId: PeerId;
  signal: PeerSignal;
}

export interface DepartedPeer {
  peerId: PeerId;
  hostLeft: boolean;
  remainingPeers: PeerDescriptor[];
}

/**
 * In-memory rendezvous state for peer-hosted private matches.
 *
 * The registry stores only room membership and routes WebRTC setup messages.
 * Game turns and other gameplay data must travel over the host/guest
 * WebRTC data channels, never through this registry.
 *
 * A WebSocket adapter is responsible for associating each socket with the
 * peer ID returned here and calling leavePeer() when that socket closes.
 */
export class PeerHostedRooms {
  private readonly rooms = new Map<InviteToken, PeerRoom>();
  private readonly now: () => number;
  private readonly makeInviteToken: () => string;
  private readonly makePeerId: () => string;
  private readonly roomTtlMs: number;
  private readonly maxPeersPerRoom: number;
  private readonly maxRooms: number;

  constructor(options: PeerRoomOptions = {}) {
    this.now = options.now ?? Date.now;
    this.makeInviteToken =
      options.makeInviteToken ??
      (() => randomBytes(18).toString("base64url"));
    this.makePeerId =
      options.makePeerId ?? (() => randomBytes(12).toString("base64url"));
    this.roomTtlMs = options.roomTtlMs ?? DEFAULT_PEER_ROOM_TTL_MS;
    this.maxPeersPerRoom =
      options.maxPeersPerRoom ?? DEFAULT_MAX_PEERS_PER_ROOM;
    this.maxRooms = options.maxRooms ?? 1000;

    if (!Number.isInteger(this.roomTtlMs) || this.roomTtlMs <= 0) {
      throw new Error("roomTtlMs must be a positive integer");
    }
    if (
      !Number.isInteger(this.maxPeersPerRoom) ||
      this.maxPeersPerRoom < 2 ||
      this.maxPeersPerRoom > 16
    ) {
      throw new Error("maxPeersPerRoom must be between 2 and 16");
    }
    if (!Number.isInteger(this.maxRooms) || this.maxRooms < 1) {
      throw new Error("maxRooms must be a positive integer");
    }
  }

  createRoom(displayName: string): PeerRoomResult<CreatedPeerRoom> {
    this.removeExpiredRooms();
    if (this.rooms.size >= this.maxRooms) {
      return { ok: false, code: "server_full" };
    }

    const name = PeerDisplayNameSchema.safeParse(displayName);
    if (!name.success) {
      return { ok: false, code: "invalid_message" };
    }

    let inviteToken: InviteToken | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      const parsed = InviteTokenSchema.safeParse(this.makeInviteToken());
      if (parsed.success && !this.rooms.has(parsed.data)) {
        inviteToken = parsed.data;
        break;
      }
    }
    if (inviteToken === undefined) {
      return { ok: false, code: "invite_token_collision" };
    }

    const host: PeerDescriptor = PeerDescriptorSchema.parse({
      peerId: this.newPeerId(),
      displayName: name.data,
      role: "host",
    });
    const now = this.now();
    const room: PeerRoom = {
      inviteToken,
      hostPeerId: host.peerId,
      peers: new Map([[host.peerId, host]]),
      lastActivityAt: now,
    };
    this.rooms.set(inviteToken, room);

    return {
      ok: true,
      value: { inviteToken, self: host, peers: [] },
    };
  }

  joinRoom(
    inviteToken: string,
    displayName: string,
  ): PeerRoomResult<JoinedPeerRoom> {
    this.removeExpiredRooms();

    const parsedToken = InviteTokenSchema.safeParse(inviteToken);
    if (!parsedToken.success) {
      return { ok: false, code: "room_not_found" };
    }
    const room = this.rooms.get(parsedToken.data);
    if (room === undefined) {
      return { ok: false, code: "room_not_found" };
    }

    const name = PeerDisplayNameSchema.safeParse(displayName);
    if (!name.success) {
      return { ok: false, code: "invalid_message" };
    }
    if (room.peers.size >= this.maxPeersPerRoom) {
      return { ok: false, code: "room_full" };
    }

    const guest: PeerDescriptor = PeerDescriptorSchema.parse({
      peerId: this.newPeerId(room),
      displayName: name.data,
      role: "guest",
    });
    const existingPeers = [...room.peers.values()];
    room.peers.set(guest.peerId, guest);
    room.lastActivityAt = this.now();

    return {
      ok: true,
      value: { self: guest, peers: existingPeers },
    };
  }

  forwardSignal(
    inviteToken: string,
    fromPeerId: string,
    toPeerId: string,
    signal: PeerSignal,
  ): PeerRoomResult<ForwardedPeerSignal> {
    this.removeExpiredRooms();
    const room = this.rooms.get(inviteToken as InviteToken);
    if (room === undefined) {
      return { ok: false, code: "room_not_found" };
    }

    const from = room.peers.get(fromPeerId as PeerId);
    const to = room.peers.get(toPeerId as PeerId);
    if (from === undefined || to === undefined) {
      return { ok: false, code: "peer_not_found" };
    }

    // Enforce the host-and-guests star topology. Guests may only signal the
    // host, and the host may only signal a guest; guests cannot signal each
    // other through the rendezvous service.
    if (from.role === to.role) {
      return { ok: false, code: "invalid_signal_route" };
    }

    room.lastActivityAt = this.now();
    return {
      ok: true,
      value: {
        fromPeerId: from.peerId,
        toPeerId: to.peerId,
        signal,
      },
    };
  }

  heartbeat(inviteToken: string, peerId: string): boolean {
    this.removeExpiredRooms();
    const room = this.rooms.get(inviteToken as InviteToken);
    if (room === undefined || !room.peers.has(peerId as PeerId)) {
      return false;
    }
    room.lastActivityAt = this.now();
    return true;
  }

  leavePeer(
    inviteToken: string,
    peerId: string,
  ): PeerRoomResult<DepartedPeer> {
    const token = InviteTokenSchema.safeParse(inviteToken);
    const id = PeerIdSchema.safeParse(peerId);
    if (!token.success || !id.success) {
      return { ok: false, code: "peer_not_found" };
    }

    const room = this.rooms.get(token.data);
    if (room === undefined) {
      return { ok: false, code: "room_not_found" };
    }
    const peer = room.peers.get(id.data);
    if (peer === undefined) {
      return { ok: false, code: "peer_not_found" };
    }

    if (peer.role === "host") {
      this.rooms.delete(token.data);
      return {
        ok: true,
        value: { peerId: peer.peerId, hostLeft: true, remainingPeers: [] },
      };
    }

    room.peers.delete(peer.peerId);
    room.lastActivityAt = this.now();
    return {
      ok: true,
      value: {
        peerId: peer.peerId,
        hostLeft: false,
        remainingPeers: [...room.peers.values()],
      },
    };
  }

  /** Remove idle rooms and return their invite tokens for adapter cleanup. */
  removeExpiredRooms(now: number = this.now()): InviteToken[] {
    const expired: InviteToken[] = [];
    for (const [token, room] of this.rooms) {
      if (now - room.lastActivityAt >= this.roomTtlMs) {
        this.rooms.delete(token);
        expired.push(token);
      }
    }
    return expired;
  }

  roomCount(): number {
    return this.rooms.size;
  }

  private newPeerId(room?: PeerRoom): PeerId {
    for (let attempt = 0; attempt < 5; attempt++) {
      const parsed = PeerIdSchema.safeParse(this.makePeerId());
      if (parsed.success && (room === undefined || !room.peers.has(parsed.data))) {
        return parsed.data;
      }
    }
    throw new Error("Could not generate a unique peer ID");
  }
}
