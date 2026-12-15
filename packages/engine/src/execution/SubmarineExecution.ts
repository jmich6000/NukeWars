import { zRef } from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { Execution, Game, Unit } from "../game/Game";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";

/** A submarine can launch four ordinary missiles before its long reload. */
export class SubmarineExecution implements Execution {
  private active = true;
  private mg: Game;

  constructor(private submarine: Unit) {}

  init(mg: Game, ticks: number): void {
    this.mg = mg;
  }

  tick(ticks: number): void {
    if (this.submarine.isUnderConstruction()) return;
    if (!this.submarine.isActive()) {
      this.active = false;
      return;
    }

    const queue = this.submarine.missileTimerQueue();
    if (queue.length < 4) return;

    // The cooldown starts after the fourth missile leaves the submarine.
    const lastLaunchTick = queue[queue.length - 1];
    if (ticks - lastLaunchTick < 3 * this.mg.config().SiloCooldown()) return;

    while (this.submarine.missileTimerQueue().length > 0) {
      this.submarine.reloadMissile();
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
      submarine: w.unit(this.submarine),
    });
  }

  restoreSnapshot(s: SubmarineState, r: SnapshotReader): void {
    this.active = s.active;
    if (s.initialized) this.mg = r.game;
    this.submarine = r.unit(s.submarine);
  }
}

const SubmarineStateSchema = z.object({
  active: z.boolean(),
  initialized: z.boolean(),
  submarine: zRef(),
});
type SubmarineState = z.infer<typeof SubmarineStateSchema>;

export const SubmarineExecutionSnapshot = execSnapshotType({
  name: "Submarine",
  version: 1,
  schema: SubmarineStateSchema,
  cls: () => SubmarineExecution,
});
