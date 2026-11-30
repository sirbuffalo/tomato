// Section 29.3: the pure storage rule, and the statements that record it.
import { describe, expect, it } from 'vitest';
import { evaluateStorage, recordStorageStatement, setReadOnlyStatement } from '../../src/db/storage';
import { Settings, memorySettings } from '../../src/settings';
import { db, one, setSetting } from './db-helpers';

const defaults = Settings.defaults();
const MB = 1_000_000;

describe('evaluateStorage', () => {
  it.each([
    [100 * MB, 0, 'ok'],
    [349 * MB, 0, 'ok'], // under 70% of 500 MB
    [350 * MB, 0, 'alert'],
    [449 * MB, 0, 'alert'],
    [450 * MB, 0, 'read_only'], // 90%
    [499 * MB, 0, 'read_only'],
    [0, 6_999_000_000, 'ok'],
    [0, 7_000_000_000, 'alert'],
    [0, 9_000_000_000, 'read_only'],
    [450 * MB, 7_000_000_000, 'read_only'],
  ])('d1 %i r2 %i -> %s (Free plan limits)', (d1Bytes, r2Bytes, level) => {
    expect(evaluateStorage({ d1Bytes, r2Bytes }, defaults).level).toBe(level);
  });

  it('names the store that decided it, and uses the limits and percents of the settings', async () => {
    expect(evaluateStorage({ d1Bytes: 460 * MB, r2Bytes: 1 }, defaults)).toMatchObject({ level: 'read_only', reason: 'd1_budget' });
    expect(evaluateStorage({ d1Bytes: 1, r2Bytes: 9_500_000_000 }, defaults)).toMatchObject({ level: 'read_only', reason: 'r2_budget' });
    expect(evaluateStorage({ d1Bytes: 1, r2Bytes: 1 }, defaults).reason).toBeNull();
    // the Paid plan: a 10 GB database
    const paid = await Settings.load(memorySettings({ 'storage.d1_limit_bytes': 10_000_000_000, 'storage.alert_pct': 50, 'storage.readonly_pct': 80 }));
    expect(evaluateStorage({ d1Bytes: 4_900_000_000, r2Bytes: 0 }, paid).level).toBe('ok');
    expect(evaluateStorage({ d1Bytes: 5_000_000_000, r2Bytes: 0 }, paid).level).toBe('alert');
    expect(evaluateStorage({ d1Bytes: 8_000_000_000, r2Bytes: 0 }, paid).level).toBe('read_only');
  });
});

describe('recording a measurement', () => {
  const state = (): Promise<{ read_only: number; alert_level: string; reason: string | null; d1_bytes: number } | null> => one('SELECT read_only, alert_level, reason, d1_bytes FROM service_state WHERE id = 1');

  it('goes read-only by itself, and does not come back by itself (no flapping)', async () => {
    await setSetting('storage.d1_limit_bytes', 500_000_000);
    const high = { d1Bytes: 470 * MB, r2Bytes: 0 };
    await recordStorageStatement(db(), high, evaluateStorage(high, defaults), 100).run();
    expect(await state()).toEqual({ read_only: 1, alert_level: 'read_only', reason: 'd1_budget', d1_bytes: 470 * MB });
    const low = { d1Bytes: 100 * MB, r2Bytes: 0 };
    await recordStorageStatement(db(), low, evaluateStorage(low, defaults), 200).run();
    expect(await state()).toEqual({ read_only: 1, alert_level: 'read_only', reason: 'd1_budget', d1_bytes: 100 * MB });
    await setReadOnlyStatement(db(), false, 300).run();
    expect(await state()).toMatchObject({ read_only: 0, alert_level: 'ok', reason: null });
  });

  it('an alert does not stop writes, and the manual switch says it is manual', async () => {
    const mid = { d1Bytes: 400 * MB, r2Bytes: 0 };
    await recordStorageStatement(db(), mid, evaluateStorage(mid, defaults), 400).run();
    expect(await state()).toMatchObject({ read_only: 0, alert_level: 'alert' });
    await setReadOnlyStatement(db(), true, 500).run();
    expect(await state()).toMatchObject({ read_only: 1, reason: 'manual' });
    await setReadOnlyStatement(db(), false, 600).run();
  });
});
