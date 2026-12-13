import TelegramBot from 'node-telegram-bot-api';
import { MontanaBot } from '../../bot/MontanaBot';
import { config } from '../../config';

function message(text: string): TelegramBot.Message {
  return {
    message_id: 1,
    date: 0,
    text,
    chat: { id: 42, type: 'private' },
    from: { id: 42, is_bot: false, first_name: 'Nick' },
  };
}

function setup(isInMainGroup = false) {
  const sendMessage = jest.fn().mockResolvedValue(undefined);
  const checkMainGroupMembership = jest.fn().mockResolvedValue({ isInMainGroup });
  const opt = jest.fn().mockResolvedValue(undefined);
  const helper = Object.assign(Object.create(MontanaBot.prototype), {
    bot: { sendMessage },
    userRepo: { create: jest.fn().mockResolvedValue(undefined) },
    membershipService: { checkMainGroupMembership },
    campaign: { opt },
  }) as { handleStart(msg: TelegramBot.Message, param?: string): Promise<void> };
  return { helper, sendMessage, opt };
}

beforeEach(() => {
  jest.useFakeTimers().setSystemTime(new Date('2026-12-09T15:00:00Z'));
});

afterEach(() => {
  jest.useRealTimers();
});

it('gives a QA visitor a club introduction and the configured Montanium link', async () => {
  const { helper, sendMessage, opt } = setup();
  await helper.handleStart(message('/start from_qa_under18'), 'from_qa_under18');
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(sendMessage).toHaveBeenCalledWith(42, expect.stringContaining('Йоу, это Монтана!'), {
    reply_markup: {
      inline_keyboard: [
        [{ text: 'Посмотреть условия вступления', url: config.telegram.subscriptionUrl }],
      ],
    },
  });
  expect(opt).not.toHaveBeenCalled();
});

it('welcomes an existing member without asking them to buy access', async () => {
  const { helper, sendMessage } = setup(true);
  await helper.handleStart(message('/start from_qa_under18'), 'from_qa_under18');
  expect(sendMessage).toHaveBeenCalledWith(
    42,
    expect.stringContaining('У тебя уже есть доступ к Montanium'),
    undefined
  );
});

it('keeps the ordinary start menu and campaign handling available', async () => {
  const { helper, sendMessage, opt } = setup();
  await helper.handleStart(message('/start'));
  expect(sendMessage.mock.calls[0]?.[1]).toContain('Это бот Honey Montana');
  expect(sendMessage.mock.calls[0]?.[1]).toContain('Выбери, что тебе нужно');
  expect(opt).toHaveBeenCalledWith(42, false);
});
