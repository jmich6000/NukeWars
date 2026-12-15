import { describe, expect, test } from "vitest";
import { peerSignallingUrl } from "../../src/client/p2p/PeerHostedConnection";

describe("peerSignallingUrl", () => {
  test("uses secure WebSockets on HTTPS pages", () => {
    expect(
      peerSignallingUrl({
        protocol: "https:",
        host: "nukewars.example",
      }),
    ).toBe("wss://nukewars.example/p2p");
  });

  test("uses regular WebSockets for local HTTP development", () => {
    expect(
      peerSignallingUrl({
        protocol: "http:",
        host: "localhost:9000",
      }),
    ).toBe("ws://localhost:9000/p2p");
  });
});
