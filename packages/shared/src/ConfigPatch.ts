import { GameMode } from "@openfront/engine-api/game/GameTypes";
import type { GameConfig, GameConfigPatch } from "@openfront/engine-api/Schemas";
import { adjustForTeams } from "@openfront/engine-lib/game/TeamAssignment";

// Host lobby patches intentionally copy only the fields that the server
// accepts. Game type, pool membership and listing state have separate guarded
// paths and are never client-editable through this patch.
const COPIED_KEYS = [
  "gameMap",
  "gameMapSize",
  "difficulty",
  "nations",
  "bots",
  "infiniteGold",
  "donateGold",
  "infiniteTroops",
  "donateTroops",
  "instantBuild",
  "randomSpawn",
  "gameMode",
  "disabledUnits",
  "playerTeams",
  "allowedPublicIds",
  "trusted",
  "doomsdayClock",
  "overtime",
  "anonymizeNames",
  "nameReveals",
  "nameRevealPublicIds",
  "disableClanTags",
  "crowdControl",
] as const satisfies readonly (keyof GameConfig)[];

const NULLABLE_KEYS = [
  "maxTimerValue",
  "winThresholdTenths",
  "startDelay",
  "spawnImmunityDuration",
  "goldMultiplier",
  "startingGold",
  "disableAlliances",
  "customAllianceDuration",
  "waterNukes",
] as const satisfies readonly (keyof GameConfig)[];

type NullableKey = (typeof NULLABLE_KEYS)[number];

function copy<K extends keyof GameConfig>(
  target: GameConfig,
  patch: Partial<GameConfig>,
  key: K,
): void {
  const value = patch[key];
  if (value !== undefined) target[key] = value;
}

function copyNullable<K extends NullableKey>(
  target: GameConfig,
  patch: Partial<GameConfig>,
  key: K,
): void {
  const value = patch[key];
  if (value !== undefined) {
    target[key] = (value ?? undefined) as GameConfig[K];
  }
}

/** Apply exactly the same config patch semantics to server and P2P lobbies. */
export function applyGameConfigPatch(
  target: GameConfig,
  patch: GameConfigPatch,
): void {
  const { maxPlayers, ...rest } = patch;
  for (const key of COPIED_KEYS) copy(target, rest, key);
  for (const key of NULLABLE_KEYS) copyNullable(target, rest, key);

  // maxPlayers is nullable on the wire but optional (not nullable) in the
  // stored config. Null means remove the cap.
  if (maxPlayers !== undefined) {
    target.maxPlayers = maxPlayers ?? undefined;
  }

  if (
    target.gameMode === GameMode.Team &&
    target.maxPlayers !== undefined &&
    (maxPlayers !== undefined ||
      patch.gameMode !== undefined ||
      patch.playerTeams !== undefined)
  ) {
    target.maxPlayers = adjustForTeams(target.maxPlayers, target.playerTeams);
  }

  // Omitting the hostCheats block means clear it, matching the regular server.
  target.hostCheats = patch.hostCheats;
}

export function hostCheatsEnabled(hc: GameConfig["hostCheats"]): boolean {
  return (
    hc !== undefined &&
    (hc.infiniteGold === true ||
      hc.infiniteTroops === true ||
      typeof hc.goldMultiplier === "number" ||
      typeof hc.startingGold === "number")
  );
}
