const { publish, welcome } = require('../../../scripts/discord-welcome.cjs');

describe('Welcome publishing', () => {
  const env = {
    DISCORD_GUILD_ID: '123456789123456789',
    DISCORD_WELCOME_CHANNEL_ID: '223456789123456789',
    DISCORD_CLIENT_ID: '3333',
  };
  const channel = { guild_id: env.DISCORD_GUILD_ID, type: 0, name: 'welcome' };
  const bot = { id: '3333', bot: true };
  const old = { id: '222', author: { id: 'another' }, components: welcome.components };
  it('only updates its own entry, preserving messages from the owner', async () => {
    const api = jest
      .fn()
      .mockResolvedValueOnce(channel)
      .mockResolvedValueOnce(bot)
      .mockResolvedValueOnce([old, { ...old, id: '555', author: bot }]);
    await publish(env, api);
    expect(api).toHaveBeenLastCalledWith(expect.stringMatching(/messages\/555$/), 'PATCH', welcome);
  });
  it('creates a single welcome with a working button and current domain', async () => {
    const api = jest
      .fn()
      .mockResolvedValueOnce(channel)
      .mockResolvedValueOnce(bot)
      .mockResolvedValueOnce([old]);
    await publish(env, api);
    expect(api).toHaveBeenLastCalledWith(
      expect.stringMatching(/messages$/),
      'POST',
      expect.objectContaining({ enforce_nonce: true })
    );
    expect(welcome.components[0].components[0].custom_id).toBe('montanium:connect');
    expect(welcome.components[0].components[1].url).toBe('https://xmontana.com/');
  });
  it('stops if pointed to another channel', async () => {
    const api = jest.fn().mockResolvedValueOnce({ ...channel, name: 'wrong' });
    await expect(publish(env, api)).rejects.toThrow('welcome');
    expect(api).toHaveBeenCalledTimes(1);
  });
});
