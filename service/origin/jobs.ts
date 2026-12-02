import type { DatabaseSync } from 'node:sqlite';
import { CRON_HOUSEKEEPING, CRON_TICK, handleScheduled } from '../src/cron';
import type { Deps } from '../src/deps';
import type { Env } from '../src/env';
import { runJob } from '../src/jobs/consumer';
import { type JobMessage, parseJobMessage } from '../src/jobs/messages';
import type { JobQueue } from '../src/seams/jobs';
import { transaction } from './database';

const MAX_JOBS = 2_000;

interface Claimed {
  id: number;
  message: string;
  attempts: number;
}

export class LocalJobs implements JobQueue {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number) {}

  async send(messages: JobMessage[], opts?: { delaySeconds?: number }): Promise<void> {
    if (messages.length > MAX_JOBS) throw new Error('Local queue batch exceeds capacity.');
    const due = this.now() + (opts?.delaySeconds ?? 0);
    transaction(this.db, () => {
      const count = this.db.prepare("SELECT count(*) AS n FROM origin_jobs WHERE state != 'dead'").get();
      let active = Number(count?.n);
      const pending = this.db.prepare("SELECT 1 FROM origin_jobs WHERE state = 'pending' AND kind = ? AND due <= ?");
      const add = this.db.prepare('INSERT INTO origin_jobs (message, kind, due) VALUES (?, ?, ?)');
      for (const message of messages) {
        if ((message.kind === 'mail' || message.kind === 'generate') && pending.get(message.kind, due)) continue;
        if (++active > MAX_JOBS) throw new Error('Local queue capacity reached.');
        const body = JSON.stringify(message);
        if (!parseJobMessage(message) || Buffer.byteLength(body) > 4096) throw new Error('Invalid local queue job.');
        add.run(body, message.kind, due);
      }
    });
  }

  resume(): void {
    // Startup holds the exclusive process lock. Anything still running belongs to the previous process.
    this.db.exec("UPDATE origin_jobs SET state = 'pending' WHERE state = 'running'");
  }

  private dead(id: number, why: string): void {
    transaction(this.db, () => {
      this.db.prepare("UPDATE origin_jobs SET state = 'dead', due = ?, error = ? WHERE id = ?").run(this.now(), why, id);
      this.db.prepare("DELETE FROM origin_jobs WHERE state = 'dead' AND id NOT IN (SELECT id FROM origin_jobs WHERE state = 'dead' ORDER BY due DESC, id DESC LIMIT ?)").run(MAX_JOBS);
    });
  }

  async runOne(env: Env, deps: Deps): Promise<void> {
    const claim = this.db.prepare(`UPDATE origin_jobs SET state = 'running'
      WHERE id = (SELECT id FROM origin_jobs WHERE state = 'pending' AND due <= ? ORDER BY due, id LIMIT 1)
      RETURNING id, message, attempts`).get(this.now()) as Claimed | undefined;
    if (!claim) return;
    const job = parseJobMessage(JSON.parse(claim.message));
    if (!job) {
      this.dead(claim.id, 'invalid_message');
      return;
    }
    try {
      await runJob(job, env, deps);
    } catch (error) {
      try {
        const config = await deps.loadSettings();
        deps.log.log('error', 'origin.job_failed', { kind: job.kind, attempts: claim.attempts + 1, error });
        if (claim.attempts >= config.get('queue_max_retries')) {
          this.dead(claim.id, 'job_failed');
        } else {
          const backoff = Math.min(43_200, config.get('queue_retry_base_s') * 2 ** claim.attempts);
          this.db.prepare("UPDATE origin_jobs SET state = 'pending', attempts = attempts + 1, due = ? WHERE id = ?")
            .run(this.now() + backoff, claim.id);
        }
      } catch (retryError) {
        this.db.prepare("UPDATE origin_jobs SET state = 'pending', due = ? WHERE id = ?").run(this.now() + 60, claim.id);
        throw retryError;
      }
      return;
    }
    this.db.prepare('DELETE FROM origin_jobs WHERE id = ?').run(claim.id);
  }
}

/** Run the shared cron logic and just one job at a time. Missed wall-clock ticks coalesce after restart. */
export function startJobs(jobs: LocalJobs, env: Env, deps: Deps) {
  jobs.resume();
  let nextPoll = 0;
  let nextHousekeeping = 0;
  let active: Promise<void> | undefined;

  async function cycle() {
    const now = deps.clock.nowSeconds();
    for (const [cron, due, advance] of [
      [CRON_TICK, nextPoll, () => { nextPoll = now + 60; }],
      [CRON_HOUSEKEEPING, nextHousekeeping, () => { nextHousekeeping = now + 300; }],
    ] as const) {
      if (now < due) continue;
      advance();
      try {
        await handleScheduled({ cron, scheduledTime: now * 1000, noRetry() {} }, env, deps);
      } catch (error) {
        deps.log.log('error', 'origin.periodic_failed', { cron, error });
      }
    }
    await jobs.runOne(env, deps);
  }

  function tick() {
    if (active) return;
    active = cycle()
      .catch(error => deps.log.log('error', 'origin.runner_failed', { error }))
      .finally(() => { active = undefined; });
  }

  const timer = setInterval(tick, 500);
  tick();
  return async () => { clearInterval(timer); await active; };
}
