import { query } from '../../database/connection';
import { audienceSnapshot, startAudienceSync } from '../../services/MontaniumAudience';

jest.mock('../../database/connection', () => ({ query: jest.fn() }));

it('sends only IDs for the configured group, preserves grants and stops cleanly', async () => {
  jest.useFakeTimers();
  try {
    const reportAudience = jest.fn().mockResolvedValue(true);
    jest.mocked(query).mockResolvedValueOnce({ rows: [] }).mockResolvedValue({
      rows: [{ chat_id: '-501', members: ['42', '43'], grants: ['44'] }],
    });
    await expect(audienceSnapshot('-501', [7])).rejects.toThrow('Main group');
    const cancel = startAudienceSync({ reportAudience }, '-501', () => [7]);
    await jest.advanceTimersByTimeAsync(1);
    expect(reportAudience).toHaveBeenCalledWith({
      chat_id: -501, members: [42, 43], grants: [44], products: [7], observed_at: expect.any(Number),
    });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('is_main_group'), ['-501']);
    await jest.advanceTimersByTimeAsync(60_000);
    cancel();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(reportAudience).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
  }
});
