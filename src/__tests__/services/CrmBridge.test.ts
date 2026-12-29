import TelegramBot, * as BotApi from 'node-telegram-bot-api';
import { AxiosInstance } from 'axios';
import { attachCrmBridge, CrmBridge } from '../../services/CrmBridge';

const URL = 'https://crm.example.test/api/v1/telegram/bot-1';

function startUpdate(text: string, chatType = 'private', updateId = 100): BotApi.Update {
  return {
    update_id: updateId,
    message: {
      message_id: 1,
      date: 0,
      text,
      chat: { id: 42, type: chatType as BotApi.Chat["type"] },
      from: { id: 42, is_bot: false, first_name: 'Nick' },
    },
  };
}

function callbackUpdate(data: string, updateId = 200): BotApi.Update {
  return {
    update_id: updateId,
    callback_query: {
      id: 'cb-1',
      chat_instance: 'ci',
      data,
      from: { id: 42, is_bot: false, first_name: 'Nick' },
    },
  };
}

function httpReturning(...statuses: Array<number | Error>): {
  http: AxiosInstance;
  post: jest.Mock;
} {
  const post = jest.fn();
  for (const status of statuses) {
    if (status instanceof Error) post.mockRejectedValueOnce(status);
    else post.mockResolvedValueOnce({ status });
  }
  return { http: { post } as unknown as AxiosInstance, post };
}

