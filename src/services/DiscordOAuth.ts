import { createServer, Server, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { config } from '../config';
import { log } from '../utils/logger';
import { chatUrl, club, expired, helper, LinkResult, retry, Tickets } from './DiscordAccess';
import type { DiscordUserIdentity } from './DiscordService';

const api = 'https://discord.com/api/v10';
const cookie = '__Host-montanium';
const nonce = () => randomBytes(24).toString('base64url');
const safe = (s: string) => s.replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');

const account = 'https://python.xmontana.com/#/account';
function finish(res: ServerResponse, result: LinkResult, portal = false) {
  const back = portal ? account : helper;
  const label = portal ? 'Вернуться в кабинет' : 'Вернуться в Telegram';
  const success = result.ok && result.roleAdded;
  const title = success
    ? 'Discord подключён'
    : result.ok
      ? 'Аккаунт привязан'
      : 'Подключение не завершено';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Montanium</title><style>
*{box-sizing:border-box}body{margin:0;background:#0c0c10;color:#f5f6fa;font:17px/1.5 system-ui;display:grid;min-height:100svh;place-items:center}
main{width:min(100%,480px);padding:28px}h1{font-size:clamp(28px,6vw,38px);line-height:1.13;letter-spacing:-.04em}
p{color:#c4c6cf;overflow-wrap:anywhere;white-space:pre-line}a{color:#50e4d1;text-decoration:none}
.action{display:block;color:#071c18;background:#50e4d1;text-align:center;padding:15px 8px;border-radius:12px;font-weight:700;margin:26px 0 16px}
small{font:bold 14px monospace;letter-spacing:.1em}</style>
<main><small><a href="${club}">MONTANIUM</a> / DISCORD</small><h1>${title}</h1>
<p>${safe(result.message)}</p><a class="action" href="${success ? chatUrl() : back}">${success ? 'Открыть #гигачат' : label}</a>
${success ? '<a href="' + back + '">' + label + '</a>' : portal ? '' : '<p>Если браузер закрылся, открой /discord в Telegram-боте @montana_helper_bot.</p>'}
</main></html>`);
}

type Complete = (
  uid: number,
  user: DiscordUserIdentity,
  join: () => Promise<boolean>,
  portal: boolean
) => Promise<LinkResult>;
type Options = Pick<
  typeof config.discord,
  'clientId' | 'clientSecret' | 'redirectUri' | 'guildId' | 'botToken'
>;

export class DiscordOAuth {
  private entries = new Tickets<{ uid: number; portal: boolean }>();
  private sessions = new Tickets<{ uid: number; browser: string; ticket: string }>();
  private server?: Server;

  constructor(
    private options: Options,
    private complete: Complete
  ) {
    if (
      !options.clientSecret ||
      !options.botToken ||
      !/^\d+$/.test(options.clientId) ||
      !/^\d+$/.test(options.guildId) ||
      !/^https:\/\/[a-z0-9.-]+\/auth\/discord\/callback$/.test(options.redirectUri)
    ) {
      throw new Error('Invalid Discord OAuth settings');
    }
  }

  link(uid: number, portal = false) {
    if (portal) this.entries.revoke((v) => v.uid === uid && v.portal);
    return new URL(
      '/auth/discord/start?ticket=' + this.entries.issue({ uid, portal }),
      this.options.redirectUri
    ).href;
  }

  revoke(uid: number) {
    this.entries.revoke((v) => v.uid === uid);
    this.sessions.revoke((v) => v.uid === uid);
  }

  async listen(port: number) {
    const server = createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.method !== 'GET' || !req.url || req.url.length > 2500) {
        res.writeHead(404).end();
        return;
      }
      let url: URL;
      try {
        url = new URL(req.url, this.options.redirectUri);
      } catch {
        res.writeHead(400).end();
        return;
      }
      this.handle(url, req.headers.cookie || '', res).catch(() => {
        log.warn('Discord OAuth callback failed');
        if (!res.headersSent) finish(res, retry);
        else res.end();
      });
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
    return server.address();
  }

  close() {
    this.server?.close();
    this.server = undefined;
  }

  private async handle(url: URL, cookies: string, res: ServerResponse) {
    const q = url.searchParams;
    if (url.pathname === '/auth/discord/start') {
      const ticket = q.get('ticket') || '';
      const uid = this.entries.get(ticket)?.uid;
      if (!uid) return finish(res, expired);
      log.info('Discord OAuth opened', { telegramId: uid });
      const browser = nonce();
      const state = this.sessions.issue({ uid, browser, ticket });
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: this.options.clientId,
        redirect_uri: this.options.redirectUri,
        scope: 'identify guilds.join',
        state,
        prompt: 'consent',
      });
      res.setHeader(
        'Set-Cookie',
        cookie + '=' + browser + '; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax'
      );
      res
        .writeHead(302, { Location: 'https://discord.com/oauth2/authorize?' + params.toString() })
        .end();
      return;
    }
    if (url.pathname !== '/auth/discord/callback') {
      res.writeHead(404).end();
      return;
    }
    const state = q.get('state') || '';
    const current = this.sessions.get(state);
    const entry = current && this.entries.get(current.ticket);
    if (
      !current ||
      !cookies.split(/;\s*/).includes(cookie + '=' + current.browser) ||
      !entry ||
      entry.uid !== current.uid
    )
      return finish(res, expired);
    const done = (result: LinkResult) => finish(res, result, entry.portal);
    this.sessions.take(state);
    res.setHeader('Set-Cookie', cookie + '=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax');
    const code = q.get('code');
    if (q.has('error') || !code) {
      log.info('Discord OAuth cancelled', { telegramId: current.uid });
      return done({
        ok: false,
        message: entry.portal
          ? 'Ты отменил вход. Попробуй снова из кабинета.'
          : 'Ты отменил вход. Можно попробовать снова или выбрать вход по коду.',
      });
    }
    const { clientId, clientSecret, redirectUri, botToken, guildId } = this.options;
    const tokenResponse = await fetch(api + '/oauth2/token', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(9000),
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
      }),
    });
    if (!tokenResponse.ok) {
      log.warn('Discord OAuth exchange failed', {
        telegramId: current.uid,
        status: tokenResponse.status,
      });
      return done(retry);
    }
    const token = (await tokenResponse.json()) as { access_token?: string };
    if (!token.access_token) return done(retry);
    const me = await fetch(api + '/users/@me', {
      headers: { Authorization: 'Bearer ' + token.access_token },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!me.ok) return done(retry);
    const user = (await me.json()) as DiscordUserIdentity;
    if (!/^\d{15,22}$/.test(user.id) || !user.username) return done(retry);
    if (this.entries.take(current.ticket) !== entry) return done(expired);
    const result = await this.complete(
      current.uid,
      user,
      async () => {
        const join = await fetch(api + '/guilds/' + guildId + '/members/' + user.id, {
          method: 'PUT',
          redirect: 'error',
          signal: AbortSignal.timeout(9000),
          headers: { Authorization: 'Bot ' + botToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ access_token: token.access_token }),
        });
        log.info('Discord OAuth guild join', { telegramId: current.uid, status: join.status });
        return join.status === 201 || join.status === 204;
      },
      entry.portal
    );
    done(result);
  }
}
