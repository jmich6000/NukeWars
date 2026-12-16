import { BuildMenus, UnitType } from "@openfront/engine-api/game/GameTypes";
import { describe, expect, test } from "vitest";
import { flattenedBuildTable } from "../../src/client/hud/layers/BuildMenu";

describe("BuildMenu unit entries", () => {
  const entries = new Map(flattenedBuildTable.map((item) => [item.unitType, item]));

  test("has one entry for every unit exposed by BuildMenus", () => {
    expect([...entries.keys()].sort()).toEqual([...BuildMenus.types].sort());
  });

  test("gives every added unit a distinct icon", () => {
    const addedUnits = [
      UnitType.Drone,
      UnitType.CruiseMissile,
      UnitType.Submarine,
      UnitType.Frigate,
      UnitType.AdvancedLaunchpad,
      UnitType.RadarTower,
      UnitType.AdvancedSAM,
      UnitType.LaserAirDefense,
      UnitType.MaterialFactory,
    ] as const;
    const icons = addedUnits.map((unitType) => entries.get(unitType)?.icon);

    expect(icons.every((icon) => typeof icon === "string" && icon.length > 0)).toBe(true);
    expect(new Set(icons).size).toBe(addedUnits.length);
  });
});
