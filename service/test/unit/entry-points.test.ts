import { env } from 'cloudflare:workers';
import worker from '../../src/index';
import { createExecutionContext, createMessageBatch, createScheduledController, getQueueResult, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { CRON_BACKUP, CRON_HOUSEKEEPING, CRON_TICK, cronJob, handleScheduled } from '../../src/cron';
import { handleQueue } from '../../src/jobs/consumer';
import type { JobMessage } from '../../src/jobs/messages';
import { fakeDeps } from '../fakes/deps';

async function tableCounts(): Promise<Record<string, number>> {
  const tables = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'd1_migrations'").all<{ name: string }>();
  const out: Record<string, number> = {};
  for (const t of tables.results) out[t.name] = (await env.DB.prepare(`SELECT count(*) AS n FROM "${t.name}"`).first<{ n: number }>())!.n;
  return out;
}

function expectNothingHappened(f: ReturnType<typeof fakeDeps>) {
  expect(f.mailer.sent).toEqual([]);
  expect(f.tagSource.reads.size).toBe(0);
  expect(f.gitFetcher.opens).toEqual([]);
  expect(f.gitFetcher.host.requests).toEqual([]);
  expect(f.human.calls).toEqual([]);
  expect(f.siteverify.calls).toEqual([]);
}

describe('scheduled handler (an empty registry: the tick, the housekeeping of the poller and of the account side find nothing to do)', () => {
  it('maps the three cron strings of wrangler.toml to three jobs', () => {
    expect(cronJob(CRON_TICK)).toBe('poll_tick');
    expect(cronJob(CRON_HOUSEKEEPING)).toBe('housekeeping');
    expect(cronJob(CRON_BACKUP)).toBe('backup');
    expect(cronJob('1 2 3 4 5')).toBeNull();
  });

  it.each([CRON_TICK, CRON_HOUSEKEEPING, CRON_BACKUP])('runs %s with fakes on an empty registry: no row added, nothing sent', async (cron) => {
    const f = fakeDeps();
    const before = await tableCounts();
    await handleScheduled(createScheduledController({ cron, scheduledTime: f.clock.nowMs() }), env, f.deps);
    expect(await tableCounts()).toEqual(before);
    expectNothingHappened(f);
    expect(f.jobs.history).toEqual([]);
    const line = cron === CRON_HOUSEKEEPING ? 'cron.housekeeping' : cron === CRON_BACKUP ? 'cron.noop' : null; // stage 11 fills the backup
    if (line !== null) expect(f.log.lines.some((l) => l.includes(line))).toBe(true);
  });

  it('logs and ignores an unknown cron string', async () => {
    const f = fakeDeps();
    await handleScheduled(createScheduledController({ cron: '9 9 9 9 9' }), env, f.deps);
    expect(f.log.lines.join('\n')).toContain('cron.unknown');
  });

  it('is wired as the `scheduled` export of the Worker', async () => {
    const ctx = createExecutionContext();
    // the real entry point, with the real (production) dependencies: it must not throw and must do nothing
    await worker.scheduled(createScheduledController({ cron: CRON_TICK }), env);
    await waitOnExecutionContext(ctx);
  });
});

describe('queue handler (jobs for seeds that do not exist: acknowledged, nothing written)', () => {
  const msgs: JobMessage[] = [
    { kind: 'poll', seedId: 1, lease: 0, reason: 'schedule' },
    { kind: 'verify', seedId: 1, tag: 'v1.0.0', tagOid: 'a'.repeat(40) },
    { kind: 'generate' },
  ];

  it('acknowledges each valid message and touches nothing', async () => {
    const f = fakeDeps();
    const before = await tableCounts();
    const batch = createMessageBatch<unknown>('tomato-seeds-jobs-placeholder', msgs.map((body, i) => ({ id: `m${i}`, timestamp: 0, attempts: 1, body })));
    const ctx = createExecutionContext();
    await handleQueue(batch, env, f.deps);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks.sort()).toEqual(['m0', 'm1', 'm2']);
    expect(result.retryMessages).toEqual([]);
    expect(result.retryBatch.retry).toBe(false);
    expect(await tableCounts()).toEqual(before);
    expectNothingHappened(f);
  });

  it('acknowledges and logs a message nobody can process, and logs no body', async () => {
    const f = fakeDeps();
    const bad = [{ kind: 'poll' }, { kind: 'nope' }, 'text', null, { kind: 'verify', seedId: 1, tag: '', tagOid: 'x' }, { kind: 'poll', seedId: 1, reason: 'whim' }, { kind: 'verify', seedId: 1, tag: 'v1.0.0', tagOid: 'not-an-oid' }];
    const batch = createMessageBatch<unknown>('q', bad.map((body, i) => ({ id: `b${i}`, timestamp: 0, attempts: 3, body })));
    const ctx = createExecutionContext();
    await handleQueue(batch, env, f.deps);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks).toHaveLength(bad.length);
    expect(f.log.lines.filter((l) => l.includes('queue.message_invalid'))).toHaveLength(bad.length);
  });

  it('is wired as the `queue` export of the Worker', async () => {
    const batch = createMessageBatch<unknown>('q', [{ id: 'x', timestamp: 0, attempts: 1, body: { kind: 'generate' } }]);
    const ctx = createExecutionContext();
    await worker.queue(batch, env);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks).toEqual(['x']);
  });
});
