import { zRef } from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { Execution, Game, Unit } from "../game/Game";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";

/** Runtime lifecycle for a passive structure whose effects are consumed by other systems. */
export class PassiveStructureExecution implements Execution {
  private active = true;
  private mg: Game;

  constructor(private structure: Unit) {}

  init(mg: Game, ticks: number): void {
    this.mg = mg;
  }

  tick(ticks: number): void {
    if (!this.structure.isActive()) {
      this.active = false;
    }
  }

  isActive(): boolean {
    return this.active;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return PassiveStructureExecutionSnapshot.write({
      active: this.active,
      initialized: this.mg !== undefined,
      structure: w.unit(this.structure),
    });
  }

  restoreSnapshot(s: PassiveStructureState, r: SnapshotReader): void {
    this.active = s.active;
    if (s.initialized) this.mg = r.game;
    this.structure = r.unit(s.structure);
  }
}

const PassiveStructureStateSchema = z.object({
  active: z.boolean(),
  initialized: z.boolean(),
  structure: zRef(),
});
type PassiveStructureState = z.infer<typeof PassiveStructureStateSchema>;

export const PassiveStructureExecutionSnapshot = execSnapshotType({
  name: "PassiveStructure",
  version: 1,
  schema: PassiveStructureStateSchema,
  cls: () => PassiveStructureExecution,
});
