import { Guild, GuildMember } from 'discord.js';
import { DiscordService } from '../../services/DiscordService';
import { DiscordRepository } from '../../repositories/DiscordRepository';
import { UserRepository } from '../../repositories/UserRepository';
import { config } from '../../config';

// Mock dependencies
jest.mock('discord.js', () => ({
  Client: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    login: jest.fn(),
    destroy: jest.fn(),
    guilds: { fetch: jest.fn() },
    isReady: jest.fn().mockReturnValue(true),
    user: { tag: 'test-bot#0000' },
  })),
  GatewayIntentBits: {
    Guilds: 1,
    GuildMembers: 2,
    GuildInvites: 4,
  },
}));
jest.mock('../../repositories/DiscordRepository');
jest.mock('../../repositories/UserRepository');
jest.mock('../../database/connection');

describe('DiscordService', () => {
  let discordService: DiscordService;
  let mockDiscordRepo: jest.Mocked<DiscordRepository>;
  let mockUserRepo: jest.Mocked<UserRepository>;

  beforeEach(() => {
    discordService = new DiscordService();

    // Get mocked repositories
    mockDiscordRepo = (discordService as any).discordRepo;
    mockUserRepo = (discordService as any).userRepo;

    // Clear all mocks
    jest.clearAllMocks();
  });

  describe('createPublicInvite', () => {
    it('creates a 24-hour invite on a text channel', async () => {
      const invite = { code: 'example', url: 'https://discord.gg/example' };
      const createInvite = jest.fn().mockResolvedValue(invite);
      const fetch = jest.fn().mockResolvedValue([
        { isTextBased: () => false, type: 2 },
        { isTextBased: () => true, type: 0, createInvite },
      ]);
      jest
        .spyOn(discordService, 'getGuild')
        .mockResolvedValue({ channels: { fetch } } as unknown as Guild);

      await expect(discordService.createPublicInvite()).resolves.toBe(invite.url);
      expect(createInvite).toHaveBeenCalledWith(
        expect.objectContaining({ maxUses: 0, maxAge: 86400 })
      );
    });

    it('returns null if the guild has no text channel', async () => {
      const fetch = jest.fn().mockResolvedValue([]);
      jest
        .spyOn(discordService, 'getGuild')
        .mockResolvedValue({ channels: { fetch } } as unknown as Guild);
      await expect(discordService.createPublicInvite()).resolves.toBeNull();
    });

    it('returns null if Discord fails', async () => {
      jest.spyOn(discordService, 'getGuild').mockRejectedValue(new Error('Discord API error'));
      await expect(discordService.createPublicInvite()).resolves.toBeNull();
    });
  });

  describe('addRole', () => {
    const discordUserId = 'discord-user-123';
    const roleId = 'role-123';

    it('should add role to user successfully', async () => {
      const mockMember = {
        id: discordUserId,
        roles: {
          add: jest.fn().mockResolvedValue(undefined),
        },
      } as unknown as GuildMember;

      const mockGuild = {
        members: {
          fetch: jest.fn().mockResolvedValue(mockMember),
        },
      } as unknown as Guild;

      (discordService as any).getGuild = jest.fn().mockResolvedValue(mockGuild);

      const result = await discordService.addRole(discordUserId, roleId);

      expect(result).toBe(true);
      expect(mockMember.roles!.add).toHaveBeenCalledWith(roleId);
    });

    it('should return false if guild not found', async () => {
      (discordService as any).getGuild = jest.fn().mockResolvedValue(null);

      const result = await discordService.addRole(discordUserId, roleId);

      expect(result).toBe(false);
    });

    it('should return false if member not found', async () => {
      const mockGuild = {
        members: {
          fetch: jest.fn().mockResolvedValue(null),
        },
      } as unknown as Guild;

      (discordService as any).getGuild = jest.fn().mockResolvedValue(mockGuild);

      const result = await discordService.addRole(discordUserId, roleId);

      expect(result).toBe(false);
    });

    it('should handle errors gracefully', async () => {
      (discordService as any).getGuild = jest
        .fn()
        .mockRejectedValue(new Error('Discord API error'));

      const result = await discordService.addRole(discordUserId, roleId);

      expect(result).toBe(false);
    });
  });

  describe('removeRole', () => {
    const discordUserId = 'discord-user-123';
    const roleId = 'role-123';

    it('should remove role from user successfully', async () => {
      const mockMember = {
        id: discordUserId,
        roles: {
          remove: jest.fn().mockResolvedValue(undefined),
        },
      } as unknown as GuildMember;

      const mockGuild = {
        members: {
          fetch: jest.fn().mockResolvedValue(mockMember),
        },
      } as unknown as Guild;

      (discordService as any).getGuild = jest.fn().mockResolvedValue(mockGuild);

      const result = await discordService.removeRole(discordUserId, roleId);

      expect(result).toBe(true);
      expect(mockMember.roles!.remove).toHaveBeenCalledWith(roleId);
    });

    it('should return false if member not found', async () => {
      const mockGuild = {
        members: {
          fetch: jest.fn().mockResolvedValue(null),
        },
      } as unknown as Guild;

      (discordService as any).getGuild = jest.fn().mockResolvedValue(mockGuild);

      const result = await discordService.removeRole(discordUserId, roleId);

      expect(result).toBe(false);
    });
  });

  describe('syncRoles', () => {
    const roleId = 'test-role-id';

    beforeEach(() => {
      config.discord.memberRoleId = roleId;
      (discordService as any).isConnected = true;
    });

    it('should add roles for users in main group without role', async () => {
      const mockLinks = [
        { telegram_id: 123, discord_id: 'discord-1' },
        { telegram_id: 456, discord_id: 'discord-2' },
      ];

      mockDiscordRepo.findByGuildId.mockResolvedValue(mockLinks as any);
      mockUserRepo.isUserInGroup.mockResolvedValue(true);

      // First user doesn't have role, second has role
      (discordService as any).hasRole = jest
        .fn()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);

      (discordService as any).addRole = jest.fn().mockResolvedValue(true);

      const result = await discordService.syncRoles();

      expect(result.success).toBe(true);
      expect(result.added).toBe(1);
      expect(result.removed).toBe(0);
      expect(result.errors).toBe(0);
    });

    it('should remove roles for users not in main group', async () => {
      const mockLinks = [{ telegram_id: 123, discord_id: 'discord-1' }];

      mockDiscordRepo.findByGuildId.mockResolvedValue(mockLinks as any);
      mockUserRepo.isUserInGroup.mockResolvedValue(false);
      (discordService as any).hasRole = jest.fn().mockResolvedValue(true);
      (discordService as any).removeRole = jest.fn().mockResolvedValue(true);

      const result = await discordService.syncRoles();

      expect(result.success).toBe(true);
      expect(result.added).toBe(0);
      expect(result.removed).toBe(1);
      expect(result.errors).toBe(0);
    });

    it('should return error if not connected', async () => {
      (discordService as any).isConnected = false;

      const result = await discordService.syncRoles();

      expect(result.success).toBe(false);
      expect(mockDiscordRepo.findByGuildId).not.toHaveBeenCalled();
    });

    it('should track errors when operations fail', async () => {
      const mockLinks = [{ telegram_id: 123, discord_id: 'discord-1' }];

      mockDiscordRepo.findByGuildId.mockResolvedValue(mockLinks as any);
      mockUserRepo.isUserInGroup.mockResolvedValue(true);
      (discordService as any).hasRole = jest.fn().mockResolvedValue(false);
      (discordService as any).addRole = jest.fn().mockResolvedValue(false); // Fail to add role

      const result = await discordService.syncRoles();

      expect(result.success).toBe(true);
      expect(result.added).toBe(0);
      expect(result.errors).toBe(1);
    });
  });

  describe('deactivateOldLink', () => {
    const telegramId = 123456;
    const discordId = 'discord-user-123';
    const roleId = 'role-123';

    beforeEach(() => {
      config.discord.memberRoleId = roleId;
    });

    it('should deactivate old link successfully', async () => {
      mockDiscordRepo.findByTelegramId.mockResolvedValue({
        id: 'link-1',
        telegram_id: telegramId,
        discord_id: discordId,
        guild_id: 'guild-1',
      } as any);

      (discordService as any).removeRole = jest.fn().mockResolvedValue(true);

      const result = await discordService.deactivateOldLink(telegramId);

      expect(result).toBe(true);
      expect((discordService as any).removeRole).toHaveBeenCalledWith(discordId, roleId);
    });

    it('should return true if no link exists', async () => {
      mockDiscordRepo.findByTelegramId.mockResolvedValue(null);

      const result = await discordService.deactivateOldLink(telegramId);

      expect(result).toBe(true);
      // No role removal needed if no link exists
    });

    it('should return false on error', async () => {
      mockDiscordRepo.findByTelegramId.mockRejectedValue(new Error('Database error'));

      const result = await discordService.deactivateOldLink(telegramId);

      expect(result).toBe(false);
    });
  });
});
