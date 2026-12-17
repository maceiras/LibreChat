import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import type { ActivePopupRecord, BannerMethods, UserMethods } from '@librechat/data-schemas';
import type { TPopup } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ServerRequest } from '~/types';

const MAX_MESSAGE_LENGTH = 10_000;
const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export type PopupHandlersDeps = Pick<BannerMethods, 'getActivePopup' | 'popupExists'> &
  Pick<UserMethods, 'dismissPopupForUser'>;

const date = z
  .union([z.date(), z.string().datetime({ offset: true })])
  .transform((value) => new Date(value).toISOString());

const popupSchema = z.object({
  bannerId: z.string().regex(SAFE_IDENTIFIER),
  message: z
    .string()
    .min(1)
    .max(MAX_MESSAGE_LENGTH * 2)
    .refine((value) => value.trim() !== '')
    .refine((value) => Array.from(value).length <= MAX_MESSAGE_LENGTH),
  displayFrom: date,
  displayTo: z
    .preprocess((value) => (value == null ? undefined : value), date.optional())
    .catch(undefined),
});

export function popupResponse(row: ActivePopupRecord | null, dismissed: boolean): TPopup | null {
  if (row == null) {
    return null;
  }
  const result = popupSchema.safeParse(row);
  return result.success ? { ...result.data, dismissed } : null;
}

export function createPopupHandlers(deps: PopupHandlersDeps): {
  get: (req: ServerRequest, res: Response) => Promise<Response>;
  dismiss: (req: ServerRequest, res: Response) => Promise<Response>;
} {
  async function get(req: ServerRequest, res: Response): Promise<Response> {
    res.set('Cache-Control', 'private, no-store');
    const user = req.user;
    const userId = user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    try {
      const row = await deps.getActivePopup();
      const dismissed = user.dismissedPopupIds?.includes(row?.bannerId ?? '') === true;
      const popup = popupResponse(row, dismissed);
      if (row != null && popup == null) {
        logger.warn('[Popup] Ignored an invalid active popup record');
      }
      return res.status(200).json({ popup });
    } catch (error) {
      logger.error('[Popup] Failed to load popup', error);
      return res.status(500).json({ message: 'Failed to load popup' });
    }
  }

  async function dismiss(req: ServerRequest, res: Response): Promise<Response> {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    const { bannerId } = req.params as { bannerId?: string };
    if (typeof bannerId !== 'string' || !SAFE_IDENTIFIER.test(bannerId)) {
      return res.status(400).json({ message: 'Invalid popup identifier' });
    }
    try {
      if (!(await deps.popupExists(bannerId))) {
        return res.status(404).json({ message: 'Popup not found' });
      }
      if (!(await deps.dismissPopupForUser(userId, bannerId))) {
        return res.status(401).json({ message: 'Unauthorized' });
      }
      return res.status(200).json({ ok: true });
    } catch (error) {
      logger.error('[Popup] Failed to dismiss popup', error);
      return res.status(500).json({ message: 'Failed to dismiss popup' });
    }
  }

  return { get, dismiss };
}
