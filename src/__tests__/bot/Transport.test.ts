import { Readable } from 'node:stream';
import TelegramBot from 'node-telegram-bot-api';
import { MontanaBot } from '../../bot/MontanaBot';
import { attachCrmBridge, CrmBridge } from '../../services/CrmBridge';
import { memberButtons, visibleCommands } from '../../bot/PortalMenu';

it('routes Telegram text updates for the free lesson and the portal independently', () => {
  const bot = new TelegramBot('test', { polling: false });
  const handleStart = jest.fn().mockResolvedValue(undefined);
  const handleClubMenu = jest.fn().mockResolvedValue(undefined);
  const helper = Object.assign(Object.create(MontanaBot.prototype), {
    bot,
    handleStart,
    handleClubMenu,
  });
  helper.registerHandlers();
  const message = {
    from: { id: 45, is_bot: false, first_name: 'Member' },
    chat: { id: 45, type: 'private' as const },
    message_id: 7,
    date: 1,
  };
  bot.processUpdate({ update_id: 1, message: { ...message, text: '/start free_lesson' } });
  bot.processUpdate({ update_id: 2, message: { ...message, text: '/app' } });
  expect(handleStart).toHaveBeenCalledTimes(1);
  expect(handleStart).toHaveBeenCalledWith(expect.objectContaining(message), 'free_lesson');
  expect(handleClubMenu).toHaveBeenCalledTimes(1);
  expect(handleClubMenu).toHaveBeenCalledWith(45, 45);
});

it('preserves queued updates across startup and separates CRM traffic from the member menu', async () => {
  const updates = ['/start free_lesson', '/start app', '/help'].map((text, i) => ({
    update_id: i + 1,
    message: {
      date: 1,
      message_id: i + 1,
      text,
      from: { id: 45, is_bot: false, first_name: 'Member' },
      chat: { id: 45, type: 'private' },
    },
  }));
  const transport = jest.fn(async () => Response.json({ ok: true, result: updates }));
  const bot = new TelegramBot('test', {
    polling: { autoStart: false, interval: 60000 },
    request: { fetch: transport },
  });
  const crm = new CrmBridge({
    url: 'https://test.invalid',
    secret: 'test',
    startPrefixes: [],
    startParameters: ['free_lesson'],
    callbackPrefixes: [],
  });
  const forwarded = jest.spyOn(crm, 'forward').mockResolvedValue(true);
  attachCrmBridge(bot, crm);
  const local: string[] = [];
  const ready = new Promise<void>((resolve) => {
    bot.on('message', (message) => {
      local.push(message.text || '');
      if (message.text === '/help') resolve();
    });
  });
  expect(transport).not.toHaveBeenCalled();
  try {
    await bot.startPolling();
    await ready;
    expect(bot.isPolling()).toBe(true);
    expect(forwarded).toHaveBeenCalledTimes(1);
    expect(forwarded).toHaveBeenCalledWith(updates[0]);
    expect(local).toEqual(['/start app', '/help']);
  } finally {
    await bot.stopPolling({ cancel: true });
  }
  expect(bot.isPolling()).toBe(false);
});

it('serializes menu scopes, Web Apps, documents, videos, replies and Telegram errors', async () => {
  const requests = new Map<string, FormData | URLSearchParams>();
  const bot = new TelegramBot('test', {
    polling: false,
    request: {
      fetch: async (url, init) => {
        const method = String(url).split('/').pop()!;
        const body = init?.body;
        if (!body) throw new Error('Empty request');
        requests.set(method, body instanceof FormData ? body : new URLSearchParams(String(body)));
        if (method === 'getChatMember')
          return Response.json(
            { ok: false, error_code: 403, description: 'Forbidden' },
            { status: 403 }
          );
        return Response.json({ ok: true, result: { message_id: 7 } });
      },
    },
  });
  const scope = { type: 'chat' as const, chat_id: 10 };
  await bot.setMyCommands(visibleCommands(true, true), { scope });
  const commands = requests.get('setMyCommands')!;
  expect(JSON.parse(String(commands.get('scope')))).toEqual(scope);
  expect(JSON.parse(String(commands.get('commands')))).toContainEqual(
    expect.objectContaining({ command: 'admin' })
  );
  const buttons = memberButtons({ discord: true, minecraft: false, materials: true });
  await bot.sendMessage(10, 'Club', {
    reply_parameters: { message_id: 7 },
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: buttons },
  });
  const msg = requests.get('sendMessage')!;
  expect(JSON.parse(String(msg.get('reply_markup')))).toEqual({ inline_keyboard: buttons });
  expect(JSON.parse(String(msg.get('reply_parameters')))).toEqual({ message_id: 7 });
  expect(JSON.parse(String(msg.get('link_preview_options')))).toEqual({ is_disabled: true });
  await bot.sendVideo(
    10,
    Readable.from([Buffer.from('video')]),
    { protect_content: true },
    { filename: 'lesson.mp4', contentType: 'video/mp4' }
  );
  const video = requests.get('sendVideo')!;
  expect(video.get('protect_content')).toBe('true');
  expect(video.get('video')).toMatchObject({ name: 'lesson.mp4', size: 5, type: 'video/mp4' });
  await bot.sendDocument(
    10,
    Readable.from([Buffer.from('text')]),
    {},
    { filename: 'tasks.pdf', contentType: 'application/pdf' }
  );
  expect(requests.get('sendDocument')!.get('document')).toMatchObject({
    name: 'tasks.pdf',
    size: 4,
  });
  await bot.sendVideo(10, 'cached-video');
  expect(requests.get('sendVideo')!.get('video')).toBe('cached-video');
  await expect(bot.getChatMember(-100, 10)).rejects.toMatchObject({
    response: { body: { error_code: 403, description: 'Forbidden' } },
  });
});
