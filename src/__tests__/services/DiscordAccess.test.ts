import { DiscordService } from '../../services/DiscordService';
import { discordMenu } from '../../bot/DiscordMenu';
import { config } from '../../config';
import { MontanaBot } from '../../bot/MontanaBot';

jest.mock('../../database/connection');
jest.mock('../../repositories/DiscordRepository');
jest.mock('../../repositories/UserRepository');
jest.mock('discord.js', () => ({
  Client: jest.fn().mockImplementation(() => ({ on: jest.fn() })),
  GatewayIntentBits: {},
  Partials: {},
}));

function setup() {
  const bot = {
    sendMessage: jest.fn().mockResolvedValue({}),
    getChatMember: jest.fn().mockResolvedValue({ status: 'member' }),
  };
  const svc = new DiscordService(bot as any);
  const links = (svc as any).discordRepo;
  const users = (svc as any).userRepo;
  const user = { id: '123456789101112131', username: 'student' };
  jest.spyOn(svc, 'isReady').mockReturnValue(true);
  jest.spyOn(svc, 'getMember').mockResolvedValue({ roles: { cache: new Map() } } as any);
  jest.spyOn(svc, 'addRole').mockResolvedValue(true);
  config.discord.guildId = '123';
  config.discord.memberRoleId = '321';
  config.discord.enabled = true;
  const menu = (action?: string) => discordMenu(bot as any, svc, links, 7, action);
  return { bot, svc, links, users, user, menu };
}
describe('Montanium Discord access', () => {
  afterEach(() => jest.restoreAllMocks());
  it('reuses a code, keeps it after a failed write, and serializes redemption', async () => {
    const { svc, links, users, user } = setup();
    const { code } = svc.issueVerificationCode(7, 7);
    expect(svc.issueVerificationCode(7, 7).code).toBe(code);
    links.upsert.mockRejectedValueOnce(new Error('db'));
    expect((await svc.completeVerification(code, user)).ok).toBe(false);
    expect(svc.addRole).not.toHaveBeenCalled();
    expect(users.ensureDiscordUser).toHaveBeenCalledWith(7);
    expect(users.ensureDiscordUser.mock.invocationCallOrder[0]).toBeLessThan(
      links.upsert.mock.invocationCallOrder[0]
    );
    const results = await Promise.all([
      svc.completeVerification(code, user),
      svc.completeVerification(code, user),
    ]);
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    expect(svc.addRole).toHaveBeenCalledTimes(1);
    expect((await svc.completeVerification(code, user)).ok).toBe(false);
  });
  it('keeps the existing link until the owner confirms disconnect', async () => {
    const { svc, links, user, menu } = setup();
    links.findByTelegramId.mockResolvedValue({ discord_id: 'another' });
    const { code } = svc.issueVerificationCode(7, 7);
    expect((await svc.completeVerification(code, user)).ok).toBe(false);
    await menu('unlink');
    await menu('unlink:stale');
    expect(links.deleteByTelegramId).not.toHaveBeenCalled();
    expect(links.upsert).not.toHaveBeenCalled();
  });
  it('confirms the Discord button with the same Telegram account only', async () => {
    const { svc, user, links } = setup();
    const editReply = jest.fn().mockResolvedValue({});
    await (svc as any).handleInteraction({
      guildId: '123',
      user,
      isButton: () => true,
      isChatInputCommand: () => false,
      customId: 'montanium:connect',
      deferReply: jest.fn(),
      editReply,
    });
    const url = editReply.mock.calls[0][0].components[0].components[0].url;
    const token = new URL(url).searchParams.get('start')!.slice(3);
    const proposal = svc.prepareConfirmation(7, token)!;
    expect(proposal.username).toBe(user.username);
    expect(svc.prepareConfirmation(8, token)).toBeUndefined();
    expect((await svc.confirm(8, proposal.key)).ok).toBe(false);
    expect((await svc.confirm(7, proposal.key)).ok).toBe(true);
    expect((await svc.confirm(7, proposal.key)).ok).toBe(false);
    expect(links.upsert).toHaveBeenCalledTimes(1);
  });
  it('does not claim access when the member left or Telegram is unavailable', async () => {
    const { svc, bot, links, menu } = setup();
    links.findByTelegramId.mockResolvedValue({ discord_id: '123', discord_username: 'student' });
    jest.spyOn(svc, 'getMember').mockResolvedValue(null);
    await menu();
    expect(bot.sendMessage.mock.calls[0][1]).toContain('нет на сервере');
    bot.getChatMember.mockRejectedValue(new Error('timeout'));
    await menu();
    expect(bot.sendMessage.mock.calls[1][1]).toContain('Повторно платить не нужно');
    expect(svc.addRole).not.toHaveBeenCalled();
  });
  it('does not resume marketing or call generic start for an access request', async () => {
    const { svc, bot, links } = setup();
    const opt = jest.fn();
    const controller = Object.assign(Object.create(MontanaBot.prototype), {
      bot,
      discordService: svc,
      discordRepo: links,
      campaign: { opt },
    });
    await controller.handleStart({ chat: { id: 7, type: 'private' }, from: { id: 7 } }, 'discord');
    expect(opt).not.toHaveBeenCalled();
    expect(bot.sendMessage).toHaveBeenCalledTimes(1);
    await controller.handleStart({ chat: { id: -7, type: 'group' }, from: { id: 7 } }, 'discord');
    expect(bot.sendMessage).toHaveBeenCalledTimes(1);
  });
  it('shows retry for role delivery failures and repairs a missing role on demand', async () => {
    const { svc, links, bot, menu, user } = setup();
    jest.spyOn(svc, 'addRole').mockResolvedValueOnce(false);
    const { code } = svc.issueVerificationCode(7, 7);
    const result = await svc.completeVerification(code, user);
    expect(result.roleAdded).toBe(false);
    expect(result.message).toContain('пока не выдан');
    links.findByTelegramId.mockResolvedValue({
      discord_id: user.id,
      discord_username: user.username,
    });
    await menu();
    expect(svc.addRole).toHaveBeenCalledTimes(2);
    expect(bot.sendMessage.mock.calls[1][1]).toContain('Доступ открыт');
  });
  it('does not grant access or add members if Telegram cannot confirm eligibility', async () => {
    const { svc, bot, links, user } = setup();
    bot.getChatMember.mockRejectedValue(new Error('timeout'));
    const join = jest.fn();
    expect((await (svc as any).bind(7, user, join)).ok).toBe(false);
    expect(join).not.toHaveBeenCalled();
    expect(links.upsert).not.toHaveBeenCalled();
  });
  it('skips missing Discord members on subsequent syncs and never tries to add a role to them', async () => {
    const { svc, links } = setup();
    (svc as any).isConnected = true;
    jest.spyOn(svc, 'getMember').mockRestore();
    const fetch = jest.fn().mockRejectedValue({ code: 10007 });
    jest.spyOn(svc, 'getGuild').mockResolvedValue({ members: { fetch } } as any);
    links.findByGuildId.mockResolvedValue([{ telegram_id: 7, discord_id: '123' }]);
    await svc.syncRoles();
    await svc.syncRoles();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(svc.addRole).not.toHaveBeenCalled();
  });
  it('only offers a private OAuth link after verifying membership, with a copyable fallback', async () => {
    const { svc, bot, menu } = setup();
    const url = 'https://discord.xmontana.com/auth/discord/start?ticket=fake';
    const create = jest.spyOn(svc, 'oauthLink').mockReturnValue(url);
    bot.getChatMember.mockResolvedValueOnce({ status: 'left' });
    await menu();
    expect(create).not.toHaveBeenCalled();
    expect(bot.sendMessage.mock.calls[0][2].reply_markup.inline_keyboard[1][0].url).toBe(
      'https://xmontana.com/'
    );
    await menu();
    const options = bot.sendMessage.mock.calls[1][2];
    expect(options.protect_content).toBe(true);
    expect(options.reply_markup.inline_keyboard[0][0].url).toBe(url);
    await menu('code');
    const code = bot.sendMessage.mock.calls[2][2].reply_markup.inline_keyboard[0][0].copy_text.text;
    expect(code).toMatch(/^[A-F0-9]{8}$/);
    await menu('code');
    expect(bot.sendMessage.mock.calls[3][1]).toContain(code);
    expect(bot.sendMessage.mock.calls[3][1]).toContain('ещё действует');
    await menu('renew');
    expect(bot.sendMessage.mock.calls[4][1]).not.toContain(code);
  });
  it('never sends a guild invitation or writes a link for a conflicting Discord account', async () => {
    const { svc, links, user } = setup();
    const join = jest.fn().mockResolvedValue(true);
    links.findByDiscordId.mockResolvedValue({ telegram_id: '123' });
    expect((await (svc as any).bind(7, user, join)).ok).toBe(false);
    expect(join).not.toHaveBeenCalled();
    expect(links.upsert).not.toHaveBeenCalled();
    expect(svc.addRole).not.toHaveBeenCalled();
  });
  it('does not drop the saved link until removing the role succeeds', async () => {
    const { svc, links, user } = setup();
    links.findByTelegramId.mockResolvedValue({ discord_id: user.id });
    links.deleteByTelegramId.mockResolvedValue(true);
    jest.spyOn(svc, 'accessState').mockResolvedValue('ready');
    const remove = jest
      .spyOn(svc, 'removeRole')
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    expect(await svc.unlink(7, user.id)).toBe(false);
    expect(links.deleteByTelegramId).not.toHaveBeenCalled();
    expect(await svc.unlink(7, user.id)).toBe(true);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(links.deleteByTelegramId).toHaveBeenCalledWith(7);
  });
  it('does not change roles on a failed live membership check', async () => {
    const { svc, links, bot } = setup();
    (svc as any).isConnected = true;
    links.findByGuildId.mockResolvedValue([{ telegram_id: '7', discord_id: '123' }]);
    const remove = jest.spyOn(svc, 'removeRole');
    bot.getChatMember.mockRejectedValue(new Error('timeout'));
    const result = await svc.syncRoles();
    expect(result.errors).toBe(1);
    expect(svc.addRole).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
});
