/**
 * Append-only JSONL audit log: every trading decision and its result.
 *
 * One line per event in `.forex-desk/audit.jsonl`. The file is the record of record — the
 * web page and the controllers write here, nothing ever rewrites or truncates it. Failures
 * to append are logged but never block trading decisions (the log is evidence, not a gate).
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

export type AuditEvent = {
  at: string;
  kind:
    | "auto-entry-on"
    | "auto-entry-off"
    | "position-mgmt-on"
    | "position-mgmt-off"
    | "emergency-stop"
    | "auto-order"
    | "confirm-order"
    | "reject-order"
    | "position-proposal"
    | "position-action"
    | "risk-reject"
    | "error";
  detail: Record<string, unknown>;
};

export class AuditLog {
  constructor(
    private readonly filePath: string,
    private readonly onError?: (message: string) => void,
  ) {}

  append(event: Omit<AuditEvent, "at"> & { at?: string }): void {
    const entry: AuditEvent = {
      at: event.at ?? new Date().toISOString(),
      kind: event.kind,
      detail: event.detail,
    };
    try {
      appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`);
    } catch (error) {
      this.onError?.(`audit log write failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export function auditPath(deskDir: string): string {
  return join(deskDir, "audit.jsonl");
}
