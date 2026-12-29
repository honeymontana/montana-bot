import { AddressInfo } from 'node:net';
import { DiscordOAuth } from '../../services/DiscordOAuth';
import { Tickets } from '../../services/DiscordAccess';

const options = {
  clientId: '1234',
  clientSecret: 'test-only',
  guildId: '7654',
  botToken: 'test-token',
  redirectUri: 'https://discord.xmontana.com/auth/discord/callback',
};
const fetchLocal = global.fetch;
describe('Discord authorization callback', () => {
  let server: DiscordOAuth;
  let base: string;
  let api: jest.SpyInstance;
  const complete = jest.fn();
  const user = { id: '123456789123456789', username: 'fake' };
  beforeEach(async () => {
    complete.mockReset().mockImplementation(async (_uid, _user, join) => ({
      ok: true,
      message: 'Готово',
      roleAdded: await join(),
    }));
    server = new DiscordOAuth(options, complete);
    const address = (await server.listen(0)) as AddressInfo;
    base = 'http://127.0.0.1:' + address.port;
    api = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected network'));
  });
  afterEach(() => {
    server.close();
    jest.restoreAllMocks();
  });
  async function begin(uid = 21, portal = false) {
    const link = new URL(server.link(uid, portal));
    const r = await fetchLocal(base + link.pathname + link.search, { redirect: 'manual' });
    expect(r.status).toEqual(302);
    const auth = new URL(r.headers.get('location')!);
    expect(auth.origin).toBe('https://discord.com');
    expect(auth.searchParams.get('scope')).toBe('identify guilds.join');
    expect(auth.searchParams.get('redirect_uri')).toBe(options.redirectUri);
    const cookie = r.headers.get('set-cookie')!;
    expect(cookie).toContain('HttpOnly; Secure; SameSite=Lax');
    return {
      path: base + '/auth/discord/callback?state=' + auth.searchParams.get('state'),
      headers: { cookie: cookie.split(';')[0] },
    };
  }
  it.each([201, 204])('handles new and existing members (%s) once', async (status) => {
    const { path, headers } = await begin();
    api
      .mockResolvedValueOnce(Response.json({ access_token: 'ephemeral' }))
      .mockResolvedValueOnce(Response.json(user))
      .mockResolvedValueOnce(new Response(null, { status }));
    const r = await fetchLocal(path + '&code=x', { headers });
    expect(r.headers.get('cache-control')).toBe('no-store');
    const page = await r.text();
    expect(page).toContain('Discord подключён');
    expect(page).not.toContain('ephemeral');
    expect(complete).toHaveBeenCalledWith(21, user, expect.any(Function), false);
    expect(api.mock.calls[2][0]).toMatch(/guilds\/7654\/members\/123456789123456789$/);
    expect(api.mock.calls[2][1].body).toBe(JSON.stringify({ access_token: 'ephemeral' }));
    await fetchLocal(path + '&code=x', { headers });
    expect(api).toHaveBeenCalledTimes(3);
  });
  it('binds a portal ticket to one account and returns to the fixed portal URL', async () => {
    const old = await begin(45, true);
    const current = await begin(45, true);
    await fetchLocal(old.path + '&code=x', { headers: old.headers });
    expect(api).not.toHaveBeenCalled();
    api
      .mockResolvedValueOnce(Response.json({ access_token: 'ephemeral' }))
      .mockResolvedValueOnce(Response.json(user))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    const page = await (
      await fetchLocal(current.path + '&code=x', { headers: current.headers })
    ).text();
    expect(page).toContain('https://python.xmontana.com/#/account');
    expect(page).not.toContain('ephemeral');
    expect(complete).toHaveBeenCalledWith(45, user, expect.any(Function), true);
  });
  it('rejects missing cookies, a stale link, a mismatched session and cancellation before exchange', async () => {
    const a = await begin();
    const b = await begin(22);
    await fetchLocal(a.path + '&code=x');
    await fetchLocal(a.path + '&code=x', { headers: b.headers });
    server.revoke(21);
    await fetchLocal(a.path + '&code=x', { headers: a.headers });
    const denied = await fetchLocal(b.path + '&error=access_denied', { headers: b.headers });
    expect(await denied.text()).toContain('отменил');
    expect(api).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });
  it('does not expose failed token responses or link the account', async () => {
    const { path, headers } = await begin();
    api.mockResolvedValueOnce(new Response('do not expose', { status: 400 }));
    const result = await fetchLocal(path + '&code=x', { headers });
    expect(await result.text()).not.toContain('do not expose');
    expect(complete).not.toHaveBeenCalled();
  });
  it('expires pending links', () => {
    const store = new Tickets<number>();
    const token = store.issue(5);
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 610000);
    expect(store.take(token)).toBeUndefined();
  });
});
