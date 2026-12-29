import { EventEmitter } from 'node:events';
import { config } from '../../config';
import { MontanaBot } from '../../bot/MontanaBot';
import { DiscordService } from '../../services/DiscordService';

jest.mock('../../database/connection');
jest.mock('../../repositories/DiscordRepository');
jest.mock('../../repositories/UserRepository');
jest.mock('discord.js', () => {
  const { EventEmitter } = jest.requireActual('node:events');
  return {
    Client: class extends EventEmitter {
      isReady = () => true;
      destroy = jest.fn();
    },
    GatewayIntentBits: {},
    Partials: {},
  };
});

describe('Discord readiness and role synchronization', () => {
  const enabled = config.discord.enabled;
  const guild = config.discord.guildId;
  const interval = config.telegram.checkIntervalMinutes * 60_000;

  beforeEach(() => {
    jest.useFakeTimers();
    config.discord.enabled = true;
    config.discord.guildId = '';
    jest.spyOn(DiscordService.prototype, 'connect').mockResolvedValue(true);
    jest.spyOn(DiscordService.prototype, 'startOAuth').mockResolvedValue(undefined);
    jest.spyOn(DiscordService.prototype, 'syncRoles').mockResolvedValue({
      success: true,
      added: 0,
      removed: 0,
      errors: 0,
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    config.discord.enabled = enabled;
    config.discord.guildId = guild;
  });

  async function setup() {
    const instance = Object.assign(Object.create(MontanaBot.prototype), {
      bot: { stopPolling: jest.fn().mockResolvedValue(undefined) },
    });
    await instance.initializeDiscord();
    const client: EventEmitter = instance.discordService.client;
    return { instance, client, sync: jest.mocked(DiscordService.prototype.syncRoles) };
  }

  it('starts once on readiness, skips overlapping attempts and stops its timer', async () => {
    const { instance, client, sync } = await setup();
    await jest.advanceTimersByTimeAsync(interval);
    expect(sync).not.toHaveBeenCalled();
    let finish!: () => void;
    sync.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ success: true, added: 0, removed: 0, errors: 0 });
        })
    );
    client.emit('clientReady');
    client.emit('clientReady');
    expect(sync).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(interval);
    expect(sync).toHaveBeenCalledTimes(1);
    finish();
    await jest.advanceTimersByTimeAsync(interval);
    expect(sync).toHaveBeenCalledTimes(2);
    await instance.stop();
    await jest.advanceTimersByTimeAsync(interval);
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('starts immediately if Discord was ready before OAuth finished', async () => {
    jest.spyOn(DiscordService.prototype, 'isReady').mockReturnValue(true);
    const { instance, client, sync } = await setup();
    expect(sync).toHaveBeenCalledTimes(1);
    client.emit('clientReady');
    expect(sync).toHaveBeenCalledTimes(1);
    await instance.stop();
  });

  it('does not start a pending sync during shutdown', async () => {
    const { instance, client, sync } = await setup();
    await instance.stop();
    client.emit('clientReady');
    await jest.advanceTimersByTimeAsync(interval);
    expect(sync).not.toHaveBeenCalled();
  });
});
