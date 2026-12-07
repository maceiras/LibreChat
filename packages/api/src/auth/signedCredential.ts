import jwt, { type JwtPayload } from 'jsonwebtoken';
import type { TwoFactorTokenCredential } from './twoFactor';

const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;

/** Reads a locally signed refresh credential without rotating or otherwise mutating its session. */
export function getSignedRefreshCredential(
  token: string | undefined,
  secret: string | undefined = process.env.JWT_REFRESH_SECRET,
): TwoFactorTokenCredential | null {
  if (!token || !secret) {
    return null;
  }
  try {
    const payload = jwt.verify(token, secret) as JwtPayload;
    return typeof payload.id === 'string' && OBJECT_ID_PATTERN.test(payload.id)
      ? { userId: payload.id, issuedAt: payload.iat, issuedAtMs: payload.issuedAtMs }
      : null;
  } catch {
    return null;
  }
}
