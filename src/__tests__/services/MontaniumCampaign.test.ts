import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import TelegramBot from 'node-telegram-bot-api';
import {
  bridgeAcknowledgement,
  joinKeyboard,
  MontaniumCampaign,
} from '../../services/MontaniumCampaign';
import { membershipStatus } from '../../services/PublicChannelGate';
import {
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
const member = (status: string, id = uid) => ({ status, user: { id } }) as TelegramBot.ChatMember;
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

function setup(now = OFFER_END - 60_000, deliveryPaused = false) {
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
  const bot = {
    getMe: jest.fn().mockResolvedValue({ id: botId, is_bot: true }),
    getChatMember: jest.fn(async (_chatId: string, userId: number) =>
      member(userId === botId ? 'administrator' : 'left', userId)
    ),
    sendPhoto: jest.fn().mockResolvedValue({ message_id: 1 }),
    sendMessage: jest.fn().mockResolvedValue({ message_id: 2 }),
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
    },
    () => now
  );
  const copy = new MontaniumCopy(path.join(photos, 'copy.json'));
  return { campaign, bot, copy, stream };
}

function tap(action: string) {
  return {
    update_id: 42,
    callback_query: {
      id: 'callback',
      from: { id: uid, first_name: 'Viewer' },
      data: `e:${enrollment}:${action}`,
      message: { chat: { id: uid, type: 'private' } },
    },
  } as TelegramBot.Update;
}

function acknowledgement(action: string) {
  return { montanium: { enrollment_id: enrollment, version: 10, action, segment: 'work' } };
}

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
        [{ text: 'Я подписался, проверить', callback_data: `e:${enrollment}:verify_materials` }],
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

it('puts the lesson button on D1 and keeps marketing delivery paused independently', async () => {
  const { campaign, bot } = setup();
  await campaign['deliver']({ ...lead, touch: 'D1' });
  expect(bot.sendMessage.mock.lastCall?.[2].reply_markup.inline_keyboard).toEqual([
    [{ text: 'Смотреть 1-й урок бесплатно', callback_data: `e:${enrollment}:free_lesson_1` }],
    [joinKeyboard(lead, 'Вступить')],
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
