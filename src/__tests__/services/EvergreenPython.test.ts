import type TelegramBot from 'node-telegram-bot-api';
import { closeDatabase, pool } from '../../database/connection';
import { EvergreenPythonRepository } from '../../repositories/EvergreenPythonRepository';
import type { CourseLead } from '../../repositories/EvergreenPythonRepository';
import { DAY, HOUR, MontaniumRepository } from '../../repositories/MontaniumRepository';
import { EvergreenPython } from '../../services/EvergreenPython';
import { OFFER_END } from '../../services/MontaniumCopy';
import type { PublicChannelGate } from '../../services/PublicChannelGate';

const withPostgres =
  process.env.CI === 'true' || process.env.RUN_MONTANIUM_PG === '1' ? describe : describe.skip;

withPostgres('Evergreen Python in PostgreSQL', () => {
  const minute = 60_000;
  const lead: CourseLead = {
    uid: 900000015, enrollment: '0ca0375a-d411-44d7-9c5d-884ea83c1e15',
    source: 'eg_python_OEliDYn', segment: 'work', name: 'Viewer', course: true,
  };
  const initial = Date.parse('2026-12-10T12:00:00+03:00');
  const at = (offset: number) => new Date(initial + offset);
  const repo = new EvergreenPythonRepository();
  const sales = new MontaniumRepository(true, true);
  const dueSales = async (offset: number, sender = sales) =>
    (await sender.due(at(offset))).filter(job => job.uid === lead.uid);

  function fixture(ids: readonly [number, number, number, number?] = [10, 11, 12, 13]) {
    let now = initial;
    let messageId = 100;
    const sent = () => Promise.resolve({ message_id: ++messageId });
    const bot = { sendMessage: jest.fn(sent), editMessageText: jest.fn(sent), copyMessage: jest.fn(sent) };
    const gate = { allow: jest.fn(async () => true) };
    const hooks = {
      promotionsStopped: jest.fn(async () => false),
      access: jest.fn<Promise<'outside' | 'inside' | 'unknown'>, [number]>(async () => 'outside'),
      stop: jest.fn(async () => {}),
      finish: jest.fn(async () => {}),
      report: jest.fn(async () => true),
    };
    const course = new EvergreenPython(
      bot as unknown as TelegramBot, gate as unknown as PublicChannelGate,
      { chatId: '-123', ids }, hooks, () => now,
    );
    return { course, bot, gate, hooks, move: (offset: number) => { now += offset; },
      setClock: (timestamp: number) => { now = timestamp; } };
  }

  it('keeps requested lessons available but suppresses scheduled reminders after contact', async () => {
    const { course, bot, hooks, move } = fixture();
    await repo.open(lead, at(0), false);
    hooks.promotionsStopped.mockResolvedValue(true);
    move(10 * minute);
    await course.tick(() => true);
    expect(hooks.promotionsStopped).toHaveBeenCalledWith(lead.uid);
    expect(bot.sendMessage).not.toHaveBeenCalled();
    await course.video(lead, 1);
    expect(bot.copyMessage).toHaveBeenCalledTimes(1);
  });

  beforeAll(() => {
    if (process.env.NODE_ENV !== 'test' || !process.env.DB_NAME?.endsWith('_test')) {
      throw new Error('Tests require a disposable database');
    }
  });

  afterEach(async () => {
    await pool.query('DELETE FROM montanium_eg_python_lessons WHERE enrollment_id=$1', [lead.enrollment]);
    await pool.query('DELETE FROM montanium_eg_python_runs WHERE enrollment_id=$1', [lead.enrollment]);
    await pool.query('DELETE FROM montanium_free_lesson_delivery WHERE telegram_id=$1', [lead.uid]);
    await pool.query('DELETE FROM montanium_v10_delivery WHERE telegram_id=$1', [lead.uid]);
    await pool.query('DELETE FROM montanium_v10_people WHERE telegram_id=$1', [lead.uid]);
  });

  afterAll(closeDatabase);

  it('edits the survey, checks subscription and advances after one protected copy per lesson', async () => {
    const { course, bot, gate, hooks, move } = fixture();
    await course.start(lead);
    await course.continue({ ...lead, segment: null }, null, 40, false);
    await course.continue(lead, null, 40, false);
    expect(bot.editMessageText).toHaveBeenNthCalledWith(1, expect.stringContaining('1 из 2'),
      expect.objectContaining({ message_id: 40 }));
    expect(bot.editMessageText).toHaveBeenNthCalledWith(2, expect.stringContaining('2 из 2'),
      expect.objectContaining({ message_id: 40 }));
    gate.allow.mockResolvedValueOnce(false);
    await course.continue(lead, 'zero', 40, false);
    expect(await repo.current(lead)).toBeUndefined();
    await course.continue(lead, 'zero', 41, true);
    expect(bot.sendMessage).toHaveBeenLastCalledWith(lead.uid, expect.stringContaining('Урок 1 из 3'),
      expect.objectContaining({ reply_markup: { inline_keyboard: [[{
        text: 'Смотреть урок 1', callback_data: `e:${lead.enrollment}:eg_watch1`,
      }]] } }));

    move(10 * minute);
    const [reminder] = await repo.due(at(10 * minute));
    await Promise.all([course.video(lead, 1), course.video(lead, 1)]);
    expect(await repo.advance(reminder, at(10 * minute))).toBe(false);
    expect(bot.copyMessage).toHaveBeenCalledTimes(1);
    expect(bot.copyMessage).toHaveBeenLastCalledWith(lead.uid, '-123', 10, {
      caption: 'Урок 1 из 3',
      protect_content: true,
      reply_markup: { inline_keyboard: [[{
        text: 'Следующая часть (урок 2) →', callback_data: `e:${lead.enrollment}:eg_watch2`,
      }]] },
    });

    move(25 * minute - 1);
    await course.tick(() => true);
    expect((await repo.current(lead))?.opened).toBe(1);
    move(1);
    await course.tick(() => true);
    await course.video(lead, 2);
    move(25 * minute);
    await course.tick(() => true);
    await course.video(lead, 3);
    expect(bot.copyMessage).toHaveBeenLastCalledWith(lead.uid, '-123', 12, expect.objectContaining({
      caption: expect.stringContaining('Урок 3 из 3. Полная лестница от нуля до Linux и Си'),
      protect_content: true,
      reply_markup: { inline_keyboard: [
        [{ text: 'Забрать PDF с задачами и промптом', callback_data: `e:${lead.enrollment}:give_pdf_bonus` }],
        [{ text: 'Смотреть урок из Montanium (8 мин)', callback_data: `e:${lead.enrollment}:eg_watch_sample` }],
        [{ text: 'Вступить в Montanium', callback_data: `e:${lead.enrollment}:join` }],
      ] },
    }));
    move(25 * minute);
    await Promise.all([course.tick(() => true), course.tick(() => true)]);
    expect(hooks.finish).toHaveBeenCalledTimes(1);
    await course.report();
    await course.report();
    expect(hooks.report).toHaveBeenCalledTimes(3);
    expect(hooks.report).toHaveBeenLastCalledWith(expect.objectContaining({
      lesson_number: 3, source_funnel: lead.source, enrollment_id: lead.enrollment,
    }));
  });

  it('lets fast viewers advance immediately via the next-part button without duplicate 25-minute announcements', async () => {
    const { course, bot, hooks, move } = fixture();
    await course.continue(lead, 'tried', 40, false);
    // Cannot jump to lesson 2 before lesson 1 is delivered
    await course.video(lead, 2);
    expect(bot.copyMessage).not.toHaveBeenCalled();

    await course.video(lead, 1);
    expect(bot.copyMessage).toHaveBeenCalledTimes(1);
    // Cannot skip straight from 1 to 3
    await course.video(lead, 3);
    expect(bot.copyMessage).toHaveBeenCalledTimes(1);

    // 6 minutes later (2x speed), user clicks next-part button for lesson 2
    move(6 * minute);
    await course.video(lead, 2);
    expect(bot.copyMessage).toHaveBeenCalledTimes(2);
    expect((await repo.current(lead))?.opened).toBe(2);

    // At +25m from lesson 1, no stale lesson-2 announcement fires
    move(19 * minute);
    const messagesBefore = bot.sendMessage.mock.calls.length;
    await course.tick(() => true);
    expect(bot.sendMessage.mock.calls.length).toBe(messagesBefore);

    // User immediately clicks next-part button for lesson 3
    await course.video(lead, 3);
    expect(bot.copyMessage).toHaveBeenCalledTimes(3);
    expect((await repo.current(lead))?.opened).toBe(3);

    move(25 * minute);
    await course.tick(() => true);
    expect(hooks.finish).toHaveBeenCalledTimes(1);
  });

  it('sends an unwatched reminder at +10m, a next-day reminder at +24h, and resumes when clicked', async () => {
    const { course, bot, move } = fixture();
    await course.continue(lead, 'zero', 40, false);
    move(10 * minute);
    await Promise.all([course.tick(() => true), course.tick(() => true)]);
    expect(bot.sendMessage).toHaveBeenCalledTimes(2);
    move(24 * 60 * minute - 1);
    await course.tick(() => true);
    expect(bot.sendMessage).toHaveBeenCalledTimes(2);
    move(1);
    await course.tick(() => true);
    expect(bot.sendMessage).toHaveBeenCalledTimes(3);
    expect((await repo.current(lead))?.opened).toBe(1);
    expect((await repo.current(lead))?.action).toBe('waiting');
    await course.video(lead, 1);
    move(25 * minute);
    await course.tick(() => true);
    expect((await repo.current(lead))?.opened).toBe(2);
  });

  it('unlocks all lessons for members and uses the January version without sales buttons', async () => {
    const { course, bot, hooks, setClock } = fixture();
    setClock(OFFER_END + minute);
    hooks.access.mockResolvedValue('inside');
    await course.start(lead);
    await course.video(lead, 3);
    expect(bot.copyMessage).toHaveBeenCalledWith(lead.uid, '-123', 13,
      { caption: 'Урок 3 из 3', protect_content: true });
    expect((await repo.current(lead))?.action).toBeNull();
    expect(hooks.finish).not.toHaveBeenCalled();
  });

  it('uses the summary after the December cutoff when a new video has not been configured', async () => {
    const { course, bot, hooks, setClock } = fixture([10, 11, 12]);
    setClock(OFFER_END);
    hooks.access.mockResolvedValue('inside');
    await course.start(lead);
    await course.video(lead, 3);
    expect(bot.copyMessage).not.toHaveBeenCalled();
    expect(bot.sendMessage).toHaveBeenLastCalledWith(lead.uid, expect.stringContaining('Обновляю видео'), {});
    await course.report();
    expect(hooks.report).not.toHaveBeenCalled();
  });

  it('queues the sample ping twelve minutes after delivery and cancels it after a join click', async () => {
    const request = 'eg-sample:' + lead.enrollment;
    expect(await sales.claimLesson(lead, request, lead.source, at(0), true)).toBe(true);
    expect(await sales.claimLesson(lead, request, lead.source, at(0), true)).toBe(false);
    await sales.lessonDelivered(lead, request, 'eg_ping', at(0), 400);
    expect(await dueSales(12 * minute - 1)).toEqual([]);
    await sales.anchor(lead, 'join', at(1));
    const [ping] = await dueSales(12 * minute);
    expect(ping.touch).toBe('EGL12');
    expect(await sales.reserve(ping, at(12 * minute))).toBe(false);
  });

  it('keeps new jobs invisible to the old worker and pauses the drip for forty-eight hours after join', async () => {
    expect(await sales.beginCourseDrip(lead, at(0))).toBe(true);
    await sales.anchor(lead, 'pdf', at(0));
    expect(await dueSales(0, new MontaniumRepository(true))).toEqual([]);
    const [offer] = await dueSales(0);
    expect(offer.touch).toBe('EG0');
    expect(await sales.reserve(offer, at(0))).toBe(true);
    await sales.finish(offer, 'sent', at(0), 300);
    await sales.anchor(lead, 'join', at(HOUR));
    const jobs = await dueSales(DAY + minute);
    const dayOne = jobs.find(job => job.touch === 'EGD1')!;
    expect(await sales.reserve(dayOne, at(DAY + minute))).toBe(false);
    expect((await dueSales(2 * DAY)).some(job => job.touch === 'EGD1')).toBe(false);
    expect((await dueSales(2 * DAY + HOUR)).some(job => job.touch === 'EGD1')).toBe(true);
  });
});
