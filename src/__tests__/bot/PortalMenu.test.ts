import type * as BotApi from 'node-telegram-bot-api';
import { MontanaBot } from '../../bot/MontanaBot';
import { visibleCommands } from '../../bot/PortalMenu';

it('keeps the command picker short and scopes administration to the owner', () => {
  expect(visibleCommands(true).map((c) => c.command)).toEqual([
    'start',
    'app',
    'status',
    'discord',
    'help',
  ]);
  expect(visibleCommands(false, true).map((c) => c.command)).toEqual([
    'start',
    'app',
    'status',
    'help',
    'admin',
  ]);
});

it('dispatches /app and /admin only in the correct private conversation', async () => {
  const handlers: [RegExp, (message: BotApi.Message) => Promise<void>][] = [];
  const sendMessage = jest.fn().mockResolvedValue({});
  const handleClubMenu = jest.fn().mockResolvedValue({});
  const helper = Object.assign(Object.create(MontanaBot.prototype), {
    bot: {
      on: jest.fn(),
      onText: (regex: RegExp, callback: (typeof handlers)[number][1]) =>
        handlers.push([regex, callback]),
      sendMessage,
    },
    handleClubMenu,
    handleSync: jest.fn().mockResolvedValue(undefined),
    handleSyncGroup: jest.fn().mockResolvedValue(undefined),
    isAdmin: (uid: number) => uid === 50,
  });
  helper.registerHandlers();
  async function send(text: string, id: number, group = false) {
    for (const [regex, handler] of handlers)
      if (regex.test(text))
        await handler({
          text,
          chat: { id: group ? -10 : id, type: group ? 'group' : 'private' },
          from: { id, is_bot: false, first_name: 'Test' },
          message_id: 1,
          date: 1,
        });
  }
  await send('/app', 55, true);
  await send('/application', 55);
  await send('/app@different_bot', 55);
  expect(handleClubMenu).not.toHaveBeenCalled();
  await send('/app@montana_helper_bot', 55);
  expect(handleClubMenu).toHaveBeenCalledWith(55, 55);
  await send('/admin', 55);
  await send('/admin', 50, true);
  expect(sendMessage).not.toHaveBeenCalled();
  await send('/admin', 50);
  expect(sendMessage).toHaveBeenCalledWith(50, expect.stringContaining('/listgroups'));
  await send('/syncgroup', 50);
  await send('/sync@another_bot', 50);
  await send('/syncgroupXYZ', 50);
  expect(helper.handleSyncGroup).toHaveBeenCalledTimes(1);
  expect(helper.handleSync).not.toHaveBeenCalled();
  await send('/sync@montana_helper_bot', 50);
  expect(helper.handleSync).toHaveBeenCalledTimes(1);
});
