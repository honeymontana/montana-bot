import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DiscordRepository } from '../repositories/DiscordRepository';
import type { DiscordService } from './DiscordService';
import type { MembershipService } from './MembershipService';
import type { OldOfferService } from './OldOfferService';
import { chatUrl } from './DiscordAccess';

type Members = Pick<MembershipService, 'checkMainGroupMembership'>;
type Plans = Pick<OldOfferService, 'portalPlan'>;
type Discord = Pick<DiscordService, 'isReady' | 'accessState' | 'oauthLink'>;
type Links = Pick<DiscordRepository, 'findByTelegramId'>;
const commands = ['member', 'plan', 'discord', 'connect'];

// Isolated loopback interface. Never mount this on the dashboard or the OAuth proxy.
// Both directions authenticate exact bytes; the client has no Telegram/Discord secret.
export class PortalBridge {
  private server?: Server;
  private seen = new Map<string, number>();
  private issued = new Map<number, number>();

  constructor(
    private key: Buffer,
    private members: Members,
    private plans: Plans | null,
    private discord: Discord | null,
    private links: Links
  ) {
    if (key.length !== 32) throw new Error('Invalid portal credential');
  }

  static configured(members: Members, plans: Plans | null, discord: Discord | null, links: Links) {
    try {
      const key = readFileSync('/etc/montanium-portal.key');
      return new PortalBridge(key, members, plans, discord, links);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error('Portal credential unavailable');
    }
  }

  async listen(port = 8788): Promise<number> {
    const server = createServer(
      { requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 2048 },
      (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        this.handle(req, res).catch(() => {
          if (!res.headersSent) res.writeHead(503);
          res.end();
        });
      }
    );
    this.server = server;
    server.maxConnections = 32;
    server.setTimeout(14000, (socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    return (server.address() as AddressInfo).port;
  }

  close() {
    this.server?.close();
    this.server = undefined;
  }

  private mac(value: string) {
    return createHmac('sha256', this.key).update(value).digest();
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const size = Number(req.headers['content-length']);
    const signature = req.headers['x-portal-signature'];
    if (
      req.method !== 'POST' ||
      req.url !== '/v1' ||
      req.headers.origin !== undefined ||
      req.headers['content-type'] !== 'application/json' ||
      !Number.isInteger(size) ||
      size < 1 ||
      size > 256 ||
      typeof signature !== 'string' ||
      !/^[a-f0-9]{64}$/.test(signature)
    ) {
      res.writeHead(403).end();
      return;
    }
    let raw = '';
    for await (const chunk of req) {
      if (!Buffer.isBuffer(chunk) || raw.length + chunk.length > size) {
        res.writeHead(403).end();
        return;
      }
      raw += chunk.toString('utf8');
    }
    if (!timingSafeEqual(this.mac(`request\n${raw}`), Buffer.from(signature, 'hex'))) {
      res.writeHead(403).end();
      return;
    }
    const { uid, action, at, nonce } = JSON.parse(raw) as Record<string, unknown>;
    const now = Math.floor(Date.now() / 1000);
    for (const [k, until] of this.seen) if (until < now) this.seen.delete(k);
    if (
      typeof uid !== 'number' ||
      !Number.isSafeInteger(uid) ||
      uid < 1 ||
      uid >= 2 ** 52 ||
      typeof action !== 'string' ||
      !commands.includes(action) ||
      typeof at !== 'number' ||
      !Number.isInteger(at) ||
      Math.abs(now - at) > 15 ||
      typeof nonce !== 'string' ||
      !/^[a-f0-9]{32}$/.test(nonce) ||
      this.seen.has(nonce) ||
      this.seen.size >= 4096
    ) {
      res.writeHead(403).end();
      return;
    }
    this.seen.set(nonce, at + 15);
    const result = await this.run(action, uid);
    const body = JSON.stringify(result);
    res
      .writeHead(200, {
        'Content-Type': 'application/json',
        'X-Portal-Signature': this.mac(`response\n${nonce}\n${body}`).toString('hex'),
      })
      .end(body);
  }

  private async run(action: string, uid: number) {
    // Paid access and channel presence differ. Only Telegram decides admission.
    if (action === 'member' || action === 'connect') {
      const status = await this.members.checkMainGroupMembership(uid);
      if (!status.user || status.user.user.id !== uid) throw new Error('Membership unavailable');
      const active = status.isInMainGroup && !status.user.user.is_bot;
      if (action === 'member' || !active) return { active };
    }
    if (action === 'plan') return this.plans?.portalPlan(uid) ?? { plan: 'unknown' };
    if (!this.discord?.isReady()) return { state: 'unavailable' };
    if (action === 'connect') {
      const now = Date.now();
      for (const [id, until] of this.issued) if (until <= now) this.issued.delete(id);
      if (this.issued.has(uid)) return { state: 'busy' };
      this.issued.set(uid, now + 5000);
      const url = this.discord.oauthLink(uid, true);
      return url ? { url } : { state: 'unavailable' };
    }
    const existing = await this.links.findByTelegramId(uid);
    if (!existing) return { state: 'available' };
    const state = await this.discord.accessState(existing.discord_id);
    return {
      state,
      username: existing.discord_username ?? undefined,
      ...(state === 'ready' ? { url: chatUrl() } : {}),
    };
  }
}
