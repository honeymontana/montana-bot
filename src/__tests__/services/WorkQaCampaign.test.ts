import type TelegramBot from 'node-telegram-bot-api';
import { WorkQaRepository } from '../../repositories/WorkQaRepository';
import { WorkQaCampaign, WorkQaStatus } from '../../services/WorkQaCampaign';

const uid = 42;
const now = Date.parse('2026-12-11T12:00:00+03:00');
const job = { uid, step: 0, entered: false };

function setup(excluded = new Set<number>()) {
  const repo = {
    recover: jest.fn().mockResolvedValue(undefined),
    due: jest.fn().mockResolvedValue([job]),
    defer: jest.fn().mockResolvedValue(undefined),
    close: jest.fn().mockResolvedValue(undefined),
    held: jest.fn().mockResolvedValue(true),
    enqueue: jest.fn().mockResolvedValue(true),
    reserve: jest.fn().mockResolvedValue(true),
    confirmed: jest.fn().mockResolvedValue(undefined),
    failed: jest.fn().mockResolvedValue(undefined),
  };
  const bot = {
    sendMessage: jest.fn().mockResolvedValue({ message_id: 501 }),
  };
  const status = jest.fn<Promise<WorkQaStatus | null>, [number]>().mockResolvedValue({
    eligible: true,
    qa: 'none',
  });
  const access = jest.fn<Promise<'inside' | 'outside' | 'unknown'>, [number]>()
    .mockResolvedValue('outside');
  const stop = jest.fn().mockResolvedValue(undefined);
  const campaign = new WorkQaCampaign({
    bot: bot as Pick<TelegramBot, 'sendMessage'>,
    repo: repo as unknown as WorkQaRepository,
    status,
    access,
    stop,
    excluded,
    now: () => now,
  });
  return { campaign, repo, bot, status, access, stop };
}

it('sends the configured opening and records the confirmed message ID', async () => {
  const { campaign, bot, repo } = setup();
  await campaign.tick();
  expect(bot.sendMessage).toHaveBeenCalledWith(
    uid,
    expect.stringMatching(/^бро, а ты вообще представляешь, чем тестировщик занимается/),
    expect.objectContaining({ reply_markup: { inline_keyboard: [[{
      text: 'Посмотреть рабочий день в QA', url: 'https://t.me/montanaitbot?start=qa_work_intro',
    }]] } })
  );
  expect(repo.confirmed).toHaveBeenCalledWith(job, new Date(now), new Date(now), 501);
});

it('holds Montanium after QA entry, never restarts QA pings, and releases after QA completes', async () => {
  const { campaign, bot, repo, status } = setup();
  status.mockResolvedValueOnce({ eligible: true, qa: 'active' });
  await campaign.tick();
  const afterRetry = new Date(now + 600_000);
  expect(repo.defer).toHaveBeenCalledWith(job, afterRetry, new Date(now));
  const entered = { ...job, entered: true };
  repo.due.mockResolvedValue([entered]);
  await campaign.tick();
  expect(repo.defer).toHaveBeenLastCalledWith(entered, afterRetry, new Date(now));
  status.mockResolvedValue({ eligible: true, qa: 'finished' });
  await campaign.tick();
  expect(repo.close).toHaveBeenCalledWith(entered, new Date(now), 'qa_finished');
  expect(bot.sendMessage).not.toHaveBeenCalled();
});

it('defers unknown CRM or membership and opts out confirmed existing Montanium members', async () => {
  const { campaign, bot, repo, status, access, stop } = setup();
  status.mockResolvedValueOnce(null);
  access.mockResolvedValueOnce('unknown').mockResolvedValueOnce('inside');
  await campaign.tick();
  await campaign.tick();
  await campaign.tick();
  expect(repo.defer).toHaveBeenCalledTimes(2);
  expect(stop).toHaveBeenCalledWith(uid, 'access');
  expect(repo.close).toHaveBeenCalledWith(job, new Date(now), 'access');
  expect(bot.sendMessage).not.toHaveBeenCalled();
});

it('does not queue or deliver to excluded administrators', async () => {
  const { campaign, bot, repo } = setup(new Set([uid]));
  expect(await campaign.enqueue(uid, 'enrollment', new Date(now))).toBe(false);
  expect(repo.enqueue).not.toHaveBeenCalled();
  await campaign.tick();
  expect(repo.close).toHaveBeenCalledWith(job, new Date(now), 'ineligible');
  expect(bot.sendMessage).not.toHaveBeenCalled();
});

it('records uncertainty after a Telegram transport error, then stops at confirmed 403', async () => {
  const { campaign, bot, repo, stop } = setup();
  bot.sendMessage
    .mockRejectedValueOnce(new Error('timeout'))
    .mockRejectedValueOnce({ response: { body: { error_code: 403 } } });
  await campaign.tick();
  expect(repo.failed).toHaveBeenCalledWith(job, new Date(now), new Date(now), 'uncertain');
  expect(stop).not.toHaveBeenCalled();
  await campaign.tick();
  expect(repo.failed).toHaveBeenLastCalledWith(job, new Date(now), new Date(now), 'unreachable');
  expect(stop).toHaveBeenCalledWith(uid, 'unreachable');
});
