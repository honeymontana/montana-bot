import { closeDatabase, pool } from '../../database/connection';
import { DAY, HOUR, Lead, MontaniumRepository } from '../../repositories/MontaniumRepository';
import { OFFER_END } from '../../services/MontaniumCopy';

const withPostgres =
  process.env.CI === 'true' || process.env.RUN_MONTANIUM_PG === '1' ? describe : describe.skip;

withPostgres('Montanium delivery in PostgreSQL', () => {
  const repo = new MontaniumRepository();
  const lead: Lead = { uid: 900000001, enrollment: null, segment: 'work', name: null };
  const start = Date.parse('2026-12-10T12:00:00+03:00');
  const at = (offset: number) => new Date(start + offset);
  const due = async (after: number) =>
    (await repo.due(at(after))).filter((job) => job.uid === lead.uid);

  beforeAll(() => {
    if (process.env.NODE_ENV !== 'test' || !process.env.DB_NAME?.endsWith('_test')) {
      throw new Error('Tests require a disposable database');
    }
  });

  afterEach(async () => {
    await pool.query('DELETE FROM montanium_v10_delivery WHERE telegram_id = $1', [lead.uid]);
    await pool.query('DELETE FROM montanium_v10_people WHERE telegram_id = $1', [lead.uid]);
  });

  afterAll(closeDatabase);

  it('deduplicates anchors, pauses PDF after join, and spaces actual touches by 24 hours', async () => {
    await Promise.all([repo.anchor(lead, 'pdf', at(0)), repo.anchor(lead, 'pdf', at(0))]);
    await repo.anchor(lead, 'join', at(HOUR));
    const [j1] = await due(4 * HOUR);
    expect(j1.touch).toBe('J1');
    const claims = await Promise.all([
      repo.reserve(j1, at(4 * HOUR)),
      repo.reserve(j1, at(4 * HOUR)),
    ]);
    expect(claims.sort()).toEqual([false, true]);
    await repo.finish(j1, 'sent', at(4 * HOUR), 103);
    const [d1] = await due(DAY);
    expect(d1.touch).toBe('D1');
    expect(await repo.reserve(d1, at(DAY))).toBe(false);
    const [j2] = await due(DAY + HOUR);
    expect(j2.touch).toBe('J2');
    expect(await repo.reserve(j2, at(DAY + HOUR))).toBe(false);
    expect(await repo.reserve(j2, at(DAY + 4 * HOUR))).toBe(true);
    await repo.finish(j2, 'sent', at(DAY + 4 * HOUR), 104);
    const [resumed] = await due(2 * DAY + HOUR);
    expect(resumed.touch).toBe('D1');
    expect(await repo.reserve(resumed, at(2 * DAY + HOUR))).toBe(false);
    expect(await repo.reserve(resumed, at(2 * DAY + 4 * HOUR))).toBe(true);
    expect(
      (
        await pool.query('SELECT COUNT(*) FROM montanium_v10_delivery WHERE telegram_id=$1', [
          lead.uid,
        ])
      ).rows[0].count
    ).toBe('6');
  });

  it.each(['access', 'opt-out'] as const)('stops all pending touches on %s', async (reason) => {
    await repo.anchor(lead, 'pdf', at(0));
    await repo.anchor(lead, 'join', at(0));
    const [j1] = await due(3 * HOUR);
    if (reason === 'access') await repo.stop(lead.uid, 'access');
    else await repo.opt(lead.uid, true);
    expect(await repo.reserve(j1, at(3 * HOUR))).toBe(false);
    expect(await due(8 * DAY)).toEqual([]);
    expect(await repo.canContinue(lead.uid)).toBe(false);
  });

  it('stages a broadcast once and expires queued copy across the Moscow deadline', async () => {
    const batch = [{ ...lead, touch: 'B1' as const, at: at(0) }];
    expect(await repo.historical(batch)).toEqual({ B1: 1, B2: 0 });
    expect(await repo.historical(batch)).toEqual({ B1: 0, B2: 0 });
    const [job] = await due(0);
    expect(await repo.reserve(job, new Date(OFFER_END))).toBe(false);
    await repo.expire(new Date(OFFER_END));
    expect(await due(0)).toEqual([]);
  });

  it('schedules one sales follow-up two hours after the lesson without counting D1 as a sale', async () => {
    await repo.anchor(lead, 'pdf', at(0));
    const [d1] = await due(DAY);
    expect(d1.touch).toBe('D1');
    expect(await repo.reserve(d1, at(DAY))).toBe(true);
    await repo.finish(d1, 'sent', at(DAY), 105);

    await Promise.all([
      repo.anchor(lead, 'lesson', at(DAY + HOUR)),
      repo.anchor(lead, 'lesson', at(DAY + HOUR)),
    ]);
    expect(await due(DAY + 3 * HOUR - 1)).toEqual([]);
    const [l1] = await due(DAY + 3 * HOUR);
    expect(l1.touch).toBe('L1');
    expect(await repo.reserve(l1, at(DAY + 3 * HOUR))).toBe(true);
    await repo.finish(l1, 'sent', at(DAY + 3 * HOUR), 106);
    expect(
      (
        await pool.query(
          "SELECT count(*) FROM montanium_v10_delivery WHERE telegram_id=$1 AND touch='L1'",
          [lead.uid]
        )
      ).rows[0].count
    ).toBe('1');
  });

  it('delays the lesson follow-up when a promotion went out less than 24 hours earlier', async () => {
    await repo.anchor(lead, 'join', at(0));
    const [j1] = await due(3 * HOUR);
    expect(await repo.reserve(j1, at(3 * HOUR))).toBe(true);
    await repo.finish(j1, 'sent', at(3 * HOUR), 107);
    await repo.anchor(lead, 'lesson', at(4 * HOUR));

    const [l1] = await due(6 * HOUR);
    expect(l1.touch).toBe('L1');
    expect(await repo.reserve(l1, at(6 * HOUR))).toBe(false);
    const [j2] = await due(DAY);
    expect(j2.touch).toBe('J2');
    expect(await repo.reserve(j2, at(DAY))).toBe(false);
    expect((await due(DAY + 3 * HOUR)).map((job) => job.touch)).toEqual(['J2', 'L1']);
  });
});
