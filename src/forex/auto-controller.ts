/**
 * Auto Trading Controller: the backend owner of the trading permissions.
 *
 * Only the emergency stop is restored from disk. A restart can never
 * silently re-enable trading:
 *  - autoEntry: confirmed BUY/SELL signals place themselves (inside OrderQueue, which still
 *    runs every Risk Engine / open-order check).
 *  - autoPositionManagement: only a strictly tighter SL can be applied to a desk position.
 *    TP changes and exits remain advisory.
 *  - emergencyStop: highest priority. When set, every execution path refuses immediately and
 *    cannot be bypassed by any other flag; it is sticky across restarts until cleared on purpose.
 *
 * Nothing here talks to MT5 directly; callers check `canExecute()` before any write path.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export type AutoState = {
  autoEntry: boolean;
  autoPositionManagement: boolean;
  emergencyStop: boolean;
};

const DEFAULT_STATE: AutoState = {
  autoEntry: false,
  autoPositionManagement: false,
  emergencyStop: false,
};

export class AutoTradingController {
  private state: AutoState;
  private revision = 0;

  get version(): number {
    return this.revision;
  }

  constructor(
    private readonly filePath: string,
    private readonly onAudit?: (event: { kind: string; detail: Record<string, unknown> }) => void,
  ) {
    this.state = { ...DEFAULT_STATE };
    this.load();
    if (existsSync(this.filePath) && !this.state.emergencyStop) this.save();
  }

  /** Loads the persisted state. Emergency stop is sticky: a persisted true stays true. */
  private load(): void {
    try {
      if (!existsSync(this.filePath)) return; // default OFF on a fresh install
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<AutoState>;
      this.state = {
        ...DEFAULT_STATE,
        emergencyStop: raw.emergencyStop !== false,
      };
    } catch {
      // An unreadable stop latch requires an explicit operator reset.
      this.state = { ...DEFAULT_STATE, emergencyStop: true };
    }
  }

  private save(): void {
    try {
      writeFileSync(
        this.filePath,
        `${JSON.stringify({ ...DEFAULT_STATE, emergencyStop: this.state.emergencyStop }, null, 2)}\n`,
        "utf8",
      );
    } catch (error) {
      // A failed save must not leave a permission enabled or release a stop in memory.
      this.state = { ...DEFAULT_STATE, emergencyStop: true };
      this.revision++;
      throw error;
    }
  }

  snapshot(): AutoState {
    return { ...this.state };
  }

  setAutoEntry(on: boolean): boolean {
    // Emergency stop overrides everything; it must be cleared first.
    const next = !this.state.emergencyStop && on;
    if (next !== this.state.autoEntry) {
      this.state.autoEntry = next;
      this.revision++;
      this.save();
      this.onAudit?.({ kind: next ? "auto-entry-on" : "auto-entry-off", detail: {} });
    }
    return this.state.autoEntry;
  }

  setAutoPositionManagement(on: boolean): boolean {
    const next = !this.state.emergencyStop && on;
    if (next !== this.state.autoPositionManagement) {
      this.state.autoPositionManagement = next;
      this.revision++;
      this.save();
      this.onAudit?.({ kind: next ? "position-mgmt-on" : "position-mgmt-off", detail: {} });
    }
    return this.state.autoPositionManagement;
  }

  /** Sets the emergency stop. Returns true when the stop is (or became) active. */
  setEmergencyStop(on: boolean): boolean {
    if (on !== this.state.emergencyStop) {
      this.state.emergencyStop = on;
      if (on) {
        // The stop also switches both automation flags off, and they stay off on disk.
        this.state.autoEntry = false;
        this.state.autoPositionManagement = false;
      }
      this.revision++;
      this.save();
      this.onAudit?.({ kind: "emergency-stop", detail: { active: this.state.emergencyStop } });
    }
    return this.state.emergencyStop;
  }

  /**
   * The single permission question for any execution path. Trading-enabled (the bridge's
   * MT5_TRADING_ENABLED flag) is checked separately by the caller.
   */
  canExecute(): boolean {
    return !this.state.emergencyStop;
  }

  canAutoEntry(): boolean {
    return this.canExecute() && this.state.autoEntry;
  }

  canAutoManage(): boolean {
    return this.canExecute() && this.state.autoPositionManagement;
  }
}
