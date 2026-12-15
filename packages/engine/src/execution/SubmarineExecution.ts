import { UnitType } from "@openfront/engine-api/game/GameTypes";
import { zInt, zPlayerRef, zRef } from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { Execution, Game, Player, Unit } from "../game/Game";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";

/**
 * Submarines can launch four ordinary nukes. After the fourth launch, all
 * four launch slots remain unavailable for three times the normal silo
 * cooldown, then return together.
 */
export class SubmarineExecution implements Execution {
  private mg: Game;
  private active = true;
  private submarine: Unit | null = null;

  constructor(
    private owner: Player,
    private tile: number,
  ) {}

  init(mg: Game, ticks: number): void {
    this.mg = mg;
  }

  tick(ticks: number): void {
    if (this.submarine === null) {
      const spawn = this.owner.canBuild(UnitType.Submarine, this.tile);
      if (spawn === false) {
        this.active = false;
        return;
      }
      this.submarine = this.owner.buildUnit(UnitType.Submarine, spawn, {});
    }

    if (!this.submarine.isActive()) {
      this.active = false;
      return;
    }
    if (this.submarine.isUnderConstruction()) return;

    const queue = this.submarine.missileTimerQueue();
    const lastLaunch = queue[queue.length - 1];
    if (
      queue.length >= 4 &&
      lastLaunch !== undefined &&
      ticks - lastLaunch >= this.mg.config().SiloCooldown() * 3
    ) {
      while (queue.length > 0) {
        this.submarine.reloadMissile();
      }
    }
  }

  isActive(): boolean {
    return this.active;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return SubmarineExecutionSnapshot.write({
      active: this.active,
      initialized: this.mg !== undefined,
      owner: w.player(this.owner),
      tile: this.tile,
      submarine:
        this.submarine === null ? null : w.unit(this.submarine),
    });
  }

  restoreSnapshot(s: SubmarineState, r: SnapshotReader): void {
    this.active = s.active;
    if (s.initialized) this.mg = r.game;
    this.owner = r.player(s.owner);
    this.tile = s.tile;
    this.submarine =
      s.submarine === null ? null : r.unit(s.submarine);
  }
}

const SubmarineStateSchema = z.object({
  active: z.boolean(),
  initialized: z.boolean(),
  owner: zPlayerRef(),
  tile: zInt(),
  submarine: zRef().nullable(),
});
type SubmarineState = z.infer<typeof SubmarineStateSchema>;

export const SubmarineExecutionSnapshot = execSnapshotType({
  name: "Submarine",
  version: 1,
  schema: SubmarineStateSchema,
  cls: () => SubmarineExecution,
});
