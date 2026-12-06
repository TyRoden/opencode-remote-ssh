import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, renameSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { WorkspaceBinding } from "./types.js";

const STATE_FILE = (() => {
  const home = homedir();
  if (home) {
    return join(home, ".config", "opencode", "opencode-remote-state.json");
  }
  return join(tmpdir(), "opencode-remote-state.json");
})();

/** The subset of `node:fs` used by the atomic writer, so tests can inject faults. */
export interface AtomicFs {
  mkdirSync: typeof mkdirSync;
  writeFileSync: typeof writeFileSync;
  chmodSync: typeof chmodSync;
  renameSync: typeof renameSync;
  rmSync: typeof rmSync;
}

const realFs: AtomicFs = { mkdirSync, writeFileSync, chmodSync, renameSync, rmSync };

/**
 * Write `data` to `filePath` atomically: serialize to a sibling temp file, then rename it into place.
 * `rename` is atomic within a filesystem, so a crash mid-write leaves either the previous contents or
 * the new contents intact — never a truncated file. The old in-place `writeFileSync` could be interrupted
 * halfway, and because `load()` swallows parse errors, one crash wiped every binding and lease. Exported
 * (with an injectable fs) so the crash-resistance is covered by a regression test.
 */
export function writeJsonAtomic(filePath: string, data: string, fsImpl: AtomicFs = realFs): void {
  const dir = dirname(filePath);
  fsImpl.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  try {
    fsImpl.writeFileSync(tmp, data, { mode: 0o600 });
    fsImpl.chmodSync(tmp, 0o600);
    fsImpl.renameSync(tmp, filePath);
  } catch (error) {
    // Best-effort cleanup of the temp file; rethrow the original failure so callers know the write
    // did not land.
    try {
      fsImpl.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

export class RuntimeState {
  private readonly bindings = new Map<string, WorkspaceBinding>();
  private readonly stateFile: string;

  constructor(stateFile: string = STATE_FILE) {
    this.stateFile = stateFile;
    this.load();
  }

  set(binding: WorkspaceBinding): void {
    this.bindings.set(binding.workspaceID, binding);
    this.save();
  }

  get(workspaceID: string): WorkspaceBinding | undefined {
    return this.bindings.get(workspaceID);
  }

  delete(workspaceID: string): void {
    this.bindings.delete(workspaceID);
    this.save();
  }

  list(): WorkspaceBinding[] {
    return Array.from(this.bindings.values());
  }

  replace(binding: WorkspaceBinding): void {
    this.bindings.set(binding.workspaceID, binding);
    this.save();
  }

  private load(): void {
    if (!existsSync(this.stateFile)) {
      return;
    }

    try {
      const raw = readFileSync(this.stateFile, "utf8");
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return;
      }
      for (const item of parsed) {
        if (!item || typeof item !== "object") {
          continue;
        }
        const binding = item as WorkspaceBinding;
        if (!binding.workspaceID || !binding.provider || !binding.host || !binding.token) {
          continue;
        }
        this.bindings.set(binding.workspaceID, binding);
      }
    } catch {
      // Ignore malformed persisted state rather than failing plugin startup.
    }
  }

  private save(): void {
    writeJsonAtomic(this.stateFile, JSON.stringify(Array.from(this.bindings.values()), null, 2));
  }
}
