import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import TelegramBot, * as BotApi from 'node-telegram-bot-api';
import { AxiosInstance } from 'axios';
import { StreamMaterials, StreamMaterialsSettings } from '../../services/StreamMaterials';
import { attachCrmBridge, CrmBridge } from '../../services/CrmBridge';

function files(): { dir: string; settings: StreamMaterialsSettings } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'materials-'));
  fs.writeFileSync(path.join(dir, 'tasks.pdf'), '%PDF-1.4 test');
  fs.writeFileSync(path.join(dir, 'reply.txt'), 'вот твои материалы со стрима\n');
  return {
    dir,
    settings: {
      file: path.join(dir, 'tasks.pdf'),
      replyFile: path.join(dir, 'reply.txt'),
      fileName: 'Задачи.pdf',
      event: 'materials',
      startPayload: 'materials',
      joinUrl: 'https://t.me/tribute/app?startapp=sWi7',
      joinEvent: 'join',
    },
  };
}

function fakeBot() {
  const sendDocument = jest
    .fn()
    .mockResolvedValue({ message_id: 5, document: { file_id: 'FILE-1' } });
  const sendMessage = jest.fn().mockResolvedValue({ message_id: 6 });
  return {
    bot: { sendDocument, sendMessage } as unknown as TelegramBot,
    sendDocument,
    sendMessage,
  };
}

describe('StreamMaterials', () => {
  it('recognises only the CRM materials button and the deep link', () => {
    const { settings } = files();
    const materials = new StreamMaterials(fakeBot().bot, settings);
    expect(materials.isRequestButton('e:enrollment-1:materials')).toBe(true);
    expect(materials.isRequestButton('e:enrollment-1:interested')).toBe(false);
    expect(materials.isRequestButton('e::materials')).toBe(false);
    expect(materials.isRequestButton('mc_menu')).toBe(false);
    expect(materials.isRequestButton(undefined)).toBe(false);
    expect(materials.isRequestStart('materials')).toBe(true);
    expect(materials.isRequestStart('f_123')).toBe(false);
  });

  it('stays off when a file is missing', () => {
    const { settings } = files();
    expect(
      StreamMaterials.fromSettings(fakeBot().bot, { ...settings, file: '/nope.pdf' })
    ).toBeNull();
    expect(StreamMaterials.fromSettings(fakeBot().bot, { ...settings, file: '' })).toBeNull();
    expect(StreamMaterials.fromSettings(fakeBot().bot, settings)).not.toBeNull();
  });

  it('sends the PDF, then the offer as a reply to it, and reuses the uploaded file', async () => {
    const { settings } = files();
    const { bot, sendDocument, sendMessage } = fakeBot();
    let clock = 0;
    const materials = new StreamMaterials(bot, settings, () => clock);

    await expect(materials.send(42)).resolves.toBe(true);
    expect(sendDocument.mock.calls[0][0]).toBe(42);
    expect(sendDocument.mock.calls[0][3]).toEqual({
      filename: 'Задачи.pdf',
      contentType: 'application/pdf',
    });
    const [chatId, text, options] = sendMessage.mock.calls[0];
    expect(chatId).toBe(42);
    expect(text).toBe('вот твои материалы со стрима');
    expect(options.reply_parameters).toEqual({ message_id: 5 });
    expect(options.reply_markup.inline_keyboard[0][0]).toEqual({
      text: 'Вступить в Montanium',
      url: 'https://t.me/tribute/app?startapp=sWi7',
    });

    clock += 61_000;
    await materials.send(7);
    expect(sendDocument.mock.calls[1][1]).toBe('FILE-1');
  });

  it('makes the offer button a counted CRM button of the same enrollment', async () => {
    const { settings } = files();
    const enrollment = '59f68be5-5c44-4a24-ad5c-77aaeefe98c3';
    let clock = 0;
    const { bot, sendMessage } = fakeBot();
    const materials = new StreamMaterials(bot, settings, () => clock);
    expect(materials.enrollmentOf(`e:${enrollment}:materials`)).toBe(enrollment);
    expect(materials.enrollmentOf('e:not-a-uuid:materials')).toBeNull();
    expect(materials.enrollmentOf(`e:${enrollment}:join`)).toBeNull();

    await materials.send(42, enrollment);
    expect(sendMessage.mock.calls[0][2].reply_markup.inline_keyboard).toEqual([
      [{ text: 'Вступить в Montanium', callback_data: `e:${enrollment}:join` }],
    ]);
    expect(Buffer.byteLength(`e:${enrollment}:join`)).toBeLessThanOrEqual(64);

    // Deep link (no enrollment), a malformed id, or no join event: a plain link.
    for (const [id, extra] of [
      [null, {}],
      ['x:y', {}],
      [enrollment, { joinEvent: '' }],
    ] as const) {
      clock += 61_000;
      const other = new StreamMaterials(bot, { ...settings, ...extra }, () => clock);
      await other.send(42, id);
      expect(sendMessage.mock.calls.at(-1)[2].reply_markup.inline_keyboard).toEqual([
        [{ text: 'Вступить в Montanium', url: 'https://t.me/tribute/app?startapp=sWi7' }],
      ]);
    }
  });

  it('ignores a repeated tap within a minute', async () => {
    const { settings } = files();
    const { bot, sendDocument } = fakeBot();
    let clock = 0;
    const materials = new StreamMaterials(bot, settings, () => clock);
    await materials.send(42);
    clock += 10_000;
    await expect(materials.send(42)).resolves.toBe(false);
    clock += 60_000;
    await expect(materials.send(42)).resolves.toBe(true);
    expect(sendDocument).toHaveBeenCalledTimes(2);
  });
});

