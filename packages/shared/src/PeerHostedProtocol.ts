import {
  ClanTagSchema,
  ID,
  IntentSchema,
  JoinUsernameSchema,
} from "@openfront/engine-api/Schemas";
import { z } from "zod";
import {
  ClientAnonymizeSchema,
  GameInfoSchema,
  ServerMessageSchema,
} from "./WireSchemas";

/**
 * Signalling protocol for private, browser-hosted NukeWars matches.
 *
 * These messages only establish WebRTC peer connections. They must never
 * carry the game's ordinary turn stream; gameplay uses the peer data channel.
 */
export const P2P_PROTOCOL_VERSION = 1 as const;
export const MAX_PEER_HOSTED_CONNECTIONS = 16;

export const PeerIdSchema = z
  .string()
  .min(8)
  .max(80)
  .regex(/^[A-Za-z0-9_-]+$/);

export const InviteTokenSchema = z
  .string()
  .min(22)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

export const PeerDisplayNameSchema = z.string().trim().min(1).max(24);

export const PeerDescriptorSchema = z
  .object({
    peerId: PeerIdSchema,
    displayName: PeerDisplayNameSchema,
    role: z.enum(["host", "guest"]),
  })
  .strict();

export const PeerSessionDescriptionSchema = z
  .object({
    type: z.enum(["offer", "answer"]),
    sdp: z.string().min(1).max(256_000),
  })
  .strict();

export const PeerIceCandidateSchema = z
  .object({
    // An empty candidate is permitted for the end-of-candidates marker.
    candidate: z.string().max(4096),
    sdpMid: z.string().max(256).nullable().optional(),
    sdpMLineIndex: z.number().int().nonnegative().nullable().optional(),
    usernameFragment: z.string().max(256).optional(),
  })
  .strict();

export const PeerSignalSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("description"),
      description: PeerSessionDescriptionSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("candidate"),
      candidate: PeerIceCandidateSchema,
    })
    .strict(),
]);

export const PeerSignallingErrorCodeSchema = z.enum([
  "room_not_found",
  "room_full",
  "server_full",
  "room_expired",
  "peer_not_found",
  "invalid_signal_route",
  "already_in_room",
  "invite_token_collision",
  "invalid_message",
  "unsupported_version",
  "host_disconnected",
  "rate_limited",
  "internal_error",
]);

export type PeerSignallingErrorCode = z.infer<
  typeof PeerSignallingErrorCodeSchema
>;

const VersionSchema = z.literal(P2P_PROTOCOL_VERSION);

export const SignallingClientMessageSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("create_room"),
      version: VersionSchema,
      displayName: PeerDisplayNameSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("join_room"),
      version: VersionSchema,
      inviteToken: InviteTokenSchema,
      displayName: PeerDisplayNameSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("signal"),
      version: VersionSchema,
      toPeerId: PeerIdSchema,
      signal: PeerSignalSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("leave_room"),
      version: VersionSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("heartbeat"),
      version: VersionSchema,
    })
    .strict(),
]);

export const SignallingServerMessageSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("room_created"),
      version: VersionSchema,
      inviteToken: InviteTokenSchema,
      self: PeerDescriptorSchema,
      peers: z.array(PeerDescriptorSchema).max(MAX_PEER_HOSTED_CONNECTIONS - 1),
    })
    .strict(),
  z
    .object({
      type: z.literal("room_joined"),
      version: VersionSchema,
      self: PeerDescriptorSchema,
      peers: z.array(PeerDescriptorSchema).max(15),
    })
    .strict(),
  z
    .object({
      type: z.literal("peer_joined"),
      version: VersionSchema,
      peer: PeerDescriptorSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("peer_left"),
      version: VersionSchema,
      peerId: PeerIdSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("signal"),
      version: VersionSchema,
      fromPeerId: PeerIdSchema,
      signal: PeerSignalSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("error"),
      version: VersionSchema,
      code: PeerSignallingErrorCodeSchema,
      message: z.string().max(256),
    })
    .strict(),
  z
    .object({
      type: z.literal("heartbeat_ack"),
      version: VersionSchema,
    })
    .strict(),
]);

export type PeerId = z.infer<typeof PeerIdSchema>;
export type InviteToken = z.infer<typeof InviteTokenSchema>;
export type PeerDescriptor = z.infer<typeof PeerDescriptorSchema>;
export type PeerSignal = z.infer<typeof PeerSignalSchema>;
export type SignallingClientMessage = z.infer<
  typeof SignallingClientMessageSchema
>;
export type SignallingServerMessage = z.infer<
  typeof SignallingServerMessageSchema
>;


/**
 * Peer data-channel messages. These are separate from signalling messages:
 * they travel directly between the host and guest over WebRTC.
 *
 * A guest can only send a hello, an intent, or a rejoin cursor. In particular,
 * the client join message (which carries account/creator tokens) is not part
 * of this protocol and must never be relayed to another player.
 */
export const PeerHostedClientMessageSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("hello"),
      version: VersionSchema,
      username: JoinUsernameSchema,
      clanTag: ClanTagSchema,
      anonymize: ClientAnonymizeSchema.optional(),
      spectator: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("intent"),
      version: VersionSchema,
      intent: IntentSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("rejoin"),
      version: VersionSchema,
      lastTurn: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      type: z.literal("spectate"),
      version: VersionSchema,
      spectator: z.boolean(),
    })
    .strict(),
]);

export const PeerHostedServerMessageSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("lobby"),
      version: VersionSchema,
      lobby: GameInfoSchema,
      myClientID: ID,
    })
    .strict(),
  z
    .object({
      type: z.literal("server_message"),
      version: VersionSchema,
      message: ServerMessageSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("host_left"),
      version: VersionSchema,
    })
    .strict(),
]);

export type PeerHostedClientMessage = z.infer<
  typeof PeerHostedClientMessageSchema
>;
export type PeerHostedServerMessage = z.infer<
  typeof PeerHostedServerMessageSchema
>;
