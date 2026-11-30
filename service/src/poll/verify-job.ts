// The `verify` job of the Queue: stage 2's `verify()` as it is, and what the poller owes around it (architecture 8.2, 9.4, 27.3):
//   - a tag that is GONE is not verified now (its object may no longer be advertised, and a refused `want` would read as `host_unsupported`); it
//     waits, and is a candidate again if it comes back;
//   - a version recorded (not an alias) makes the index dirty in verify's own batch; here the one delayed `generate` is requested;
//   - a rejection of a tag the owner JUST pushed (first seen after the seed's first read, so not one of the old tags of the first listing) is an
//     ordinary notice, once per tag and reason (27.3); the reason in words is the code table's line, never text from the host.
import type { Deps } from '../deps';
import { type VerifyBindings, type VerifyJob, type VerifyOutcome, verify } from '../verify';
import { requestGenerate } from './generate';
import { dateOf, reasonText } from './poll';
import { hostOf } from './hosts';

export type VerifyJobOutcome = VerifyOutcome | { status: 'skipped'; why: 'gone' };

export async function verifyJob(deps: Deps, b: VerifyBindings, job: VerifyJob): Promise<VerifyJobOutcome> {
  const row = await b.DB.prepare(
    `SELECT t.gone_at, t.first_seen_at, s.first_read_at, s.owner_id, a.username AS owner, s.name, s.read_url, s.host
     FROM tags t JOIN seeds s ON s.id = t.seed_id JOIN accounts a ON a.id = s.owner_id WHERE t.seed_id = ? AND t.tag = ?`,
  )
    .bind(job.seedId, job.tag)
    .first<{ gone_at: number | null; first_seen_at: number; first_read_at: number | null; owner_id: number; owner: string; name: string; read_url: string; host: string }>();
  if (row !== null && row.gone_at !== null) return { status: 'skipped', why: 'gone' };

  const out = await verify(deps, b, job);
  if (out.status === 'recorded' && !out.alias) await requestGenerate(deps, b.DB);
  if (out.status === 'rejected' && row !== null && row.first_read_at !== null && row.first_seen_at > row.first_read_at) {
    const seed = `${row.owner}/${row.name}`;
    const now = deps.clock.nowSeconds();
    await deps.notifier.notify({
      accountId: row.owner_id,
      kind: 'tag_rejected',
      subjectKey: `${seed} ${job.tag}`,
      stateKey: out.reason,
      fields: { seed, host: row.host !== '' ? row.host : (hostOf(row.read_url) ?? ''), tag: job.tag, reason_text: reasonText(out.reason), date: dateOf(now) },
      at: now,
    });
  }
  return out;
}
