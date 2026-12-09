import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import TelegramBot from 'node-telegram-bot-api';
import {
  bridgeAcknowledgement,
  joinKeyboard,
  membershipStatus,
  MontaniumCampaign,
} from '../../services/MontaniumCampaign';
import { MontaniumCopy, nameText, OFFER_END, PAYMENT_URL } from '../../services/MontaniumCopy';
import { MontaniumRepository } from '../../repositories/MontaniumRepository';
import { OldOfferRepository } from '../../repositories/OldOfferRepository';
import { StreamMaterials } from '../../services/StreamMaterials';
import { TributeApi } from '../../services/TributeApi';

const uid = 42;
const enrollment = '80aad202-dd1c-4a46-8897-adc4b955818e';
const lead = { uid, enrollment, segment: 'work' as const, name: null };
const member = (status: string) => ({ status, user: { id: uid } }) as TelegramBot.ChatMember;

beforeEach(() => {
  jest.restoreAllMocks();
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

function setup(now = OFFER_END - 60_000) {
  const photos = fs.mkdtempSync(path.join(os.tmpdir(), 'montanium-test-'));
  const reply = { text: 'пример, {{name}}', label: 'Вступить', media: true };
  const touches = Object.fromEntries(
    ['J1', 'J2', 'D1', 'D2', 'D3', 'D4', 'B1', 'B2', 'B2_work', 'B2_school'].map((id) => [
      id,
      reply,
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
  const bot = {
    getChatMember: jest.fn().mockResolvedValue(member('left')),
    sendPhoto: jest.fn().mockResolvedValue({ message_id: 1 }),
    sendMessage: jest.fn().mockResolvedValue({ message_id: 2 }),
  };
  const campaign = new MontaniumCampaign(
    bot as unknown as TelegramBot,
    {} as StreamMaterials,
    {
      links: [],
      tributeUrl: 'https://tribute.tg/api/v1/subscribers',
      tributeKey: 'fixture',
      channel: '-1001',
      images: photos,
      admins: [],
    },
    () => now
  );
  const copy = new MontaniumCopy(path.join(photos, 'copy.json'));
  fs.rmSync(photos, { recursive: true, force: true });
  return { campaign, bot, copy };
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
