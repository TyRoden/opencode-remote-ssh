import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { writeJsonAtomic } from "./state.js";
import type { HostStubRecord } from "./types.js";

const HOSTS_FILE = (() => {
  const home = homedir();
  if (home) {
    return join(home, ".config", "opencode", "opencode-remote-hosts.json");
  }
  return join(tmpdir(), "opencode-remote-hosts.json");
})();

/**
 * The subset of the host-stub store that SSHManager needs. Kept as a structural interface so the
 * transport seam cannot drift from the concrete store, and so tests can inject a fake.
 */
export interface HostStubStoreLike {
  get(hostKey: string): HostStubRecord | undefined;
  set(record: HostStubRecord): void;
}

/**
 * Persists per-host "known-good" stub records (version requirements) to a sidecar state file,
 * separate from the binding state and from the user's opencode.json. Records are written atomically
 * (same crash-resistance as bindings) and malformed files are ignored rather than fatal, so a
 * corrupted sidecar can never block plugin startup or a connection.
 */
export class HostStubStore implements HostStubStoreLike {
  private readonly records = new Map<string, HostStubRecord>();
  private readonly filePath: string;

  constructor(filePath: string = HOSTS_FILE) {
    this.filePath = filePath;
    this.load();
  }

  get(hostKey: string): HostStubRecord | undefined {
    return this.records.get(hostKey);
  }

  set(record: HostStubRecord): void {
    this.records.set(record.hostKey, record);
    this.save();
  }

  delete(hostKey: string): void {
    this.records.delete(hostKey);
    this.save();
  }

  list(): HostStubRecord[] {
    return Array.from(this.records.values());
  }

  private load(): void {
    if (!existsSync(this.filePath)) {
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      for (const value of Object.values(parsed as Record<string, unknown>)) {
        if (!value || typeof value !== "object") {
          continue;
        }
        const record = value as HostStubRecord;
        if (!record.hostKey || typeof record.hostKey !== "string" || typeof record.stubHash !== "string") {
          continue;
        }
        this.records.set(record.hostKey, record);
      }
    } catch {
      // Ignore malformed persisted state rather than failing plugin startup.
    }
  }

  private save(): void {
    const obj: Record<string, HostStubRecord> = {};
    for (const record of this.records.values()) {
      obj[record.hostKey] = record;
    }
    writeJsonAtomic(this.filePath, JSON.stringify(obj, null, 2));
  }
}