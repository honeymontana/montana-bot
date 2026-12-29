import { createHmac, randomBytes } from 'node:crypto';
import { PortalBridge } from '../../services/PortalBridge';

describe('member portal loopback bridge', () => {
  const key = randomBytes(32);
  const mac = (s: string) => createHmac('sha256', key).update(s).digest('hex');
  const members = { checkMainGroupMembership: jest.fn() };
  const plans = { portalPlan: jest.fn() };
  const discord = { isReady: jest.fn(), accessState: jest.fn(), oauthLink: jest.fn() };
  const links = { findByTelegramId: jest.fn() };
  let portal: PortalBridge;
  let url: string;

  beforeEach(async () => {
    jest.resetAllMocks();
    members.checkMainGroupMembership.mockImplementation(async (id) => ({
      isInMainGroup: id === 45,
      user: { user: { id } },
    }));
    discord.isReady.mockReturnValue(true);
    portal = new PortalBridge(key, members, plans, discord, links);
    url = 'http://127.0.0.1:' + (await portal.listen(0)) + '/v1';
  });
  afterEach(() => portal.close());

  async function send(action: string, extra = {}, invalid = false) {
    const payload = {
      action,
      uid: 45,
      at: Math.floor(Date.now() / 1000),
      nonce: randomBytes(16).toString('hex'),
      ...extra,
    };
    const body = JSON.stringify(payload);
    const response = await fetch(url, {
      method: 'POST',
      body,
      headers: {
        'Content-Type': 'application/json',
        'X-Portal-Signature': mac('request\n' + (invalid ? body + ' ' : body)),
      },
    });
    if (!response.ok) return response.status;
    const raw = await response.text();
    expect(response.headers.get('x-portal-signature')).toBe(
      mac('response\n' + payload.nonce + '\n' + raw)
    );
    return JSON.parse(raw);
  }

  it('authenticates, binds and expires requests and responses', async () => {
    expect((await fetch(url)).status).toBe(403);
    expect(await send('member', {}, true)).toBe(403);
    expect(await send('member', { uid: -1 })).toBe(403);
    expect(await send('member', { uid: '45' })).toBe(403);
    expect(await send('member', { at: 1 })).toBe(403);
    expect(await send('sendMessage')).toBe(403);
    expect(members.checkMainGroupMembership).not.toHaveBeenCalled();
    const nonce = 'b'.repeat(32);
    expect(await send('member', { nonce })).toEqual({ active: true });
    expect(await send('member', { nonce })).toBe(403);
    expect(await send('member', { uid: 46 })).toEqual({ active: false });
    members.checkMainGroupMembership.mockResolvedValueOnce({ isInMainGroup: false });
    expect(await send('member')).toBe(503);
    members.checkMainGroupMembership.mockResolvedValueOnce({
      isInMainGroup: true,
      user: { user: { id: 99 } },
    });
    expect(await send('member')).toBe(503);
  });

  it('returns only the account snapshot and never sends an invitation on read', async () => {
    plans.portalPlan.mockResolvedValue({ plan: 'onetime' });
    expect(await send('plan')).toEqual({ plan: 'onetime' });
    expect(plans.portalPlan).toHaveBeenCalledWith(45);
    expect(await send('discord')).toEqual({ state: 'available' });
    links.findByTelegramId.mockResolvedValue({ discord_id: 'private', discord_username: 'mont' });
    discord.accessState.mockResolvedValue('missing');
    expect(await send('discord')).toEqual({ state: 'missing', username: 'mont' });
    expect(discord.oauthLink).not.toHaveBeenCalled();
    discord.isReady.mockReturnValue(false);
    expect(await send('discord')).toEqual({ state: 'unavailable' });
  });

  it('rechecks membership before issuing a portal OAuth ticket and limits repeats', async () => {
    expect(await send('connect', { uid: 46 })).toEqual({ active: false });
    expect(discord.oauthLink).not.toHaveBeenCalled();
    discord.oauthLink.mockReturnValue('example');
    expect(await send('connect')).toEqual({ url: 'example' });
    expect(discord.oauthLink).toHaveBeenCalledWith(45, true);
    expect(await send('connect')).toEqual({ state: 'busy' });
    expect(discord.oauthLink).toHaveBeenCalledTimes(1);
  });
});
