import { conversationRetentionCutoff, scheduleConversationRetention } from './retentionSchedule';

describe('conversation retention schedule', () => {
  const now = new Date('2026-12-07T02:59:59Z');
  const deps = () => ({
    isLeader: jest.fn(async () => true),
    run: jest.fn(async (_cutoff: Date) => {}),
    onError: jest.fn(),
  });

  afterEach(() => jest.useRealTimers());

  it('stays disabled when the deployment does not opt in', () => {
    expect(scheduleConversationRetention({}, deps())).toBeUndefined();
  });

  it('rejects an invalid retention period or incomplete schedule', () => {
    for (const days of ['0', '-1', '0.5', 'junk', '999999999999']) {
      expect(() => conversationRetentionCutoff(days, now)).toThrow();
    }
    expect(() => scheduleConversationRetention({ days: '60' }, deps())).toThrow();
  });

  it('runs on the elected instance with the cutoff at the scheduled time', async () => {
    jest.useFakeTimers({ now });
    const callbacks = deps();
    const stop = scheduleConversationRetention(
      { days: '60', schedule: '0 3 * * *', timezone: 'UTC' },
      callbacks,
    );
    await jest.advanceTimersByTimeAsync(1000);
    expect(callbacks.run).toHaveBeenCalledWith(new Date('2026-10-08T03:00:00Z'));
    callbacks.isLeader.mockResolvedValue(false);
    await jest.advanceTimersByTimeAsync(86_400_000);
    expect(callbacks.run).toHaveBeenCalledTimes(1);
    await stop?.();
  });
});
