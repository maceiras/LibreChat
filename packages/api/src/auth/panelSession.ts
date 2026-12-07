import { SystemCapabilities } from '@librechat/data-schemas';
import { SystemRoles, isTwoFactorPolicyProvider } from 'librechat-data-provider';
import type { SystemCapability } from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';
import { getSignedRefreshCredential } from './signedCredential';
import { isTokenRetired } from './twoFactor';

export const ADMIN_PANEL_USER_PROJECTION: string =
  '_id provider role tenantId idOnTheSource twoFactorEnabled twoFactorEnrolledAt ' +
  'credentialsChangedAt +agentTriggerDeletionStartedAt';

type DocumentId = string | { toString(): string };

interface AdminPanelUser {
  _id: DocumentId;
  provider?: string | null;
  role?: string | null;
  tenantId?: string | null;
  idOnTheSource?: string | null;
  twoFactorEnabled?: boolean;
  twoFactorEnrolledAt?: Date | string | null;
  credentialsChangedAt?: Date | string | null;
  agentTriggerDeletionStartedAt?: Date | string | null;
}

interface AdminPanelSession {
  _id: DocumentId;
}

interface CapabilityUser {
  id: string;
  role: string;
  idOnTheSource?: string | null;
}

export interface AdminPanelSessionDependencies {
  parseCookie: (header: string) => Record<string, string>;
  findSession: (filter: {
    userId: string;
    refreshToken: string;
  }) => Promise<AdminPanelSession | null>;
  getUserById: (userId: string, projection: string) => Promise<AdminPanelUser | null>;
  runAsSystem: <T>(fn: () => Promise<T>) => Promise<T>;
  hasCapability: (user: CapabilityUser, capability: SystemCapability) => Promise<boolean>;
  warn: (message: string) => void;
}

function requestUserId(req: Request): string | undefined {
  const user = req.user as { id?: DocumentId; _id?: DocumentId } | undefined;
  const id = user?.id ?? user?._id;
  return id == null ? undefined : id.toString();
}

function unauthorized(res: Response): void {
  res.status(401).json({ message: 'Unauthorized' });
}

function forbidden(res: Response): void {
  res.status(403).json({ message: 'Forbidden' });
}

/**
 * Proves that the browser still owns a live local LibreChat session belonging to the same user
 * as any authenticated bearer, then applies the panel's deliberately narrower administrator
 * policy. The refresh token is read-only here: normal rotation remains owned by `/api/auth/refresh`.
 */
export function createAdminPanelSessionGuard(deps: AdminPanelSessionDependencies) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    res.set('Cache-Control', 'no-store');

    let parsed: Record<string, string>;
    try {
      parsed = deps.parseCookie(req.headers.cookie ?? '');
    } catch {
      unauthorized(res);
      return;
    }

    const refreshToken = parsed.refreshToken;
    const verified = getSignedRefreshCredential(refreshToken);
    if (!verified) {
      unauthorized(res);
      return;
    }

    const bearerUserId = requestUserId(req);
    if (bearerUserId != null && bearerUserId !== verified.userId) {
      unauthorized(res);
      return;
    }

    try {
      const [session, user] = await deps.runAsSystem(() =>
        Promise.all([
          deps.findSession({ userId: verified.userId, refreshToken }),
          deps.getUserById(verified.userId, ADMIN_PANEL_USER_PROJECTION),
        ]),
      );
      if (!session) {
        unauthorized(res);
        return;
      }

      if (!user || user.agentTriggerDeletionStartedAt != null || isTokenRetired(verified, user)) {
        unauthorized(res);
        return;
      }

      const userId = user._id.toString();
      if (userId !== verified.userId || (bearerUserId != null && bearerUserId !== userId)) {
        unauthorized(res);
        return;
      }

      if (
        user.role !== SystemRoles.ADMIN ||
        !isTwoFactorPolicyProvider(user.provider) ||
        user.tenantId != null
      ) {
        forbidden(res);
        return;
      }

      const hasAdminAccess = await deps.hasCapability(
        {
          id: userId,
          role: user.role,
          idOnTheSource: user.idOnTheSource ?? null,
        },
        SystemCapabilities.ACCESS_ADMIN,
      );
      if (!hasAdminAccess) {
        forbidden(res);
        return;
      }

      if (user.twoFactorEnabled !== true) {
        res.status(403).json({
          code: 'PANEL_MFA_REQUIRED',
          message: 'Multi-factor authentication is required for admin panel access.',
        });
        return;
      }

      res.locals.panelSessionUserId = userId;
      res.locals.panelSessionId = session._id.toString();
      next();
    } catch {
      deps.warn('[adminPanelSession] live session validation unavailable');
      res.status(503).json({ message: 'Panel session validation is temporarily unavailable.' });
    }
  };
}
