import { closeDatabase, pool, withTransaction } from '../../database/connection';
import { cancelWorkQa, WorkQaRepository } from '../../repositories/WorkQaRepository';
import { MontaniumRepository } from '../../repositories/MontaniumRepository';

const withPostgres =
  process.env.CI === 'true' || process.env.RUN_MONTANIUM_PG === '1' ? describe : describe.skip;
const uid = 900000042;
const enrollment = '80aad202-dd1c-4a46-8897-adc4b955818e';
const start = Date.parse('2026-12-11T12:00:00+03:00');
const day = 24 * 60 * 60_000;
const at = (offset: number) => new Date(start + offset);

withPostgres('Work QA delivery in PostgreSQL', () => {
  const repository = new WorkQaRepository();
  const due = async (after: number) =>
    (await repository.due(at(after))).filter(job => job.uid === uid);
  const state = async () => (await pool.query(
    'SELECT * FROM montanium_work_qa WHERE telegram_id=$1', [uid]
  )).rows[0];

  beforeAll(() => {
    if (process.env.NODE_ENV !== 'test' || !process.env.DB_NAME?.endsWith('_test')) {
      throw new Error('Tests require a disposable database');
    }
  });

  afterEach(async () => {
    await pool.query('DELETE FROM montanium_work_qa WHERE telegram_id=$1', [uid]);
    await pool.query('DELETE FROM montanium_v10_delivery WHERE telegram_id=$1', [uid]);
    await pool.query('DELETE FROM montanium_v10_people WHERE telegram_id=$1', [uid]);
  });

  afterAll(closeDatabase);

  it('deduplicates enqueue and reservation, anchors each follow-up to the confirmed first delivery, and releases Montanium', async () => {
    const seeded = await Promise.all([
      repository.enqueue(uid, enrollment, at(0)),
      repository.enqueue(uid, enrollment, at(0)),
    ]);
    expect(seeded.sort()).toEqual([false, true]);
    expect(await repository.held(uid)).toBe(true);
    const [initial] = await due(0);
    const claims = await Promise.all([
      repository.reserve(initial, at(0)),
      repository.reserve(initial, at(0)),
    ]);
    expect(claims.sort()).toEqual([false, true]);
    expect(await due(day)).toEqual([]);
    await repository.confirmed(initial, at(0), at(100), 200);
    expect(await due(day)).toEqual([]);
    for (const [step, offset] of [1, 3, 6].entries()) {
      const expectedAt = offset * day + 100;
      expect(await due(expectedAt - 1)).toEqual([]);
      const [job] = await due(expectedAt);
      expect(job.step).toBe(step + 1);
      expect(await repository.reserve(job, at(expectedAt))).toBe(true);
      await repository.confirmed(job, at(expectedAt), at(expectedAt), 201 + step);
    }
    expect(await repository.held(uid)).toBe(false);
    expect(await repository.enqueue(uid, enrollment, at(8 * day))).toBe(false);
    expect(await state()).toMatchObject({
      finish_reason: 'completed',
      sent_message_ids: ['200', '201', '202', '203'],
    });
  });

  it('waits for other sends and respects the last confirmed or reserved offer time', async () => {
    await repository.enqueue(uid, enrollment, at(0));
    const [job] = await due(0);
    await pool.query(
      `INSERT INTO montanium_v10_delivery (telegram_id,touch,due_at,status)
       VALUES ($1,'D1',$2,'sending')`,
      [uid, at(0)]
    );
    expect(await repository.reserve(job, at(0))).toBe(false);
    await pool.query(
      'UPDATE montanium_v10_delivery SET status=$2 WHERE telegram_id=$1', [uid, 'sent']
    );
    await pool.query(
      'UPDATE montanium_v10_people SET last_touch_at=$2 WHERE telegram_id=$1', [uid, at(0)]
    );
    expect(await repository.reserve(job, at(60_000))).toBe(false);
    expect(await due(day - 1)).toEqual([]);
    expect(await repository.reserve(job, at(day))).toBe(true);
  });

  it('closes an ambiguous attempt without re-enqueue on restart', async () => {
    await repository.enqueue(uid, enrollment, at(0));
    const [job] = await due(0);
    await repository.reserve(job, at(0));
    await repository.recover(at(10 * 60_000 + 1));
    expect(await repository.held(uid)).toBe(false);
    expect(await repository.enqueue(uid, enrollment, at(day))).toBe(false);
    expect(await due(day)).toEqual([]);
    expect(await state()).toMatchObject({ finish_reason: 'uncertain', sent_message_ids: [] });
  });

  it('cancels during an in-flight send and records a late confirmation without restarting', async () => {
    await repository.enqueue(uid, enrollment, at(0));
    const [job] = await due(0);
    expect(await repository.reserve(job, at(0))).toBe(true);
    await withTransaction(db => cancelWorkQa(db, uid, at(10), 'opted_out'));
    expect(await repository.held(uid)).toBe(false);
    await repository.confirmed(job, at(0), at(100), 500);
    expect(await due(day)).toEqual([]);
    expect(await state()).toMatchObject({
      finish_reason: 'opted_out',
      sent_message_ids: ['500'],
      reserved_at: null,
    });
  });

  it('does not reserve after QA entry or when a local stop is already present', async () => {
    await repository.enqueue(uid, enrollment, at(0));
    const [job] = await due(0);
    await repository.defer(job, at(100), at(10));
    expect(await repository.held(uid)).toBe(true);
    const [entered] = await due(100);
    expect(entered.entered).toBe(true);
    expect(await repository.reserve(entered, at(100))).toBe(false);
    await pool.query(
      'UPDATE montanium_v10_people SET opted_out_at=$2 WHERE telegram_id=$1', [uid, at(100)]
    );
    expect(await repository.reserve(entered, at(100))).toBe(false);
    expect(await repository.held(uid)).toBe(false);
    expect(await state()).toMatchObject({ finish_reason: 'opted_out' });
  });

  it('holds a pending Montanium offer and lets it resume after QA finishes', async () => {
    const montanium = new MontaniumRepository(true, false, true);
    const offers = async (after: number) =>
      (await montanium.due(at(after))).filter(job => job.uid === uid);
    await montanium.anchor({ uid, enrollment, segment: 'work', name: null }, 'pdf', at(0));
    const [offer] = await offers(day);
    expect(offer.touch).toBe('D1');
    await repository.enqueue(uid, enrollment, at(day));
    expect(await offers(day)).toEqual([]);
    expect(await montanium.reserve(offer, at(day))).toBe(false);
    const [job] = await due(day);
    await repository.close(job, at(2 * day), 'qa_finished');
    expect((await offers(2 * day))[0]).toMatchObject({ uid, touch: 'D1' });
    expect(await montanium.reserve(offer, at(2 * day))).toBe(true);
  });

  it('cancels the QA series on a local /stop even if the person later starts over', async () => {
    const montanium = new MontaniumRepository(true, false, true);
    await repository.enqueue(uid, enrollment, at(0));
    await montanium.opt(uid, true);
    await montanium.opt(uid, false);
    expect(await due(day)).toEqual([]);
    expect(await repository.held(uid)).toBe(false);
    expect(await state()).toMatchObject({ finish_reason: 'opted_out' });
  });
});