function bridge(http?: AxiosInstance): CrmBridge {
  return new CrmBridge(
    {
      url: URL,
      secret: 's3cret',
      startPrefixes: ['f_'],
      callbackPrefixes: ['e:'],
      attempts: 3,
      timeoutMs: 100,
    },
    http
  );
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

it('reads QA status with the Helper secret and defers on errors or invalid replies', async () => {
  const { http, post } = httpReturning();
  post.mockResolvedValueOnce({ status: 200, data: { eligible: true, qa: 'active' } });
  post.mockResolvedValueOnce({ status: 403, data: { eligible: true, qa: 'none' } });
  post.mockResolvedValueOnce({ status: 200, data: { eligible: true, qa: 'unexpected' } });
  const crm = bridge(http);
  expect(await crm.workQaStatus(42)).toEqual({ eligible: true, qa: 'active' });
  expect(post).toHaveBeenCalledWith(URL + '/montanium-qa-status', { telegram_id: 42 }, expect.objectContaining({
    headers: { 'X-Telegram-Bot-Api-Secret-Token': 's3cret' },
    maxRedirects: 0,
  }));
  expect(await crm.workQaStatus(42)).toBeNull();
  expect(await crm.workQaStatus(42)).toBeNull();
});

it('requires an authenticated, explicit promotion decision', async () => {
  const { http, post } = httpReturning();
  const crm = bridge(http);
  post.mockResolvedValueOnce({ status: 200, data: { stopped: true } });
  post.mockResolvedValueOnce({ status: 200, data: { stopped: false } });
  post.mockResolvedValueOnce({ status: 200, data: { stopped: 'false' } });
  post.mockResolvedValueOnce({ status: 403, data: { stopped: false } });
  expect(await crm.promotionsStopped(42)).toBe(true);
  expect(post).toHaveBeenCalledWith(URL + '/montanium-promotion-status', { telegram_id: 42 },
    expect.objectContaining({ headers: { 'X-Telegram-Bot-Api-Secret-Token': 's3cret' }, maxRedirects: 0 }));
  expect(await crm.promotionsStopped(42)).toBe(false);
  expect(await crm.promotionsStopped(42)).toBeNull();
  expect(await crm.promotionsStopped(42)).toBeNull();
});

describe('CrmBridge.matches', () => {
  const crm = bridge(httpReturning().http);

  it('takes funnel start links and CRM buttons', () => {
    expect(crm.matches(startUpdate('/start f_98a06de5-39c6-4f4f-9b50-fc8de7b8ffc8'))).toBe(true);
    expect(crm.matches(callbackUpdate('e:enrollment-1:interested'))).toBe(true);
  });

  it('leaves the bot its own commands, deep links and buttons', () => {
    for (const text of [
      '/start',
      '/start ref_123',
      '/start discord',
      '/status',
      'f_123',
      '/start f_1 extra',
    ]) {
      expect(crm.matches(startUpdate(text))).toBe(false);
    }
    for (const data of ['mc_menu', 'mc_link', 'discord_link', 'discord_unlink', '']) {
      expect(crm.matches(callbackUpdate(data))).toBe(false);
    }
  });

  it('ignores funnel links outside private chats', () => {
    expect(crm.matches(startUpdate('/start f_1', 'supergroup'))).toBe(false);
  });

  it('ignores updates without message or callback', () => {
    expect(crm.matches({ update_id: 1 } as BotApi.Update)).toBe(false);
  });
});

describe('CrmBridge.fromSettings', () => {
  it('can enable an exact source without taking similarly named start links', () => {
    const crm = CrmBridge.fromSettings(
      { url: URL, secret: 'x', startPrefixes: '', callbackPrefixes: '' },
      ['from_qa_under18']
    );
    expect(crm?.matches(startUpdate('/start from_qa_under18'))).toBe(true);
    expect(crm?.matches(startUpdate('/start from_qa_under18_other'))).toBe(false);
    expect(crm?.matches(startUpdate('/start from_qa_under18', 'supergroup'))).toBe(false);
  });

  it('stays disabled without url or secret', () => {
    expect(
      CrmBridge.fromSettings({ url: '', secret: 'x', startPrefixes: 'f_', callbackPrefixes: 'e:' })
    ).toBeNull();
    expect(
      CrmBridge.fromSettings({ url: URL, secret: '', startPrefixes: 'f_', callbackPrefixes: 'e:' })
    ).toBeNull();
  });

  it('never treats an empty prefix as match-everything', () => {
    const crm = CrmBridge.fromSettings({
      url: URL,
      secret: 'x',
      startPrefixes: ' , ',
      callbackPrefixes: 'e:',
    });
    expect(crm).not.toBeNull();
    expect(crm!.matches(startUpdate('/start anything'))).toBe(false);
    expect(crm!.matches(callbackUpdate('mc_menu'))).toBe(false);
  });

  it('refuses plain http', () => {
    expect(() =>
      CrmBridge.fromSettings({
        url: 'http://crm.example.test/x',
        secret: 'x',
        startPrefixes: 'f_',
        callbackPrefixes: '',
      })
    ).toThrow('https');
  });
});

it('does not show the generic start fallback when the local QA welcome has already been handled', async () => {
  const { http, post } = httpReturning(403);
  const crm = new CrmBridge(
    {
      url: URL,
      secret: 'x',
      startPrefixes: [],
      startParameters: ['from_qa_under18'],
      callbackPrefixes: [],
    },
    http
  );
  const original = jest.fn();
  const bot = { processUpdate: original, answerCallbackQuery: jest.fn() };
  const handleHere = jest.fn(() => true);
  attachCrmBridge(bot, crm, handleHere);
  const update = startUpdate('/start from_qa_under18');
  bot.processUpdate(update);
  expect(handleHere).toHaveBeenCalledWith(update);
  await flush();
  expect(post).toHaveBeenCalledTimes(1);
  expect(original).not.toHaveBeenCalled();
});

describe('CrmBridge.forward', () => {
  it('posts the raw update with the shared secret', async () => {
    const { http, post } = httpReturning(200);
    const update = startUpdate('/start f_1');
    await expect(bridge(http).forward(update)).resolves.toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
    const [url, body, options] = post.mock.calls[0];
    expect(url).toBe(URL);
    expect(body).toBe(update);
    expect(options.headers['X-Telegram-Bot-Api-Secret-Token']).toBe('s3cret');
    expect(options.maxRedirects).toBe(0);
  });

  it('does not retry a rejected secret', async () => {
    const { http, post } = httpReturning(403, 200);
    await expect(bridge(http).forward(startUpdate('/start f_1'))).resolves.toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('retries server errors and network failures', async () => {
    const { http, post } = httpReturning(502, new Error('ECONNRESET'), 200);
    await expect(bridge(http).forward(startUpdate('/start f_1'))).resolves.toBe(true);
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('gives up after the last attempt', async () => {
    const { http, post } = httpReturning(500, 500, 500);
    await expect(bridge(http).forward(startUpdate('/start f_1'))).resolves.toBe(false);
    expect(post).toHaveBeenCalledTimes(3);
  });
});

describe('attachCrmBridge', () => {
  function fakeBot() {
    const original = jest.fn();
    const answerCallbackQuery = jest.fn().mockResolvedValue(true);
    const bot = { processUpdate: original, answerCallbackQuery } as unknown as TelegramBot;
    return { bot, original, answerCallbackQuery };
  }

  it('passes ordinary updates to the bot synchronously', () => {
    const { bot, original } = fakeBot();
    const { http, post } = httpReturning();
    attachCrmBridge(bot, bridge(http));
    const update = startUpdate('/status');
    bot.processUpdate(update);
    expect(original).toHaveBeenCalledWith(update);
    expect(post).not.toHaveBeenCalled();
  });

  it('hands funnel updates to the CRM only', async () => {
    const { bot, original } = fakeBot();
    const { http, post } = httpReturning(200);
    attachCrmBridge(bot, bridge(http));
    bot.processUpdate(startUpdate('/start f_1'));
    await flush();
    expect(post).toHaveBeenCalledTimes(1);
    expect(original).not.toHaveBeenCalled();
  });

  it('falls back to the regular welcome when the CRM is unavailable', async () => {
    const { bot, original } = fakeBot();
    const { http } = httpReturning(403);
    attachCrmBridge(bot, bridge(http));
    const update = startUpdate('/start f_1');
    bot.processUpdate(update);
    await flush();
    await flush();
    expect(original).toHaveBeenCalledWith(update);
  });

  it('answers a CRM button itself when the CRM is unavailable', async () => {
    const { bot, original, answerCallbackQuery } = fakeBot();
    const { http } = httpReturning(403);
    attachCrmBridge(bot, bridge(http));
    bot.processUpdate(callbackUpdate('e:enrollment-1:interested'));
    await flush();
    await flush();
    expect(original).not.toHaveBeenCalled();
    expect(answerCallbackQuery).toHaveBeenCalledWith(
      'cb-1',
      expect.objectContaining({ text: expect.any(String) })
    );
  });

  it('forwards private non-command user messages to CRM Inbox while skipping commands and local prompts', async () => {
    const { isForwardablePrivateMessage } = await import('../../services/CrmBridge');
    const { bot, original } = fakeBot();
    const { http, post } = httpReturning(200);
    const pendingNickname = new Set<number>();
    attachCrmBridge(
      bot,
      bridge(http),
      undefined,
      undefined,
      (u) => isForwardablePrivateMessage(u) && !pendingNickname.has(u.message!.from!.id)
    );

    const question = startUpdate('Подскажи, можно оплатить зарубежной картой?', 'private', 301);
    bot.processUpdate(question);
    await flush();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).toBe(question);
    expect(original).toHaveBeenCalledWith(question);

    // Commands and group chats must never be forwarded as inbox replies
    bot.processUpdate(startUpdate('/minecraft', 'private', 302));
    bot.processUpdate(startUpdate('привет', 'supergroup', 303));
    pendingNickname.add(42);
    bot.processUpdate(startUpdate('Notch_42', 'private', 304));
    await flush();
    expect(post).toHaveBeenCalledTimes(1);
  });
});

it('reports the audience to the authenticated helper endpoint without redirects', async () => {
  const { http, post } = httpReturning();
  post.mockResolvedValueOnce({ status: 200, data: { ok: true } }).mockRejectedValueOnce(new Error());
  const snapshot = { chat_id: -501, members: [1, 2], grants: [3], products: [5], observed_at: 1700000000 };
  const crm = bridge(http);
  expect(await crm.reportAudience(snapshot)).toBe(true);
  expect(post).toHaveBeenCalledWith(URL + '/montanium-audience', snapshot, expect.objectContaining({
    maxRedirects: 0, headers: expect.objectContaining({ 'X-Telegram-Bot-Api-Secret-Token': 's3cret' }),
  }));
  expect(await crm.reportAudience(snapshot)).toBe(false);
});
