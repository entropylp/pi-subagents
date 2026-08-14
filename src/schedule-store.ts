/**
 * schedule-store.ts — File-backed store for scheduled subagents.
 *
 * Session-scoped: each pi session owns its own schedules at
 * `<cwd>/.pi/subagent-schedules/<sessionId>.json`. `/new` starts a fresh
 * empty store; `/resume` reloads.
 *
 * Concurrency model lifted from pi-chonky-tasks/src/task-store.ts: every
 * mutation acquires a PID-based exclusion lock, re-reads the latest state
 * from disk, applies the change, atomic-writes via temp+rename, releases.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertNoObsoleteIsolated } from "./obsolete-options.js";
import type { ScheduledSubagent, ScheduleStoreData } from "./types.js";

const LOCK_RETRY_MS = 50;
const LOCK_MAX_RETRIES = 100;

function isProcessRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function acquireLock(lockPath: string): void {
  for (let i = 0; i < LOCK_MAX_RETRIES; i++) {
    try {
      writeFileSync(lockPath, `${process.pid}`, { flag: "wx" });
      return;
    } catch (e: any) {
      if (e.code === "EEXIST") {
        try {
          const pid = parseInt(readFileSync(lockPath, "utf-8"), 10);
          if (pid && !isProcessRunning(pid)) {
            unlinkSync(lockPath);
            continue;
          }
        } catch { /* ignore — try again */ }
        const start = Date.now();
        while (Date.now() - start < LOCK_RETRY_MS) { /* busy wait */ }
        continue;
      }
      throw e;
    }
  }
  throw new Error(`Failed to acquire schedule lock: ${lockPath}`);
}

function releaseLock(lockPath: string): void {
  try { unlinkSync(lockPath); } catch { /* ignore */ }
}

/** Resolve the storage path for a session-scoped store. */
export function resolveStorePath(cwd: string, sessionId: string): string {
  return join(cwd, ".pi", "subagent-schedules", `${sessionId}.json`);
}

export interface RejectedScheduledJob {
  id: string;
  error: string;
}

type RejectedJobRecord = RejectedScheduledJob & { job: unknown };

export class ScheduleStore {
  private filePath: string;
  private lockPath: string;
  private jobs = new Map<string, ScheduledSubagent>();
  private rejectedJobs = new Map<string, RejectedJobRecord>();

  constructor(filePath: string) {
    this.filePath = filePath;
    this.lockPath = filePath + ".lock";
    this.load();
  }

  /** Create the backing directory lazily — only when we're about to persist. */
  private ensureDir(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
  }

  /** Load from disk into the in-memory cache. Silent on parse errors. */
  private load(): void {
    if (!existsSync(this.filePath)) return;
    let jobs: unknown[];
    try {
      const data: ScheduleStoreData = JSON.parse(readFileSync(this.filePath, "utf-8"));
      jobs = Array.isArray(data.jobs) ? data.jobs : [];
    } catch {
      return; // corrupt — start fresh, next save rewrites
    }

    this.jobs.clear();
    this.rejectedJobs.clear();
    for (const [index, value] of jobs.entries()) {
      const id =
        value !== null && typeof value === "object" && typeof (value as { id?: unknown }).id === "string"
          ? (value as { id: string }).id
          : `(unknown-${index + 1})`;
      try {
        assertNoObsoleteIsolated(value, `Scheduled job ${id}`);
        this.jobs.set(id, value as ScheduledSubagent);
      } catch (error) {
        this.rejectedJobs.set(id, {
          id,
          job: value,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /** Atomic write via temp file + rename (POSIX-atomic). */
  private save(): void {
    const data = {
      version: 1,
      jobs: [
        ...this.jobs.values(),
        ...[...this.rejectedJobs.values()].map(({ job }) => job),
      ],
    };
    const tmp = this.filePath + ".tmp";
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, this.filePath);
  }

  /** Acquire lock → reload → mutate → save → release. */
  private withLock<T>(fn: () => T): T {
    this.ensureDir();
    acquireLock(this.lockPath);
    try {
      this.load();
      const result = fn();
      this.save();
      return result;
    } finally {
      releaseLock(this.lockPath);
    }
  }

  /** Read-only — returns a snapshot of valid jobs in the in-memory cache. */
  list(): ScheduledSubagent[] {
    return [...this.jobs.values()];
  }

  /** Persisted jobs rejected at load time. They remain on disk until explicitly removed. */
  listRejected(): RejectedScheduledJob[] {
    return [...this.rejectedJobs.values()].map(({ id, error }) => ({ id, error }));
  }

  /** Read-only check — uses the cache. */
  hasName(name: string, exceptId?: string): boolean {
    for (const j of this.jobs.values()) {
      if (j.id !== exceptId && j.name === name) return true;
    }
    for (const { id, job } of this.rejectedJobs.values()) {
      if (
        id !== exceptId &&
        job !== null &&
        typeof job === "object" &&
        (job as { name?: unknown }).name === name
      ) return true;
    }
    return false;
  }

  get(id: string): ScheduledSubagent | undefined {
    return this.jobs.get(id);
  }

  add(job: ScheduledSubagent): void {
    assertNoObsoleteIsolated(job, "Scheduled job");
    this.withLock(() => {
      this.rejectedJobs.delete(job.id);
      this.jobs.set(job.id, job);
    });
  }

  update(id: string, patch: Partial<ScheduledSubagent>): ScheduledSubagent | undefined {
    assertNoObsoleteIsolated(patch, `Scheduled job ${id} update`);
    // No-op fast path — an unknown id changes nothing, so don't lock or touch
    // disk (which would otherwise lazily create the backing directory).
    if (!this.jobs.has(id)) return undefined;
    return this.withLock(() => {
      const existing = this.jobs.get(id);
      if (!existing) return undefined;
      const updated = { ...existing, ...patch };
      this.jobs.set(id, updated);
      return updated;
    });
  }

  remove(id: string): boolean {
    // No-op fast path — see update(). Rejected persisted jobs can also be
    // removed by id without enabling or interpreting them.
    if (!this.jobs.has(id) && !this.rejectedJobs.has(id)) return false;
    return this.withLock(() => {
      const removedValid = this.jobs.delete(id);
      const removedRejected = this.rejectedJobs.delete(id);
      return removedValid || removedRejected;
    });
  }

  /** Delete the backing file (used when no jobs remain, optional cleanup). */
  deleteFileIfEmpty(): void {
    if (this.jobs.size === 0 && this.rejectedJobs.size === 0 && existsSync(this.filePath)) {
      try { unlinkSync(this.filePath); } catch { /* ignore */ }
    }
  }
}
