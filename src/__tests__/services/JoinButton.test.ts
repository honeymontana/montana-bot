import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import TelegramBot from 'node-telegram-bot-api';
import { JoinButton, JOIN_BUTTON_TEXT, JOIN_DEFAULT_TEXT } from '../../services/JoinButton';

const URL = 'https://t.me/tribute/app?startapp=sWi7';

function fakeBot() {
  const sendMessage = jest.fn().mockResolvedValue({ message_id: 1 });
  return { bot: { sendMessage } as unknown as TelegramBot, sendMessage };
}

describe('JoinButton', () => {
  it('recognises only the CRM join button', () => {
    const join = new JoinButton(fakeBot().bot, { event: 'join', textFile: '', url: URL });
    expect(join.isRequest('e:enrollment-1:join')).toBe(true);
    expect(join.isRequest('e:enrollment-1:materials')).toBe(false);
    expect(join.isRequest('e::join')).toBe(false);
    expect(join.isRequest('join')).toBe(false);
    expect(join.isRequest(undefined)).toBe(false);
    expect(
      new JoinButton(fakeBot().bot, { event: '', textFile: '', url: URL }).isRequest('e:x:')
    ).toBe(false);
  });

  it('sends the payment link with the text from the file, read on every tap', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'join-'));
    const file = path.join(dir, 'join.txt');
    fs.writeFileSync(file, 'тарифы внутри\n');
    const { bot, sendMessage } = fakeBot();
    let clock = 0;
    const join = new JoinButton(bot, { event: 'join', textFile: file, url: URL }, () => clock);

    await expect(join.send(42)).resolves.toBe(true);
    const [chatId, text, options] = sendMessage.mock.calls[0];
    expect(chatId).toBe(42);
    expect(text).toBe('тарифы внутри');
    expect(options.reply_markup.inline_keyboard).toEqual([[{ text: JOIN_BUTTON_TEXT, url: URL }]]);

    fs.writeFileSync(file, 'новый текст');
    clock += 6_000;
    await join.send(42);
    expect(sendMessage.mock.calls[1][1]).toBe('новый текст');
  });

  it('uses the January tariff instead of the legacy local offer after the cutoff', async () => {
    const { bot, sendMessage } = fakeBot();
    const join = new JoinButton(
      bot,
      { event: 'join', textFile: '', url: URL },
      () => Date.parse('2027-01-02T00:00:00+03:00')
    );
    await join.send(42);
    expect(sendMessage.mock.calls[0][1]).toBe('3 месяца за 2290р\n\nнавсегда за 9990р');
  });

  it('ignores a double tap and falls back to the default text', async () => {
    const { bot, sendMessage } = fakeBot();
    let clock = 0;
    const join = new JoinButton(
      bot,
      { event: 'join', textFile: '/nope/join.txt', url: URL },
      () => clock
    );
    await join.send(42);
    clock += 1_000;
    await expect(join.send(42)).resolves.toBe(false);
    await expect(join.send(7)).resolves.toBe(true);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[0][1]).toBe(JOIN_DEFAULT_TEXT);
  });
});
