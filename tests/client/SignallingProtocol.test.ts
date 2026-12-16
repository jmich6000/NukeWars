import { describe, expect, test } from "vitest";
import {
  P2P_PROTOCOL_VERSION,
  PeerHostedClientMessageSchema,
  SignallingClientMessageSchema,
  SignallingServerMessageSchema,
} from "../../src/client/p2p/SignallingProtocol";

describe("peer-hosted multiplayer signalling protocol", () => {

  test("accepts a peer greeting over the game data channel", () => {
    expect(
      PeerHostedClientMessageSchema.safeParse({
        type: "hello",
        version: P2P_PROTOCOL_VERSION,
        username: "Friend",
        clanTag: null,
      }).success,
    ).toBe(true);
  });

  test("accepts a player intent but rejects account-bearing join messages", () => {
    expect(
      PeerHostedClientMessageSchema.safeParse({
        type: "intent",
        version: P2P_PROTOCOL_VERSION,
        intent: { type: "spawn", tile: 12 },
      }).success,
    ).toBe(true);
    expect(
      PeerHostedClientMessageSchema.safeParse({
        type: "join",
        version: P2P_PROTOCOL_VERSION,
        gameID: "game123456",
        token: "account-token-must-not-be-relayed",
      }).success,
    ).toBe(false);
  });
  test("accepts a valid host room creation message", () => {
    expect(
      SignallingClientMessageSchema.safeParse({
        type: "create_room",
        version: P2P_PROTOCOL_VERSION,
        displayName: "Host",
      }).success,
    ).toBe(true);
  });

  test("accepts a valid invite-link join message", () => {
    expect(
      SignallingClientMessageSchema.safeParse({
        type: "join_room",
        version: P2P_PROTOCOL_VERSION,
        inviteToken: "Abcdefghijklmnopqrstuv",
        displayName: "Friend",
      }).success,
    ).toBe(true);
  });

  test("rejects unsupported protocol versions", () => {
    expect(
      SignallingClientMessageSchema.safeParse({
        type: "create_room",
        version: 999,
        displayName: "Host",
      }).success,
    ).toBe(false);
  });

  test("rejects malformed invite tokens", () => {
    expect(
      SignallingClientMessageSchema.safeParse({
        type: "join_room",
        version: P2P_PROTOCOL_VERSION,
        inviteToken: "short",
        displayName: "Friend",
      }).success,
    ).toBe(false);
  });

  test("accepts a peer connection description signal", () => {
    expect(
      SignallingClientMessageSchema.safeParse({
        type: "signal",
        version: P2P_PROTOCOL_VERSION,
        toPeerId: "peer_12345678",
        signal: {
          kind: "description",
          description: {
            type: "offer",
            sdp: "v=0\\r\\n...",
          },
        },
      }).success,
    ).toBe(true);
  });

  test("rejects unexpected fields in signalling messages", () => {
    expect(
      SignallingServerMessageSchema.safeParse({
        type: "peer_left",
        version: P2P_PROTOCOL_VERSION,
        peerId: "peer_12345678",
        inviteToken: "should-not-be-here",
      }).success,
    ).toBe(false);
  });
});
