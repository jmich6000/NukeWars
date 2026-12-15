import { UnitType } from "@openfront/engine-api/game/GameTypes";
import { zInt, zRef } from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { Execution, Game, Unit } from "../game/Game";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";

/** Frigates are specialised escorts: they only engage hostile submarines. */
export class FrigateExecution implements Execution {
  private active = true;
  private mg: Game;
  private lastShotTick = -1_000_000;

  constructor(private frigate: Unit) {}

  init(mg: Game, ticks: number): void {
    this.mg = mg;
  }

  tick(ticks: number): void {
    if (this.frigate.isUnderConstruction()) return;
    if (!this.frigate.isActive()) {
      this.active = false;
      return;
    }
    if (ticks - this.lastShotTick < this.mg.config().warshipShellAttackRate()) {
      return;
    }

    const owner = this.frigate.owner();
    const targets = this.mg.nearbyUnits(
      this.frigate.tile(),
      this.mg.config().warshipTargettingRange(),
      [UnitType.Submarine],
      ({ unit }) =>
        unit.isActive() &&
        unit.owner() !== owner &&
        owner.canAttackPlayer(unit.owner(), true),
    );
    const target = targets[0]?.unit;
    if (target === undefined) return;

    const damage = this.mg.config().unitInfo(UnitType.Shell).damage ?? 250;
    target.modifyHealth(-damage, owner);
    this.lastShotTick = ticks;
  }

  isActive(): boolean {
    return this.active;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return FrigateExecutionSnapshot.write({
      active: this.active,
      initialized: this.mg !== undefined,
      frigate: w.unit(this.frigate),
      lastShotTick: this.lastShotTick,
    });
  }

  restoreSnapshot(s: FrigateState, r: SnapshotReader): void {
    this.active = s.active;
    if (s.initialized) this.mg = r.game;
    this.frigate = r.unit(s.frigate);
    this.lastShotTick = s.lastShotTick;
  }
}

const FrigateStateSchema = z.object({
  active: z.boolean(),
  initialized: z.boolean(),
  frigate: zRef(),
  lastShotTick: zInt(),
});
type FrigateState = z.infer<typeof FrigateStateSchema>;

export const FrigateExecutionSnapshot = execSnapshotType({
  name: "Frigate",
  version: 1,
  schema: FrigateStateSchema,
  cls: () => FrigateExecution,
});
