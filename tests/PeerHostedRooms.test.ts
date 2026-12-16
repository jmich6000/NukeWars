import { describe, expect, test } from "vitest";
import { PeerHostedRooms } from "../src/server/PeerHostedRooms";

function makeRooms(options: {
  maxPeersPerRoom?: number;
  roomTtlMs?: number;
} = {}) {
  let nextToken = 0;
  let nextPeer = 0;
  let now = 1_000;

  const rooms = new PeerHostedRooms({
    now: () => now,
    makeInviteToken: () =>
      `invite_token_${String(++nextToken).padStart(12, "0")}`,
    makePeerId: () => `peer_${String(++nextPeer).padStart(8, "0")}`,
    ...options,
  });

  return {
    rooms,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("PeerHostedRooms", () => {
  test("creates an invite room with one host", () => {
    const { rooms } = makeRooms();
    const created = rooms.createRoom("Host");

    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.value.inviteToken).toHaveLength(24);
    expect(created.value.self.role).toBe("host");
    expect(created.value.self.displayName).toBe("Host");
    expect(created.value.peers).toEqual([]);
    expect(rooms.roomCount()).toBe(1);
  });

  test("lets guests join and returns the existing roster", () => {
    const { rooms } = makeRooms();
    const created = rooms.createRoom("Host");
    if (!created.ok) throw new Error("room creation failed");

    const joined = rooms.joinRoom(created.value.inviteToken, "Friend");
    expect(joined.ok).toBe(true);
    if (!joined.ok) return;

    expect(joined.value.self.role).toBe("guest");
    expect(joined.value.peers).toEqual([created.value.self]);
  });

  test("enforces the player cap including the host", () => {
    const { rooms } = makeRooms({ maxPeersPerRoom: 2 });
    const created = rooms.createRoom("Host");
    if (!created.ok) throw new Error("room creation failed");

    expect(rooms.joinRoom(created.value.inviteToken, "Friend").ok).toBe(true);
    expect(rooms.joinRoom(created.value.inviteToken, "Another friend")).toEqual({
      ok: false,
      code: "room_full",
    });
  });

  test("only forwards WebRTC signalling between a guest and the host", () => {
    const { rooms } = makeRooms();
    const created = rooms.createRoom("Host");
    if (!created.ok) throw new Error("room creation failed");
    const first = rooms.joinRoom(created.value.inviteToken, "Friend");
    const second = rooms.joinRoom(created.value.inviteToken, "Friend 2");
    if (!first.ok || !second.ok) throw new Error("guest join failed");

    const signal = {
      kind: "description" as const,
      description: { type: "offer" as const, sdp: "v=0\\r\\n..." },
    };

    expect(
      rooms.forwardSignal(
        created.value.inviteToken,
        first.value.self.peerId,
        created.value.self.peerId,
        signal,
      ),
    ).toEqual({
      ok: true,
      value: {
        fromPeerId: first.value.self.peerId,
        toPeerId: created.value.self.peerId,
        signal,
      },
    });

    expect(
      rooms.forwardSignal(
        created.value.inviteToken,
        first.value.self.peerId,
        second.value.self.peerId,
        signal,
      ),
    ).toEqual({ ok: false, code: "invalid_signal_route" });
  });

  test("a guest can leave without ending the room", () => {
    const { rooms } = makeRooms();
    const created = rooms.createRoom("Host");
    if (!created.ok) throw new Error("room creation failed");
    const joined = rooms.joinRoom(created.value.inviteToken, "Friend");
    if (!joined.ok) throw new Error("guest join failed");

    const left = rooms.leavePeer(
      created.value.inviteToken,
      joined.value.self.peerId,
    );
    expect(left).toEqual({
      ok: true,
      value: {
        peerId: joined.value.self.peerId,
        hostLeft: false,
        remainingPeers: [created.value.self],
      },
    });
    expect(rooms.roomCount()).toBe(1);
  });

  test("the room ends when the host leaves", () => {
    const { rooms } = makeRooms();
    const created = rooms.createRoom("Host");
    if (!created.ok) throw new Error("room creation failed");
    rooms.joinRoom(created.value.inviteToken, "Friend");

    expect(
      rooms.leavePeer(created.value.inviteToken, created.value.self.peerId),
    ).toEqual({
      ok: true,
      value: {
        peerId: created.value.self.peerId,
        hostLeft: true,
        remainingPeers: [],
      },
    });
    expect(rooms.roomCount()).toBe(0);
    expect(rooms.joinRoom(created.value.inviteToken, "Late friend")).toEqual({
      ok: false,
      code: "room_not_found",
    });
  });

  test("expires idle rooms and keeps active rooms alive with heartbeats", () => {
    const { rooms, advance } = makeRooms({ roomTtlMs: 10_000 });
    const created = rooms.createRoom("Host");
    if (!created.ok) throw new Error("room creation failed");

    advance(9_000);
    expect(rooms.heartbeat(created.value.inviteToken, created.value.self.peerId)).toBe(
      true,
    );
    advance(9_000);
    expect(rooms.removeExpiredRooms()).toEqual([]);
    advance(1_000);
    expect(rooms.removeExpiredRooms()).toEqual([created.value.inviteToken]);
    expect(rooms.roomCount()).toBe(0);
  });
});
