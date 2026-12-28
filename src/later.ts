import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync } from 'node:fs';
import type { AskResult } from './llm/gateway';
import type { LlmRequest } from './llm/types';

/**
 * Jobs a caller leaves for later (PET-1383 follow-up): `POST /v1/ask` with `later: true`. They run one at a time,
 * after any render mode ends, and whoever queued one reads the answer back. Kept in SQLite, so a restart keeps the
 * queue. A prompt is deleted as soon as its job has run, and the answer a day later.
 */
export type LaterStatus = 'waiting' | 'running' | 'done' | 'failed';
export interface LaterJob {
  id: string;
  caller: string;
  /** The token that queued it. Only that token reads the answer. */
  owner: string;
  status: LaterStatus;
  queuedAt: string;
  doneAt?: string;
  text?: string;
  error?: string;
}

const MAX_WAITING = 200;
const KEEP_MS = 24 * 60 * 60_000;
/** How long a failed job waits before it runs again. A job fails for good after the last wait. */
const RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000];

interface Row { id: string; caller: string; owner: string; status: LaterStatus; queued_at: string; done_at: string | null; req: string | null; text: string | null; error: string | null }

export class LaterQueue {
  private db: Database;
  private busy = false;

  constructor(private o: { ask: (req: LlmRequest) => Promise<AskResult>; held: () => boolean; now?: () => number; path?: string }) {
    this.db = new Database(o.path ?? ':memory:', { create: true, strict: true });
    // The file holds prompts until they run, so only the gateway's user reads it.
    if (o.path) chmodSync(o.path, 0o600);
    // A deleted prompt is overwritten in the file, not only unlinked from the table.
    this.db.run('PRAGMA secure_delete = ON');
    this.db.run('CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, caller TEXT NOT NULL, owner TEXT NOT NULL, status TEXT NOT NULL, queued_at TEXT NOT NULL, done_at TEXT, req TEXT, text TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, not_before INTEGER NOT NULL DEFAULT 0)');
    // A job that was running when the process stopped runs again.
    this.db.run("UPDATE jobs SET status = 'waiting' WHERE status = 'running'");
  }

  private now = () => (this.o.now ?? Date.now)();

  /** Null when the queue is full. */
  add(req: LlmRequest, owner: string): string | null {
    const { n } = this.db.query('SELECT count(*) AS n FROM jobs WHERE req IS NOT NULL').get() as { n: number };
    if (n >= MAX_WAITING) return null;
    const id = randomUUID();
    this.db.query("INSERT INTO jobs (id, caller, owner, status, queued_at, req) VALUES (?, ?, ?, 'waiting', ?, ?)").run(id, req.caller, owner, new Date(this.now()).toISOString(), JSON.stringify(req));
    void this.drain();
    return id;
  }

  /** Every job without its prompt or answer, oldest first. */
  list(): Array<Pick<LaterJob, 'id' | 'caller' | 'status' | 'queuedAt' | 'doneAt'>> {
    this.expire();
    return (this.db.query('SELECT id, caller, status, queued_at, done_at FROM jobs ORDER BY rowid').all() as Row[]).map((r) => ({ id: r.id, caller: r.caller, status: r.status, queuedAt: r.queued_at, ...(r.done_at ? { doneAt: r.done_at } : {}) }));
  }

  get(id: string): LaterJob | undefined {
    this.expire();
    const r = this.db.query('SELECT * FROM jobs WHERE id = ?').get(id) as Row | null;
    if (!r) return undefined;
    return { id: r.id, caller: r.caller, owner: r.owner, status: r.status, queuedAt: r.queued_at, ...(r.done_at ? { doneAt: r.done_at } : {}), ...(r.text !== null ? { text: r.text } : {}), ...(r.error !== null ? { error: r.error } : {}) };
  }

  /** Run what waits, until the queue is empty or render mode holds it. */
  async drain(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.expire();
      for (;;) {
        const job = this.db.query("SELECT id, req, attempts FROM jobs WHERE status = 'waiting' AND not_before <= ? ORDER BY rowid LIMIT 1").get(this.now()) as (Pick<Row, 'id' | 'req'> & { attempts: number }) | null;
        if (!job?.req || this.o.held()) return;
        this.db.query("UPDATE jobs SET status = 'running' WHERE id = ?").run(job.id);
        // Priority 9: a job left for later never gets ahead of a caller who is waiting.
        const r = await this.o.ask({ ...(JSON.parse(job.req) as LlmRequest), priority: 9, requestId: job.id }).catch(() => null);
        // Render mode can start between the check and the call. The job goes back to waiting.
        if (r && !r.ok && r.record.error?.startsWith('deferred:')) {
          this.db.query("UPDATE jobs SET status = 'waiting' WHERE id = ?").run(job.id);
          return;
        }
        // A full queue, a cold model or a card that is away passes. The job keeps its prompt and runs later.
        const retry = !r?.ok && r?.record.result !== 'budget_blocked' ? RETRY_MS[job.attempts] : undefined;
        if (retry !== undefined) {
          this.db.query("UPDATE jobs SET status = 'waiting', attempts = attempts + 1, not_before = ? WHERE id = ?").run(this.now() + retry, job.id);
          continue;
        }
        this.db.query('UPDATE jobs SET status = ?, done_at = ?, text = ?, error = ?, req = NULL WHERE id = ?').run(
          r?.ok ? 'done' : 'failed', new Date(this.now()).toISOString(), r?.ok ? r.text : null, r?.ok ? null : (r?.record.error ?? 'the call threw'), job.id);
      }
    } finally {
      this.busy = false;
    }
  }

  private expire(): void {
    this.db.query('DELETE FROM jobs WHERE done_at IS NOT NULL AND done_at < ?').run(new Date(this.now() - KEEP_MS).toISOString());
  }
}