describe('attachCrmBridge local hook', () => {
  it('runs for CRM updates even when the CRM rejects them, and never for the bot', async () => {
    const original = jest.fn();
    const bot = {
      processUpdate: original,
      answerCallbackQuery: jest.fn(),
    } as unknown as TelegramBot;
    const post = jest.fn().mockResolvedValue({ status: 403 });
    const bridge = new CrmBridge(
      {
        url: 'https://crm.example.test/x',
        secret: 's',
        startPrefixes: ['f_'],
        callbackPrefixes: ['e:'],
        attempts: 1,
      },
      { post } as unknown as AxiosInstance
    );
    const hook = jest.fn();
    attachCrmBridge(bot, bridge, hook);

    const button = {
      update_id: 1,
      callback_query: {
        id: 'cb',
        chat_instance: 'c',
        data: 'e:x:materials',
        from: { id: 42, is_bot: false, first_name: 'N' },
      },
    } as BotApi.Update;
    bot.processUpdate(button);
    bot.processUpdate({
      update_id: 2,
      callback_query: { ...button.callback_query!, data: 'mc_menu' },
    } as BotApi.Update);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith(button);
    expect(original).toHaveBeenCalledTimes(1);
  });

  it('shows no error when the CRM is down but the bot answered the button itself', async () => {
    const answerCallbackQuery = jest.fn().mockResolvedValue(true);
    const bot = { processUpdate: jest.fn(), answerCallbackQuery } as unknown as TelegramBot;
    const bridge = new CrmBridge(
      {
        url: 'https://crm.example.test/x',
        secret: 's',
        startPrefixes: ['f_'],
        callbackPrefixes: ['e:'],
        attempts: 1,
      },
      { post: jest.fn().mockResolvedValue({ status: 502 }) } as unknown as AxiosInstance
    );
    attachCrmBridge(bot, bridge, (update) => update.callback_query?.data === 'e:x:join');
    const query = {
      id: 'cb',
      chat_instance: 'c',
      from: { id: 42, is_bot: false, first_name: 'N' },
    };
    bot.processUpdate({ update_id: 1, callback_query: { ...query, data: 'e:x:join' } });
    bot.processUpdate({ update_id: 2, callback_query: { ...query, id: 'cb2', data: 'e:x:other' } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(answerCallbackQuery).toHaveBeenCalledWith('cb', {});
    expect(answerCallbackQuery).toHaveBeenCalledWith('cb2', {
      text: 'Не получилось открыть, попробуйте через минуту',
    });
  });
});
