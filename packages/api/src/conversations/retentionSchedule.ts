import { Cron } from 'croner';

/** CLEANUP_DAYS is an elapsed-time policy. The local timezone only selects the daily run time. */
export function conversationRetentionCutoff(
  days: string | undefined,
  now: Date = new Date(),
): Date {
  if (!days || !/^[1-9]\d*$/.test(days)) {
    throw new Error('CLEANUP_DAYS must be a positive whole number.');
  }
  const cutoff = new Date(now.getTime() - Number(days) * 86_400_000);
  if (!Number.isFinite(cutoff.getTime())) {
    throw new Error('CLEANUP_DAYS is out of range.');
  }
  return cutoff;
}

export function scheduleConversationRetention(
  settings: { days?: string; schedule?: string; timezone?: string },
  deps: {
    isLeader: () => Promise<boolean>;
    run: (cutoff: Date) => Promise<void>;
    onError: () => void;
  },
): (() => Promise<void>) | undefined {
  if (settings.days == null && settings.schedule == null) {
    return;
  }
  conversationRetentionCutoff(settings.days);
  if (!settings.schedule || settings.schedule.trim().split(/\s+/).length !== 5) {
    throw new Error('CLEANUP_CRON must be a five-field cron schedule.');
  }
  let active: Promise<void> | undefined;
  const job = new Cron(
    settings.schedule,
    { timezone: settings.timezone, protect: true, unref: true },
    () => {
      active = (async () => {
        if (await deps.isLeader()) {
          await deps.run(conversationRetentionCutoff(settings.days));
        }
      })().catch(deps.onError);
      return active;
    },
  );
  return async () => {
    job.stop();
    await active;
  };
}
