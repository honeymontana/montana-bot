import { closeDatabase, pool } from '../../database/connection';
import { DAY, HOUR, Lead, LESSON_PING_DELAY, MontaniumRepository } from '../../repositories/MontaniumRepository';
import { OFFER_END } from '../../services/MontaniumCopy';

const withPostgres =
  process.env.CI === 'true' || process.env.RUN_MONTANIUM_PG === '1' ? describe : describe.skip;

withPostgres('Montanium delivery in PostgreSQL', () => {
  const repo = new MontaniumRepository();
  const lead: Lead = { uid: 900000001, enrollment: null, segment: 'work', name: null };
  const start = Date.parse('2026-12-10T12:00:00+03:00');
  const at = (offset: number) => new Date(start + offset);
  const due = async (after: number, sender = repo) =>
    (await sender.due(at(after))).filter((job) => job.uid === lead.uid);

  it('expires only the old PDF and price repeats at cutoff', async () => {
    const evergreen = new MontaniumRepository(true);
    await evergreen.anchor(lead, 'pdf', at(0));
    await evergreen.anchor(lead, 'join', at(0));
    await evergreen.expire(new Date(OFFER_END));
    const status = await pool.query(
      "SELECT touch FROM montanium_v10_delivery WHERE telegram_id=$1 AND status='expired' ORDER BY touch",
      [lead.uid]
    );
    expect(status.rows.map(row => row.touch)).toEqual(['D4', 'J2']);
  });

  it('keeps other guide and checkout touches but never schedules D4 or J2 after cutoff', async () => {
    const evergreen = new MontaniumRepository(true);
    const january = new Date(OFFER_END + DAY);
    await evergreen.anchor(lead, 'pdf', january);
    await evergreen.anchor(lead, 'join', january);
    const result = await pool.query(
      'SELECT touch FROM montanium_v10_delivery WHERE telegram_id=$1 ORDER BY touch',
      [lead.uid]
    );
    expect(result.rows.map(row => row.touch)).toEqual(['D1', 'D2', 'D3', 'J1']);
  });

  beforeAll(() => {
    if (process.env.NODE_ENV !== 'test' || !process.env.DB_NAME?.endsWith('_test')) {
      throw new Error('Tests require a disposable database');
    }
  });

  afterEach(async () => {
    await pool.query('DELETE FROM montanium_free_lesson_delivery WHERE telegram_id = $1', [lead.uid]);
    await pool.query('DELETE FROM montanium_v10_delivery WHERE telegram_id = $1', [lead.uid]);
    await pool.query('DELETE FROM montanium_v10_people WHERE telegram_id = $1', [lead.uid]);
  });

  it('keeps only one active series when PDF and video are recorded concurrently', async () => {
    const shared = new MontaniumRepository(true);
    const video = { ...lead, source: 'yt_python_base' as const };
    const claims = await Promise.all([
      shared.claimLesson(video, 'tg:250', 'yt_python_base', at(0)),
      shared.claimLesson(video, 'tg:250', 'yt_python_base', at(0)),
    ]);
    expect(claims.sort()).toEqual([false, true]);
    await Promise.all([
      shared.anchor(lead, 'pdf', at(0)),
      shared.lessonDelivered(video, 'tg:250', 'series', at(0), 999),
    ]);
    const scheduled = await due(8 * DAY, shared);
    expect(scheduled.map(job => job.touch)).toEqual(
      scheduled[0]?.touch === 'FL0' ? ['FL0', 'FL1', 'FL2', 'FL3'] : ['D1', 'D2', 'D3', 'D4']
    );
    const [report] = (await shared.pendingLessonReports()).filter(row => row.telegram_id === lead.uid);
    expect(report).toMatchObject({ telegram_message_id: 999, source_funnel: 'yt_python_base' });
    await shared.markLessonReported(report.request);
    expect((await shared.pendingLessonReports()).some(row => row.telegram_id === lead.uid)).toBe(false);
  });

  it('sets the 15 minute existing-lead ping only after the video and skips it after join', async () => {
    const shared = new MontaniumRepository(true);
    await shared.claimLesson(lead, 'tg:251', 'pdf_drip', at(0));
    expect(await due(DAY, shared)).toEqual([]);
    await shared.lessonDelivered(lead, 'tg:251', 'ping', at(0), 991);
    expect(await due(LESSON_PING_DELAY - 1, shared)).toEqual([]);
    await shared.anchor(lead, 'join', at(3 * 60_000));
    const [ping] = await due(LESSON_PING_DELAY, shared);
    expect(ping.touch).toBe('L15');
    expect(await shared.reserve(ping, at(LESSON_PING_DELAY))).toBe(false);
    expect((await due(7 * DAY, shared)).map(job => job.touch)).toEqual(['J1', 'J2']);
  });

  it('excludes a late viewer from the queued broadcast and does not enqueue it twice', async () => {
    const shared = new MontaniumRepository(true);
    expect(await shared.queueLessonBroadcast([lead], at(0))).toBe(1);
    expect(await shared.queueLessonBroadcast([lead], at(0))).toBe(0);
    const [broadcast] = await due(0, shared);
    expect(broadcast.touch).toBe('BFL');
    await shared.claimLesson(lead, 'tg:252', 'existing_broadcast', at(0));
    await shared.lessonDelivered(lead, 'tg:252', 'none', at(0), 992);
    expect(await shared.reserve(broadcast, at(0))).toBe(false);
    expect(await due(0, shared)).toEqual([]);
  });

  it('keeps the evergreen free lesson cadence across the December cutoff', async () => {
    const shared = new MontaniumRepository(true);
    const before = new Date(OFFER_END - 60_000);
    const after = OFFER_END + DAY;
    await shared.claimLesson(lead, 'tg:253', 'free_lesson', before);
    await shared.lessonDelivered(lead, 'tg:253', 'series', before, 993);
    await shared.expire(new Date(after));
    expect((await due(after - start, shared)).map(job => job.touch)).toEqual(['FL0', 'FL1']);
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
