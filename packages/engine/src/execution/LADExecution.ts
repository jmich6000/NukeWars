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

/** Laser Air Defence: a deliberately slow, drone-only interceptor. */
export class LADExecution implements Execution {
  private active = true;
  private mg: Game;
  private lastFireTick = -1_000_000;

  constructor(private lad: Unit) {}

  init(mg: Game, ticks: number): void {
    this.mg = mg;
  }

  tick(ticks: number): void {
    if (this.lad.isUnderConstruction()) return;
    if (!this.lad.isActive()) {
      this.active = false;
      return;
    }
    if (ticks - this.lastFireTick < this.mg.config().ladCooldown()) return;

    const targets = this.mg.nearbyUnits(
      this.lad.tile(),
      this.mg.config().ladRange(),
      [UnitType.Drone],
      ({ unit }) => unit.isActive() && unit.owner() !== this.lad.owner(),
    );
    const target = targets[0]?.unit;
    if (target === undefined) return;

    // The laser only removes one slow drone per firing cycle. It never targets
    // bombs, cruise missiles, ships, or any other unit type.
    target.delete(true, this.lad.owner());
    this.lastFireTick = ticks;
  }

  isActive(): boolean {
    return this.active;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return LADExecutionSnapshot.write({
      active: this.active,
      initialized: this.mg !== undefined,
      lad: w.unit(this.lad),
      lastFireTick: this.lastFireTick,
    });
  }

  restoreSnapshot(s: LADExecutionState, r: SnapshotReader): void {
    this.active = s.active;
    if (s.initialized) this.mg = r.game;
    this.lad = r.unit(s.lad);
    this.lastFireTick = s.lastFireTick;
  }
}

const LADExecutionStateSchema = z.object({
  active: z.boolean(),
  initialized: z.boolean(),
  lad: zRef(),
  lastFireTick: zInt(),
});
type LADExecutionState = z.infer<typeof LADExecutionStateSchema>;

export const LADExecutionSnapshot = execSnapshotType({
  name: "LAD",
  version: 1,
  schema: LADExecutionStateSchema,
  cls: () => LADExecution,
});
