import crypto from 'crypto';
import http from 'http';
import { AddressInfo } from 'net';
import { Guild, GuildMember } from 'discord.js';

jest.mock('discord.js', () => ({
  Client: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    login: jest.fn(),
    destroy: jest.fn(),
    guilds: { fetch: jest.fn() },
    isReady: jest.fn().mockReturnValue(true),
    user: { id: 'bot-1', tag: 'test-bot#0000' },
  })),
  GatewayIntentBits: {
    Guilds: 1,
    GuildMembers: 2,
    GuildInvites: 4,
    GuildVoiceStates: 128,
    DirectMessages: 4096,
  },
  Partials: {
    Channel: 1,
  },
}));

const mockHandleWebhookEvent = jest.fn().mockResolvedValue(undefined);
jest.mock('../../services/TributeService', () => ({
  tributeService: {
    handleWebhookEvent: (...args: unknown[]) => mockHandleWebhookEvent(...args),
  },
}));
jest.mock('../../repositories/DiscordRepository');
jest.mock('../../repositories/UserRepository');
jest.mock('../../database/connection', () => ({
  query: jest.fn().mockResolvedValue({ rows: [{ count: '0', active_users: '0' }], rowCount: 1 }),
  closeDatabase: jest.fn(),
}));

import { createDashboardApp } from '../../api/DashboardAPI';
import { DiscordService } from '../../services/DiscordService';
import { DiscordRepository } from '../../repositories/DiscordRepository';
import { UserRepository } from '../../repositories/UserRepository';

async function listenApp(): Promise<http.Server> {
  const app = createDashboardApp();
  return new Promise<http.Server>((resolve, reject) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    srv.once('error', reject);
  });
}

