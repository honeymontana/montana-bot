import { AxiosInstance } from 'axios';
import { TributeApi } from '../../services/TributeApi';
import { log } from '../../utils/logger';

const KEY = 'secret-tribute-key';
const URL = 'https://tribute.tg/api/v1/subscribers';

const row = (telegramUserId: number) => ({
  telegramUserId,
  status: 'active',
  subscriptionId: 224075,
  activatedAt: '2026-12-01T10:00:00.123456Z',
  expireAt: '2027-03-01T10:00:00.123456Z',
  period: 'quarterly',
  link: 'https://t.me/tribute/app?startapp=sWi7',
});

function fakeHttp(get: jest.Mock): AxiosInstance {
  return { get } as unknown as AxiosInstance;
}

describe('TributeApi', () => {
  beforeEach(() => jest.clearAllMocks());

  it('sends the key, skips unknown accounts and malformed rows, and caches for five minutes', async () => {
    const get = jest.fn().mockResolvedValue({
      status: 200,
      data: { result: [row(1), row(0), { telegramUserId: 'x' }, row(2)] },
    });
    let clock = 0;
    const api = new TributeApi({ url: URL, apiKey: KEY }, fakeHttp(get), () => clock);

    const records = await api.subscribers();
    expect(records.map((r) => r.telegramUserId)).toEqual([1, 2]);
    expect(get).toHaveBeenCalledWith(
      URL,
      expect.objectContaining({
        headers: expect.objectContaining({ 'Api-Key': KEY }),
        maxRedirects: 0,
      })
    );

    clock += 4 * 60 * 1000;
    await expect(api.recordsOf(2)).resolves.toEqual([row(2)]);
    expect(get).toHaveBeenCalledTimes(1);

    clock += 2 * 60 * 1000;
    await api.subscribers();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('makes one request for callers that arrive together', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const get = jest.fn().mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const api = new TributeApi({ url: URL, apiKey: KEY }, fakeHttp(get));
    const first = api.recordsOf(1);
    const second = api.recordsOf(2);
    answer({ status: 200, data: { result: [row(1), row(2)] } });
    await expect(first).resolves.toEqual([row(1)]);
    await expect(second).resolves.toEqual([row(2)]);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('treats error statuses and odd answers as no answer', async () => {
    for (const response of [
      { status: 500, data: {} },
      { status: 401, data: { code: 'unauthorized' } },
      { status: 200, data: { rows: [] } },
      { status: 200, data: null },
    ]) {
      const api = new TributeApi(
        { url: URL, apiKey: KEY },
        fakeHttp(jest.fn().mockResolvedValue(response))
      );
      await expect(api.subscribers()).rejects.toThrow();
      await expect(api.recordsOf(1)).resolves.toBeNull();
    }
  });

  it('never logs the key when the request fails', async () => {
    const failure = Object.assign(new Error('timeout of 10000ms exceeded'), {
      code: 'ECONNABORTED',
      config: { headers: { 'Api-Key': KEY } },
    });
    const api = new TributeApi(
      { url: URL, apiKey: KEY },
      fakeHttp(jest.fn().mockRejectedValue(failure))
    );
    await expect(api.subscribers()).rejects.toThrow('ECONNABORTED');
    const logged = JSON.stringify((log.warn as jest.Mock).mock.calls);
    expect(logged).toContain('ECONNABORTED');
    expect(logged).not.toContain(KEY);
  });

  it('asks again after a failure', async () => {
    const get = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))
      .mockResolvedValueOnce({ status: 200, data: { result: [row(1)] } });
    const api = new TributeApi({ url: URL, apiKey: KEY }, fakeHttp(get));
    await expect(api.recordsOf(1)).resolves.toBeNull();
    await expect(api.recordsOf(1)).resolves.toEqual([row(1)]);
  });
});
