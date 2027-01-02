import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import TelegramBot, * as BotApi from 'node-telegram-bot-api';
import {
  bridgeAcknowledgement,
  joinKeyboard,
  MontaniumCampaign,
} from '../../services/MontaniumCampaign';
import { membershipStatus } from '../../services/PublicChannelGate';
import {
  JANUARY_START,
  MontaniumCopy,
  nameText,
  OFFER_END,
  PAYMENT_URL,
  priceText,
} from '../../services/MontaniumCopy';
import { MontaniumRepository } from '../../repositories/MontaniumRepository';
import { OldOfferRepository } from '../../repositories/OldOfferRepository';
import { StreamMaterials } from '../../services/StreamMaterials';
import { TributeApi } from '../../services/TributeApi';

const uid = 42;
const enrollment = '80aad202-dd1c-4a46-8897-adc4b955818e';
const lead = { uid, enrollment, segment: 'work' as const, name: null };
const publicChannel = '@montanium_demo';
const botId = 777;
const member = (status: string, id = uid) => ({ status, user: { id } }) as BotApi.ChatMember;
const tempDirectories: string[] = [];

afterEach(() => {
  for (const dir of tempDirectories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  jest.restoreAllMocks();
  jest.spyOn(MontaniumRepository.prototype, 'anchor').mockResolvedValue(undefined);
  jest.spyOn(MontaniumRepository.prototype, 'opt').mockResolvedValue(undefined);
  jest.spyOn(MontaniumRepository.prototype, 'recover').mockResolvedValue(undefined);
  jest.spyOn(MontaniumRepository.prototype, 'due').mockResolvedValue([]);
  jest.spyOn(MontaniumRepository.prototype, 'reserve').mockResolvedValue(true);
  jest.spyOn(MontaniumRepository.prototype, 'finish').mockResolvedValue(undefined);
  jest.spyOn(MontaniumRepository.prototype, 'defer').mockResolvedValue(undefined);
  jest.spyOn(MontaniumRepository.prototype, 'stop').mockResolvedValue(undefined);
  jest.spyOn(MontaniumRepository.prototype, 'canContinue').mockResolvedValue(true);
  jest.spyOn(MontaniumRepository.prototype, 'recordPdf').mockResolvedValue(undefined);
  jest.spyOn(MontaniumRepository.prototype, 'hasPdf').mockResolvedValue(false);
  jest.spyOn(MontaniumRepository.prototype, 'activeSeries').mockResolvedValue(false);
  jest.spyOn(MontaniumRepository.prototype, 'claimLesson').mockResolvedValue(true);
  jest.spyOn(MontaniumRepository.prototype, 'lessonDelivered').mockResolvedValue(undefined);
  jest.spyOn(MontaniumRepository.prototype, 'pendingLessonReports').mockResolvedValue([]);
  jest.spyOn(OldOfferRepository.prototype, 'hasGrant').mockResolvedValue(false);
  jest.spyOn(TributeApi.prototype, 'subscribers').mockResolvedValue([
    {
      telegramUserId: 99,
      subscriptionId: 224075,
      status: 'active',
      period: 'onetime',
      activatedAt: '2026-12-01',
      expireAt: '2027-01-01',
      link: PAYMENT_URL,
    },
  ]);
});

function setup(now = OFFER_END - 60_000, deliveryPaused = false, freeLesson = false) {
  const photos = fs.mkdtempSync(path.join(os.tmpdir(), 'montanium-test-'));
  tempDirectories.push(photos);
  const reply = { text: 'пример, {{name}}', label: 'Вступить', media: true };
  const touches = Object.fromEntries(
    ['J1', 'J2', 'D1', 'D2', 'D3', 'D4', 'L1', 'B1', 'B2', 'B2_work', 'B2_school'].map((id) => [
      id,
      { ...reply, media: id === 'D2' || id === 'B2' },
    ])
  );
  fs.writeFileSync(
    path.join(photos, 'copy.json'),
    JSON.stringify({
      touches,
      pdf: { work: 'A', uni: 'B', school: 'C', fallback: 'D' },
      join: 'пример',
    })
  );
  for (const photo of ['reviews.png', 'lessons.png'])
    fs.writeFileSync(path.join(photos, photo), '');
  fs.writeFileSync(path.join(photos, 'python-introduction.mp4'), 'fixture');
  const stream = { send: jest.fn().mockResolvedValue(true) };
  const promotionsStopped = jest.fn<Promise<boolean | null>, [number]>(async () => false);
  const bot = {
    getMe: jest.fn().mockResolvedValue({ id: botId, is_bot: true }),
    getChatMember: jest.fn(async (_chatId: string, userId: number) =>
      member(userId === botId ? 'administrator' : 'left', userId)
    ),
    sendPhoto: jest.fn().mockResolvedValue({ message_id: 1 }),
    sendMessage: jest.fn().mockResolvedValue({ message_id: 2 }),
    editMessageText: jest.fn().mockResolvedValue(true),
    copyMessage: jest.fn().mockResolvedValue({ message_id: 84 }),
    sendVideo: jest.fn(async (_chat: number, video: string | fs.ReadStream) => {
      if (typeof video !== 'string') {
        await new Promise<void>((resolve, reject) => {
          video.once('end', resolve).once('error', reject).resume();
        });
      }
      return { message_id: 3, video: { file_id: 'fixture-video' } };
    }),
  };
  const campaign = new MontaniumCampaign(
    bot as unknown as TelegramBot,
    stream as unknown as StreamMaterials,
    {
      links: [],
      tributeUrl: 'https://tribute.tg/api/v1/subscribers',
      tributeKey: 'fixture',
      channel: '-1001',
      publicChannel,
      images: photos,
      admins: [],
      deliveryPaused,
      promotionsStopped,
      freeLesson: freeLesson ? {
        media: { chatId: '-1002468', messageId: 37 },
        report: jest.fn().mockResolvedValue(true),
        januaryPaymentUrl: 'https://t.me/tribute/app?startapp=club',
        januaryModuleUrl: 'https://t.me/tribute/app?startapp=python',
        januarySchoolUrl: 'https://t.me/tribute/app?startapp=school',
      } : undefined,
    },
    () => now
  );
  const copy = new MontaniumCopy(path.join(photos, 'copy.json'));
  return { campaign, bot, copy, stream, promotionsStopped };
}

it('cancels scheduled marketing after contact and defers if CRM is unavailable', async () => {
  const { campaign, bot, promotionsStopped } = setup();
  const cancel = jest.spyOn(MontaniumRepository.prototype, 'cancelPromotions').mockResolvedValue(undefined);
  const defer = jest.spyOn(MontaniumRepository.prototype, 'defer').mockResolvedValue(undefined);
  promotionsStopped.mockResolvedValueOnce(true).mockResolvedValueOnce(null);
  await campaign['deliver']({ ...lead, touch: 'D2' });
  expect(cancel).toHaveBeenCalledWith(uid);
  await campaign['deliver']({ ...lead, touch: 'D1' });
  expect(defer).toHaveBeenCalledTimes(1);
  expect(MontaniumRepository.prototype.reserve).not.toHaveBeenCalled();
  expect(bot.sendMessage).not.toHaveBeenCalled();
  expect(bot.sendPhoto).not.toHaveBeenCalled();
});

function tap(action: string, receipt = 42) {
  return {
    update_id: receipt,
    callback_query: {
      id: 'callback',
      from: { id: uid, first_name: 'Viewer' },
      data: `e:${enrollment}:${action}`,
      message: { message_id: 14, chat: { id: uid, type: 'private' } },
    },
  } as BotApi.Update;
}

function acknowledgement(action: string) {
  return { montanium: { enrollment_id: enrollment, version: 10, action, segment: 'work' } };
}

function lessonAck(action: string, chosen: Record<string, unknown> = {}) {
  return { montanium: { enrollment_id: enrollment, version: 1, action, source_funnel: 'yt_python_base',
    ...chosen } };
}

function freeStart(source: string) {
  return {
    update_id: 8,
    message: { message_id: 13, text: '/start ' + source,
      from: { id: uid, first_name: 'Viewer' }, chat: { id: uid, type: 'private' } },
  } as BotApi.Update;
}

it('opens the free lesson through one survey message and copies it only after the subscription check', async () => {
  const { campaign, bot } = setup(OFFER_END - 86_400_000, false, true);
  const start = freeStart('yt_python_base');
  expect(campaign.accepts(start)).toBe(true);
  await campaign.handle(start, lessonAck('free_lesson_start'));
  expect(bot.sendMessage.mock.lastCall?.[2].reply_markup.inline_keyboard.map((row: { text: string }[]) => row[0].text))
    .toEqual(['Открыть бесплатный урок · 8 минут']);
  await campaign.handle(tap('free_lesson', 9), lessonAck('free_lesson'));
  await campaign.handle(tap('fl_segment.work', 10), lessonAck('fl_segment.work', { segment: 'work' }));
  expect(bot.editMessageText.mock.calls.map(([text, options]) => [text, options.message_id])).toEqual([
    [expect.stringContaining('1 из 2'), 14], [expect.stringContaining('2 из 2'), 14],
  ]);
  const answer = { segment: 'work', experience: 'tried' };
  await campaign.handle(tap('fl_experience.tried', 11), lessonAck('fl_experience.tried', answer));
  expect(bot.copyMessage).not.toHaveBeenCalled();
  expect(bot.sendMessage.mock.lastCall?.[2].reply_markup.inline_keyboard[1][0].text)
    .toBe('Проверить и открыть урок');
  bot.getChatMember.mockImplementation(async (chat, user) =>
    member(user === botId ? 'administrator' : chat === publicChannel ? 'member' : 'left', user)
  );
  await campaign.handle(tap('free_lesson_verify', 12), lessonAck('free_lesson_verify', answer));
  expect(bot.copyMessage).toHaveBeenCalledWith(uid, '-1002468', 37, expect.objectContaining({
    protect_content: true,
    caption: expect.stringContaining('один из первых уроков'),
    reply_markup: { inline_keyboard: [[joinKeyboard(lead)]] },
  }));
  expect(MontaniumRepository.prototype.lessonDelivered).toHaveBeenCalledWith(
    expect.objectContaining({ source: 'yt_python_base' }), '12', 'series', expect.any(Date), 84
  );
});

it('accepts site_free_lesson from the Montanium landing page and opens the free lesson welcome', async () => {
  const { campaign, bot } = setup(OFFER_END - 86_400_000, false, true);
  const start = freeStart('site_free_lesson');
  expect(campaign.accepts(start)).toBe(true);
  await campaign.handle(start, lessonAck('free_lesson_start', { source_funnel: 'site_free_lesson' }));
  expect(bot.sendMessage.mock.lastCall?.[2].reply_markup.inline_keyboard.map((row: { text: string }[]) => row[0].text))
    .toEqual(['Открыть бесплатный урок · 8 минут']);
});

it.each([
  ['free_lesson_1', 'pdf_drip'], ['send_free_lesson_existing', 'existing_broadcast'],
])('uses the same asset for %s and keeps it outside the new funnel', async (action, source) => {
  const { campaign, bot } = setup(OFFER_END - 90_000, false, true);
  await campaign.handle(tap(action), acknowledgement(action));
  expect(bot.getChatMember.mock.calls).toEqual([['-1001', uid]]);
  expect(bot.editMessageText).not.toHaveBeenCalled();
  expect(bot.copyMessage).toHaveBeenCalledWith(uid, '-1002468', 37, expect.objectContaining({ protect_content: true }));
  expect(MontaniumRepository.prototype.lessonDelivered).toHaveBeenCalledWith(
    expect.objectContaining({ source }), '42', 'ping', expect.any(Date), 84
  );
  expect(MontaniumRepository.prototype.anchor).not.toHaveBeenCalled();
});

it('gives existing leads the asset without activating another series', async () => {
  const { campaign, bot } = setup(OFFER_END - 90_000, false, true);
  jest.spyOn(MontaniumRepository.prototype, 'activeSeries').mockResolvedValue(true);
  await campaign.handle(freeStart('yt_python_base'), lessonAck('free_lesson_start'));
  expect(bot.sendMessage).not.toHaveBeenCalled();
  expect(bot.copyMessage).toHaveBeenCalledTimes(1);
  expect(MontaniumRepository.prototype.lessonDelivered).toHaveBeenCalledWith(
    expect.objectContaining({ source: 'yt_python_base' }), '8', 'none', expect.any(Date), 84
  );
});

it('gives a member the lesson without a sales button or scheduled follow-up', async () => {
  const { campaign, bot } = setup(OFFER_END - 90_000, false, true);
  bot.getChatMember.mockResolvedValueOnce(member('member'));
  await campaign.handle(freeStart('yt_python_base'), lessonAck('free_lesson_start'));
  expect(bot.copyMessage).toHaveBeenCalledWith(uid, '-1002468', 37, {
    caption: expect.stringContaining('ты уже в клубе'), protect_content: true,
  });
  expect(MontaniumRepository.prototype.lessonDelivered).toHaveBeenCalledWith(
    expect.anything(), '8', 'none', expect.any(Date), 84
  );
  expect(MontaniumRepository.prototype.stop).toHaveBeenCalledWith(uid, 'access');
});

it('switches to the January prices and keeps the school link private until verified', async () => {
  const { campaign, bot } = setup(JANUARY_START, false, true);
  const join = tap('join');
  await campaign.handle(join, lessonAck('join', { segment: 'school' }));
  const [first, second] = [bot.sendMessage.mock.lastCall, await campaign.handle(tap('join', 43),
    lessonAck('join', { segment: 'school', school_verified: true })).then(() => bot.sendMessage.mock.lastCall)];
  expect(first?.[1]).toContain('2290р');
  expect(first?.[1]).toContain('9990р');
  expect(first?.[1]).toContain('2500р');
  expect(first?.[1]).not.toContain('4900р');
  expect(JSON.stringify(first?.[2])).not.toContain('3900р');
  expect(JSON.stringify(second?.[2])).toContain('3900р');
});

it('recognizes only its valid CRM acknowledgment and uses a Telegram callback', () => {
  const ack = { montanium: { enrollment_id: enrollment, version: 10, action: 'join' } };
  expect(bridgeAcknowledgement(ack, 'join', enrollment)).toEqual(ack.montanium);
  expect(bridgeAcknowledgement(ack, 'materials', enrollment)).toBeNull();
  expect(joinKeyboard(lead, 'Вступить', 'broadcast_join.b2')).toEqual({
    text: 'Вступить',
    callback_data: `e:${enrollment}:broadcast_join.b2`,
  });
  expect(nameText('йоу, {{name}}! пример', null)).toBe('йоу! пример');
  expect(nameText('пример, {{name}}\n\nтекст', null)).toBe('пример\n\nтекст');
  for (const junk of ['.', '/', '1', '🔥', '\u200b', 'Я']) {
    expect(nameText('йоу, {{name}}! пример', junk)).toBe('йоу! пример');
  }
  expect(nameText('йоу, {{name}}!', ' Аня ')).toBe('йоу, Аня!');
  expect(priceText('4 990 ₽, 9 900 ₽, 14\u202f900 ₽, 900 ₽')).toBe('4900р, 9900р, 14900р, 900р');
});

it('gates PDF on both the materials button and direct start, then checks again on request', async () => {
  const { campaign, bot, stream } = setup();
  const request = tap('materials');
  expect(campaign.accepts(request)).toBe(true);
  await campaign.handle(request, acknowledgement('materials'));
  expect(stream.send).not.toHaveBeenCalled();
  expect(bot.getChatMember.mock.calls).toEqual([
    [publicChannel, botId],
    [publicChannel, uid],
  ]);
  expect(bot.sendMessage).toHaveBeenLastCalledWith(uid, expect.stringContaining('подпишись'), {
    reply_markup: {
      inline_keyboard: [
        [{ text: 'Подписаться на канал', url: 'https://t.me/montanium_demo' }],
        [{ text: 'Проверить и открыть материал', callback_data: `e:${enrollment}:verify_materials` }],
      ],
    },
  });
  await campaign.direct(uid, 'Viewer', enrollment);
  expect(stream.send).not.toHaveBeenCalled();
  expect(bot.sendMessage.mock.lastCall?.[2].reply_markup.inline_keyboard[1][0].callback_data).toBe(
    `e:${enrollment}:verify_direct`
  );
  bot.getChatMember.mockResolvedValueOnce(member('member'));
  await campaign.handle(tap('verify_direct'), acknowledgement('verify_direct'));
  expect(stream.send).toHaveBeenCalledTimes(1);
  expect(stream.send).toHaveBeenCalledWith(
    uid,
    enrollment,
    expect.objectContaining({ afterDocument: expect.any(Function) })
  );
});

it('sends the lesson only to a verified subscriber and anchors a short follow-up after delivery', async () => {
  const now = OFFER_END - 3 * 60 * 60_000;
  const { campaign, bot } = setup(now);
  const lesson = tap('free_lesson_1');
  expect(campaign.accepts(lesson)).toBe(true);
  await campaign.handle(lesson, null);
  expect(bot.getChatMember).not.toHaveBeenCalled();
  await campaign.handle(lesson, acknowledgement('free_lesson_1'));
  expect(bot.sendVideo).not.toHaveBeenCalled();
  expect(MontaniumRepository.prototype.anchor).not.toHaveBeenCalled();
  bot.getChatMember.mockResolvedValueOnce(member('member'));
  await campaign.handle(tap('verify_lesson_1'), acknowledgement('verify_lesson_1'));
  expect(bot.sendVideo).toHaveBeenCalledWith(
    uid,
    expect.any(fs.ReadStream),
    expect.objectContaining({ protect_content: true }),
    expect.objectContaining({ contentType: 'video/mp4' })
  );
  expect(MontaniumRepository.prototype.anchor).toHaveBeenCalledWith(
    expect.objectContaining({ uid, enrollment }),
    'lesson',
    new Date(now)
  );
});

it('withholds both free resources when the bot cannot check public-channel membership', async () => {
  const { campaign, bot, stream } = setup();
  bot.getChatMember.mockResolvedValueOnce(member('left', botId));
  await campaign.direct(uid, 'Viewer', enrollment);
  await campaign.handle(tap('free_lesson_1'), acknowledgement('free_lesson_1'));
  expect(bot.getChatMember).toHaveBeenCalledTimes(1);
  expect(stream.send).not.toHaveBeenCalled();
  expect(bot.sendVideo).not.toHaveBeenCalled();
  expect(bot.sendMessage).toHaveBeenCalledWith(
    uid,
    expect.stringContaining('не получилось проверить'),
    expect.any(Object)
  );
});

it('puts only the lesson button on D1 and EGD1 announcements and keeps marketing delivery paused independently', async () => {
  const { campaign, bot } = setup(OFFER_END - 60_000, false, true);
  await campaign['deliver']({ ...lead, touch: 'D1' });
  expect(bot.sendMessage.mock.lastCall?.[2].reply_markup.inline_keyboard).toEqual([
    [{ text: 'Урок из Montanium · 8 минут', callback_data: `e:${enrollment}:free_lesson_1` }],
  ]);
  await campaign['deliver']({ ...lead, touch: 'EGD1', course: true });
  expect(bot.sendMessage.mock.lastCall?.[2].reply_markup.inline_keyboard).toEqual([
    [{ text: 'Урок из Montanium · 8 минут', callback_data: `e:${enrollment}:eg_watch_sample` }],
  ]);
  const paused = setup(OFFER_END - 1_000, true);
  await paused.campaign.start();
  await paused.campaign.tick();
  await paused.campaign['deliver']({ ...lead, touch: 'L1' });
  expect(MontaniumRepository.prototype.recover).not.toHaveBeenCalled();
  expect(MontaniumRepository.prototype.due).not.toHaveBeenCalled();
  expect(paused.bot.sendMessage).not.toHaveBeenCalled();
  await paused.campaign.stop();
});

it('validates the canonical montanium-v10-copy.json bundle against MontaniumCopy rules', () => {
  const canonical = new MontaniumCopy(path.resolve(__dirname, '../../services/montanium-v10-copy.json'));
  expect(canonical.join).toMatch(/^3 месяца за 2290р\n\nнавсегда за 4900р, с 1 января за 9900р/);
  expect(canonical.touch('D2', 'work', 'Никита').text.length).toBeLessThanOrEqual(850);
  expect(canonical.touch('B2', 'uni', 'Никита').text.length).toBeLessThanOrEqual(850);
});

it('does not send if a Tribute purchase, channel membership, unknown status, or deadline excludes the person', async () => {
  const { campaign, bot } = setup();
  bot.getChatMember.mockResolvedValueOnce(member('member'));
  await campaign['deliver']({ ...lead, touch: 'D2' });
  expect(MontaniumRepository.prototype.stop).toHaveBeenCalledWith(uid, 'access');
  jest
    .mocked(TributeApi.prototype.subscribers)
    .mockResolvedValueOnce([
      { ...(await TributeApi.prototype.subscribers())[0], telegramUserId: uid },
    ]);
  await campaign['deliver']({ ...lead, touch: 'J1' });
  expect(MontaniumRepository.prototype.stop).toHaveBeenCalledTimes(2);
  bot.getChatMember.mockRejectedValueOnce(new Error('Telegram temporarily unavailable'));
  await campaign['deliver']({ ...lead, touch: 'D1' });
  expect(MontaniumRepository.prototype.defer).toHaveBeenCalled();
  const after = setup(OFFER_END);
  await after.campaign['deliver']({ ...lead, touch: 'D1' });
  expect(bot.sendMessage).not.toHaveBeenCalled();
  expect(bot.sendPhoto).not.toHaveBeenCalled();
  expect(after.bot.getChatMember).not.toHaveBeenCalled();
  expect(membershipStatus(member('administrator'), uid)).toBe('inside');
});

it('sends two photos with a caption and callback attached to the lessons photo', async () => {
  const { campaign, bot, copy } = setup();
  expect(copy.pdf('school')).toBe('C');
  expect(copy.pdf(null)).toBe('D');
  await campaign['deliver']({ ...lead, touch: 'D2' });
  expect(bot.sendPhoto.mock.calls).toEqual([
    [uid, expect.stringMatching(/reviews\.png$/)],
    [
      uid,
      expect.stringMatching(/lessons\.png$/),
      {
        caption: 'пример',
        reply_markup: { inline_keyboard: [[joinKeyboard(lead, 'Вступить')]] },
      },
    ],
  ]);
});

it('routes menu_sample to the verified free lesson without a second sale button', async () => {
  const { campaign, bot } = setup(OFFER_END - 60000, false, true);
  const event = tap('join');
  event.callback_query!.data = 'menu_sample';
  expect(campaign.accepts(event)).toBe(true);
  const outbound = campaign.prepare(event);
  expect(outbound.message?.text).toBe('/start free_lesson');
  await campaign.handle(outbound, lessonAck('free_lesson_start', { source_funnel: 'free_lesson' }));
  expect(bot.sendMessage.mock.lastCall?.[2].reply_markup.inline_keyboard).toEqual([
    [{ text: expect.any(String), callback_data: `e:${enrollment}:free_lesson` }],
  ]);
  expect(bot.copyMessage).not.toHaveBeenCalled();
  expect(setup().campaign.accepts(event)).toBe(false);
});

it('keeps the QA underage lesson gated and free of upsell and scheduled promotion', async () => {
  const { campaign, bot } = setup(OFFER_END - 60000, false, true);
  const answer = { segment: 'school', experience: 'zero', source_funnel: 'from_qa_under18' };
  await campaign.handle(tap('free_lesson'), lessonAck('free_lesson', answer));
  expect(bot.copyMessage).not.toHaveBeenCalled();
  bot.getChatMember.mockImplementation(async (chat, user) =>
    member(user === botId ? 'administrator' : chat === publicChannel ? 'member' : 'left', user));
  await campaign.handle(tap('free_lesson_verify'), lessonAck('free_lesson_verify', answer));
  expect(bot.copyMessage.mock.lastCall?.[3]).not.toHaveProperty('reply_markup');
  expect(MontaniumRepository.prototype.lessonDelivered).toHaveBeenCalledWith(
    expect.anything(), '42', 'none', expect.any(Date), 84);
});

it('reuses the main checkout from January when no separate link exists and avoids phantom modules', async () => {
  const { campaign, bot } = setup(JANUARY_START, false, true);
  Object.assign(campaign['freeLesson']!, { januaryPaymentUrl: '', januaryModuleUrl: '' });
  await campaign.handle(tap('join'), lessonAck('join'));
  const [, text, opts] = bot.sendMessage.mock.lastCall!;
  expect(text).toContain('2290р');
  expect(text).toContain('9990р');
  expect(text).not.toMatch(/4900р|2990р|2500р/);
  expect(opts.reply_markup.inline_keyboard).toEqual([
    [{ text: expect.any(String), url: PAYMENT_URL }],
    [{ text: 'Задать вопрос', callback_data: 'menu_question' }],
  ]);
});

it('keeps the trial, PDF and course followups distinct with no additional scheduled sends', () => {
  const { campaign } = setup(OFFER_END - 60000, false, true);
  const render = (touch: 'EG0' | 'FL2' | 'EGD5' | 'D2' | 'D3') =>
    campaign['scheduledCopy']({ ...lead, touch }, OFFER_END - 60000);
  expect(render('FL2').media).toBe(true);
  expect(render('FL2').text).toContain('8 минут');
  expect(render('EGD5').text).toContain('4 уровня');
  expect(render('EG0').text).toContain('после трёх видео');
  expect(render('D2').text).toBe('пример');
  expect(render('D3').text).toBe('пример');
});

it('preserves the QA restriction when CRM replies with the original free lesson attribution', async () => {
  const { campaign, bot } = setup(OFFER_END - 60000, false, true);
  await campaign.handle(freeStart('from_qa_under18'), lessonAck('free_lesson_start', { source_funnel: 'from_qa_under18' }));
  const event = tap('free_lesson');
  event.callback_query!.data = bot.sendMessage.mock.lastCall?.[2].reply_markup.inline_keyboard[0][0].callback_data;
  expect(event.callback_query!.data).toBe(`q:${enrollment}:free_lesson`);
  expect(campaign.accepts(event)).toBe(true);
  const outbound = campaign.prepare(event);
  expect(outbound.callback_query!.data).toBe(`e:${enrollment}:free_lesson`);
  bot.getChatMember.mockImplementation(async (chat, user) =>
    member(user === botId ? 'administrator' : chat === publicChannel ? 'member' : 'left', user));
  await campaign.handle(outbound, lessonAck('free_lesson', { segment: 'work', experience: 'zero' }), event);
  expect(bot.copyMessage).toHaveBeenCalledTimes(1);
  expect(bot.copyMessage.mock.lastCall?.[3]).not.toHaveProperty('reply_markup');
  expect(MontaniumRepository.prototype.lessonDelivered).toHaveBeenCalledWith(
    expect.objectContaining({ source: 'from_qa_under18' }), '42', 'none', expect.any(Date), 84);
  event.callback_query!.data = `q:${enrollment}:join`;
  expect(campaign.accepts(event)).toBe(false);
});

it('keeps the approved payment screen short and renders job overrides across the cutoff', () => {
  const { campaign } = setup(OFFER_END - 60000, false, true);
  const canonical = new MontaniumCopy(path.resolve(__dirname, '../../services/montanium-v10-copy.json'));
  Object.assign(campaign, { copy: canonical });
  expect(canonical.join.length).toBeLessThan(260);
  for (const touch of ['J2', 'D4', 'FL2', 'EGD5', 'EG0', 'FL1'] as const) {
    for (const now of [OFFER_END, JANUARY_START]) {
      const { text } = campaign['scheduledCopy']({ ...lead, touch }, now);
      expect(text).not.toMatch(/4900р|2990р|320р|4580р|5000р|декабре|\{\{/);
      if (touch === 'J2' || touch === 'D4') {
        expect(text).toContain('2290р');
        expect(text).toContain('9990р');
        expect(text).not.toContain('полгода');
      } else {
        expect(text).toBe(campaign['scheduledCopy']({ ...lead, touch }, OFFER_END - 1).text);
        expect(text).not.toMatch(/2290р|9900р|9990р/);
      }
    }
  }
  const comparison = campaign['scheduledCopy']({ ...lead, touch: 'J2' }, OFFER_END - 1).text;
  expect(comparison).toContain('320р');
  expect(comparison).toMatch(/с 1 января навсегда будет стоить 9900р$/);
  expect(campaign['scheduledButtons']({ ...lead, touch: 'J1' }, 'Оплата', OFFER_END - 1)).toEqual([
    [{ text: 'Оплата', url: PAYMENT_URL }],
    [{ text: 'Задать вопрос', callback_data: 'menu_question' }],
  ]);
});