async function sendRequest(
  server: http.Server,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string
): Promise<{ status: number; json: any }> {
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    body,
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

describe('Security Boundaries (F-01, F-03, F-04)', () => {
  const originalEnv = { ...process.env };
  let server: http.Server | null = null;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    process.env = { ...originalEnv };
  });

  describe('DashboardAPI authentication & removed local-file import (F-01)', () => {
    it('removes POST /api/import/tribute-export arbitrary file read endpoint', async () => {
      process.env.DASHBOARD_API_KEY = 'strong-random-dashboard-key-12345';
      server = await listenApp();

      const res = await sendRequest(
        server,
        'POST',
        '/api/import/tribute-export',
        {
          'content-type': 'application/json',
          'x-api-key': 'strong-random-dashboard-key-12345',
        },
        JSON.stringify({ file_path: '/etc/passwd' })
      );
      expect(res.status).toBe(404);
    });

    it('rejects the leaked legacy default DASHBOARD_API_KEY even if supplied by caller', async () => {
      process.env.DASHBOARD_API_KEY = 'montana-secret-key-2026';
      server = await listenApp();

      const res = await sendRequest(server, 'GET', '/api/metrics/overview', {
        'x-api-key': 'montana-secret-key-2026',
      });
      expect(res.status).toBe(500);
    });

    it('enforces constant-time X-API-Key header check and ignores query-string api_key', async () => {
      process.env.DASHBOARD_API_KEY = 'strong-random-dashboard-key-12345';
      server = await listenApp();

      const queryAttempt = await sendRequest(
        server,
        'GET',
        '/api/metrics/overview?api_key=strong-random-dashboard-key-12345'
      );
      expect(queryAttempt.status).toBe(401);

      const wrongKey = await sendRequest(server, 'GET', '/api/metrics/overview', {
        'x-api-key': 'wrong-key',
      });
      expect(wrongKey.status).toBe(401);

      const validKey = await sendRequest(server, 'GET', '/api/metrics/overview', {
        'x-api-key': 'strong-random-dashboard-key-12345',
      });
      expect(validKey.status).toBe(200);
    });
  });

  describe('Tribute webhook HMAC-SHA256 signature verification (F-03)', () => {
    const validPayload = JSON.stringify({
      type: 'subscription.created',
      user_id: '123456',
      username: 'alice',
      amount: 15,
      currency: 'EUR',
      channel_id: 'montana',
      timestamp: '2026-12-11T10:00:00Z',
    });

    it('fails closed with 503 when TRIBUTE_WEBHOOK_SECRET and TRIBUTE_API_KEY are unset', async () => {
      delete process.env.TRIBUTE_WEBHOOK_SECRET;
      delete process.env.TRIBUTE_API_KEY;
      server = await listenApp();

      const res = await sendRequest(
        server,
        'POST',
        '/api/webhooks/tribute',
        { 'content-type': 'application/json' },
        validPayload
      );
      expect(res.status).toBe(503);
      expect(mockHandleWebhookEvent).not.toHaveBeenCalled();
    });

    it('rejects unsigned or forged Tribute webhook payloads with 401', async () => {
      process.env.TRIBUTE_WEBHOOK_SECRET = 'tribute-webhook-secret-xyz';
      server = await listenApp();

      const missingSig = await sendRequest(
        server,
        'POST',
        '/api/webhooks/tribute',
        { 'content-type': 'application/json' },
        validPayload
      );
      expect(missingSig.status).toBe(401);

      const badSig = await sendRequest(
        server,
        'POST',
        '/api/webhooks/tribute',
        {
          'content-type': 'application/json',
          'trbt-signature': '0'.repeat(64),
        },
        validPayload
      );
      expect(badSig.status).toBe(401);
      expect(mockHandleWebhookEvent).not.toHaveBeenCalled();
    });

    it('accepts properly signed Tribute webhook payloads over exact raw bytes', async () => {
      const secret = 'tribute-webhook-secret-xyz';
      process.env.TRIBUTE_WEBHOOK_SECRET = secret;
      server = await listenApp();

      const signature = crypto
        .createHmac('sha256', secret)
        .update(Buffer.from(validPayload, 'utf8'))
        .digest('hex');

      const okRes = await sendRequest(
        server,
        'POST',
        '/api/webhooks/tribute',
        {
          'content-type': 'application/json',
          'trbt-signature': signature,
        },
        validPayload
      );
      expect(okRes.status).toBe(200);
      expect(mockHandleWebhookEvent).toHaveBeenCalledTimes(1);
    });
  });

  describe('Discord ownership verification before linking/role changes (F-04)', () => {
    it('prevents unverified linking, enforces expectedUsername, single-use code, and rate-limiting', async () => {
      const mockBot: any = {
        getChatMember: jest.fn().mockResolvedValue({ status: 'member' }),
        sendMessage: jest.fn().mockResolvedValue({}),
      };
      const discordService = new DiscordService(mockBot);
      const mockDiscordRepo = (discordService as any).discordRepo as jest.Mocked<DiscordRepository>;
      const mockUserRepo = (discordService as any).userRepo as jest.Mocked<UserRepository>;

      mockDiscordRepo.findByDiscordId.mockResolvedValue(null);
      mockDiscordRepo.findByTelegramId.mockResolvedValue(null);
      mockDiscordRepo.upsert.mockResolvedValue({} as any);
      mockUserRepo.isUserInGroup.mockResolvedValue(true);

      const mockMember = {
        id: '999888777666555444',
        roles: { add: jest.fn().mockResolvedValue(undefined) },
      } as unknown as GuildMember;
      jest.spyOn(discordService, 'getMember').mockResolvedValue(mockMember);
      jest.spyOn(discordService, 'addRole').mockResolvedValue(true);

      // Issue code bound to expected Discord username "real_owner"
      const { code } = discordService.issueVerificationCode(777001, 777001, 'real_owner');
      expect(code).toMatch(/^[A-F0-9]{8}$/);

      // Attacker Discord user tries to redeem victim's code -> rejected!
      const hijackAttempt = await discordService.completeVerification(code, {
        id: '111222333444555666',
        username: 'attacker_user',
      });
      expect(hijackAttempt.ok).toBe(false);
      expect(mockDiscordRepo.upsert).not.toHaveBeenCalled();

      // Legitimate Discord user redeems code -> linked & role granted!
      const legitimate = await discordService.completeVerification(code, {
        id: '999888777666555444',
        username: 'real_owner',
      });
      expect(legitimate.ok).toBe(true);
      expect(mockDiscordRepo.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          telegram_id: 777001,
          discord_id: '999888777666555444',
          discord_username: 'real_owner',
        })
      );

      // Single-use: replaying the same code fails
      const replay = await discordService.completeVerification(code, {
        id: '999888777666555444',
        username: 'real_owner',
      });
      expect(replay.ok).toBe(false);

      // Brute-force guessing from a single Discord user triggers rate-limit after 5 failures
      for (let i = 0; i < 5; i++) {
        await discordService.completeVerification('DEADBEEF', {
          id: '444444444444444444',
          username: 'bruteforcer',
        });
      }
      const fresh = discordService.issueVerificationCode(777002, 777002);
      const blocked = await discordService.completeVerification(fresh.code, {
        id: '444444444444444444',
        username: 'bruteforcer',
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.message).toContain('Слишком много неверных попыток');
    });
  });
});
