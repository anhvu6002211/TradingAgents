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
  // The operator's explicit in-session choice. A transient safety suspension (MT5 check
  // failure, Algo Trading switched off in the terminal) turns the effective flags off but
  // keeps this intent, so automation resumes by itself once checks pass again instead of
  // silently staying off overnight. Intent never survives a restart or an emergency stop,
  // and is never created without the operator switching automation on first.
  private intent = { autoEntry: false, autoPositionManagement: false };
  private suspended = false;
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

  // A transient suspension is not consent to restart with exposure.
  explicitlyDisarmed(): boolean {
    return !this.suspended && !this.intent.autoEntry && !this.intent.autoPositionManagement &&
      !this.state.autoEntry && !this.state.autoPositionManagement && !this.state.emergencyStop;
  }

  snapshot(): AutoState {
    return { ...this.state };
  }

  setAutoEntry(on: boolean): boolean {
    // Emergency stop overrides everything; it must be cleared first.
    this.intent.autoEntry = !this.state.emergencyStop && on;
    const next = this.intent.autoEntry && !this.suspended;
    if (next !== this.state.autoEntry) {
      this.state.autoEntry = next;
      this.revision++;
      this.save();
      this.onAudit?.({ kind: next ? "auto-entry-on" : "auto-entry-off", detail: {} });
    }
    return this.state.autoEntry;
  }

  setAutoPositionManagement(on: boolean): boolean {
    this.intent.autoPositionManagement = !this.state.emergencyStop && on;
    const next = this.intent.autoPositionManagement && !this.suspended;
    if (next !== this.state.autoPositionManagement) {
      this.state.autoPositionManagement = next;
      this.revision++;
      this.save();
      this.onAudit?.({ kind: next ? "position-mgmt-on" : "position-mgmt-off", detail: {} });
    }
    return this.state.autoPositionManagement;
  }

  /**
   * Transient safety suspension: effective automation off, operator intent kept.
   * Returns true when something was actually switched off.
   */
  suspendAutomation(reason: string): boolean {
    const wasOn = this.state.autoEntry || this.state.autoPositionManagement;
    this.suspended = true;
    if (wasOn) {
      this.state.autoEntry = false;
      this.state.autoPositionManagement = false;
      this.revision++;
      this.save();
      this.onAudit?.({ kind: "automation-suspended", detail: { reason } });
    }
    return wasOn;
  }

  /**
   * Restore the operator's in-session choice after a suspension clears. Never arms
   * automation the operator did not switch on, and never overrides the emergency stop.
   * Returns true when automation was restored.
   */
  resumeAutomation(): boolean {
    if (!this.suspended || this.state.emergencyStop) return false;
    this.suspended = false;
    const entry = this.intent.autoEntry, management = this.intent.autoPositionManagement;
    if (!entry && !management) return false;
    this.state.autoEntry = entry;
    this.state.autoPositionManagement = management;
    this.revision++;
    this.save();
    this.onAudit?.({ kind: "automation-resumed", detail: { autoEntry: entry, autoPositionManagement: management } });
    return true;
  }

  /** Sets the emergency stop. Returns true when the stop is (or became) active. */
  setEmergencyStop(on: boolean): boolean {
    if (on !== this.state.emergencyStop) {
      this.state.emergencyStop = on;
      if (on) {
        // The stop also switches both automation flags off, and they stay off on disk.
        // Operator intent is cleared too: clearing the stop never re-arms automation.
        this.state.autoEntry = false;
        this.state.autoPositionManagement = false;
        this.intent = { autoEntry: false, autoPositionManagement: false };
        this.suspended = false;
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
