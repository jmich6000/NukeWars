import type { GameConfig } from "@openfront/engine-api/Schemas";

/**
 * Remove server-only fields before a lobby config crosses the trust boundary.
 * Keep in lockstep with the fields excluded by the normal GameServer.
 */
export function sanitizeConfigForWire(config: GameConfig): GameConfig {
  const copy = { ...config };
  delete copy.pool;
  delete copy.allowedPublicIds;
  delete copy.nameRevealPublicIds;
  return copy;
}
