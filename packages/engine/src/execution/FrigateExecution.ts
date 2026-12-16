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

/** Frigates are dedicated submarine hunters; they ignore every other unit. */
export class FrigateExecution implements Execution {
  private mg: Game;
  private active = true;
  private frigate: Unit | null = null;
  private lastShotTick = 0;

  constructor(
    private owner: Player,
    private tile: number,
  ) {}

  init(mg: Game, ticks: number): void {
    this.mg = mg;
  }

  tick(ticks: number): void {
    if (this.frigate === null) {
      const spawn = this.owner.canBuild(UnitType.Frigate, this.tile);
      if (spawn === false) {
        this.active = false;
        return;
      }
      this.frigate = this.owner.buildUnit(UnitType.Frigate, spawn, {});
    }

    if (!this.frigate.isActive()) {
      this.active = false;
      return;
    }
    if (this.frigate.isUnderConstruction()) return;
    if (ticks - this.lastShotTick < this.mg.config().frigateAttackCooldown()) {
      return;
    }

    const targets = this.mg.nearbyUnits(
      this.frigate.tile(),
      this.mg.config().frigateTargettingRange(),
      UnitType.Submarine,
      ({ unit }) =>
        unit.isActive() &&
        this.mg.player(unit.owner().id()).id() !== this.frigate!.owner().id() &&
        !this.frigate!.owner().isFriendly(
          this.mg.player(unit.owner().id()),
        ) &&
        this.frigate!.owner().canAttackPlayer(
          this.mg.player(unit.owner().id()),
          true,
        ),
    );
    const target = targets.sort((a, b) => a.distSquared - b.distSquared)[0]?.unit;
    if (target === undefined) return;

    target.modifyHealth(
      -this.mg.config().frigateSubmarineDamage(),
      this.frigate.owner(),
    );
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
      owner: w.player(this.owner),
      tile: this.tile,
      frigate: this.frigate === null ? null : w.unit(this.frigate),
      lastShotTick: this.lastShotTick,
    });
  }

  restoreSnapshot(s: FrigateState, r: SnapshotReader): void {
    this.active = s.active;
    if (s.initialized) this.mg = r.game;
    this.owner = r.player(s.owner);
    this.tile = s.tile;
    this.frigate = s.frigate === null ? null : r.unit(s.frigate);
    this.lastShotTick = s.lastShotTick;
  }
}

const FrigateStateSchema = z.object({
  active: z.boolean(),
  initialized: z.boolean(),
  owner: zPlayerRef(),
  tile: zInt(),
  frigate: zRef().nullable(),
  lastShotTick: zInt(),
});
type FrigateState = z.infer<typeof FrigateStateSchema>;

export const FrigateExecutionSnapshot = execSnapshotType({
  name: "Frigate",
  version: 1,
  schema: FrigateStateSchema,
  cls: () => FrigateExecution,
});
