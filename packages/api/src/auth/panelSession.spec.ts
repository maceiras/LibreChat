import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { SystemRoles } from 'librechat-data-provider';
import { SystemCapabilities } from '@librechat/data-schemas';
import {
  ADMIN_PANEL_USER_PROJECTION,
  createAdminPanelSessionGuard,
  type AdminPanelSessionDependencies,
} from './panelSession';

const USER_ID = '507f1f77bcf86cd799439011';
const OTHER_USER_ID = '507f191e810c19729de860ea';
const SESSION_ID = '507f1f77bcf86cd799439012';
const SECRET = 'panel-session-test-secret';

const parseCookie = (header: string): Record<string, string> =>
  Object.fromEntries(
    header
      .split(';')
      .map((part) => part.trim().split('='))
      .filter(([key, value]) => key && value)
      .map(([key, value]) => [key, decodeURIComponent(value)]),
  );

describe('createAdminPanelSessionGuard', () => {
  let deps: AdminPanelSessionDependencies;
  let user: Awaited<ReturnType<AdminPanelSessionDependencies['getUserById']>>;
  let session: Awaited<ReturnType<AdminPanelSessionDependencies['findSession']>>;
  let refreshToken: string;

  const createApp = (bearerUserId?: string) => {
    const app = express();
    app.get(
      '/panel-session',
      (req, _res, next) => {
        if (bearerUserId) {
          req.user = { id: bearerUserId } as Express.User;
        }
        next();
      },
      createAdminPanelSessionGuard(deps),
      (_req, res) => {
        res.status(200).json({
          userId: res.locals.panelSessionUserId,
          sessionId: res.locals.panelSessionId,
        });
      },
    );
    return app;
  };

  beforeEach(() => {
    process.env.JWT_REFRESH_SECRET = SECRET;
    user = {
      _id: USER_ID,
      provider: 'local',
      role: SystemRoles.ADMIN,
      twoFactorEnabled: true,
    };
    session = { _id: SESSION_ID };
    refreshToken = jwt.sign(
      { id: USER_ID, sessionId: '507f1f77bcf86cd799439099', issuedAtMs: Date.now() },
      SECRET,
      { expiresIn: '1h' },
    );
    deps = {
      parseCookie,
      findSession: jest.fn(async () => session),
      getUserById: jest.fn(async () => user),
      runAsSystem: jest.fn(async (operation) => operation()),
      hasCapability: jest.fn(async () => true),
      warn: jest.fn(),
    };
  });

  afterAll(() => {
    delete process.env.JWT_REFRESH_SECRET;
  });

  it('returns only the live user and Mongo session identities without rotating the token', async () => {
    const response = await request(createApp())
      .get('/panel-session')
      .set('Cookie', `refreshToken=${encodeURIComponent(refreshToken)}`);

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(response.body).toEqual({ userId: USER_ID, sessionId: SESSION_ID });
    expect(deps.runAsSystem).toHaveBeenCalledTimes(1);
    expect(deps.findSession).toHaveBeenCalledWith({ userId: USER_ID, refreshToken });
    expect(deps.getUserById).toHaveBeenCalledWith(USER_ID, ADMIN_PANEL_USER_PROJECTION);
    expect(deps.hasCapability).toHaveBeenCalledWith(
      { id: USER_ID, role: SystemRoles.ADMIN, idOnTheSource: null },
      SystemCapabilities.ACCESS_ADMIN,
    );
  });

  it('accepts an MFA-enabled LDAP administrator whose session LibreChat issued', async () => {
    user = { ...user!, provider: 'ldap' };

    const response = await request(createApp())
      .get('/panel-session')
      .set('Cookie', `refreshToken=${encodeURIComponent(refreshToken)}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ userId: USER_ID, sessionId: SESSION_ID });
  });

  it.each([
    ['missing cookie', undefined],
    ['invalid signature', 'not-a-token'],
  ])('rejects an %s as unauthenticated', async (_label, token) => {
    const call = request(createApp()).get('/panel-session');
    if (token) {
      call.set('Cookie', `refreshToken=${token}`);
    }
    const response = await call;

    expect(response.status).toBe(401);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({ message: 'Unauthorized' });
    expect(deps.findSession).not.toHaveBeenCalled();
  });

  it('rejects a revoked or expired stored session', async () => {
    session = null;

    const response = await request(createApp())
      .get('/panel-session')
      .set('Cookie', `refreshToken=${encodeURIComponent(refreshToken)}`);

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ message: 'Unauthorized' });
  });

  it('requires the cookie identity to match an authenticated bearer', async () => {
    const response = await request(createApp(OTHER_USER_ID))
      .get('/panel-session')
      .set('Cookie', `refreshToken=${encodeURIComponent(refreshToken)}`);

    expect(response.status).toBe(401);
    expect(deps.findSession).not.toHaveBeenCalled();
  });

  it.each([
    ['a non-admin role', { role: SystemRoles.USER }],
    ['a federated provider', { provider: 'openid' }],
    ['a tenant-scoped administrator', { tenantId: 'tenant-1' }],
  ])('forbids %s', async (_label, override) => {
    user = { ...user!, ...override };

    const response = await request(createApp())
      .get('/panel-session')
      .set('Cookie', `refreshToken=${encodeURIComponent(refreshToken)}`);

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ message: 'Forbidden' });
    expect(deps.hasCapability).not.toHaveBeenCalled();
  });

  it('forbids a strict administrator without access:admin', async () => {
    (deps.hasCapability as jest.Mock).mockResolvedValue(false);

    const response = await request(createApp())
      .get('/panel-session')
      .set('Cookie', `refreshToken=${encodeURIComponent(refreshToken)}`);

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ message: 'Forbidden' });
  });

  it('returns the dedicated MFA enrollment response only for an otherwise eligible admin', async () => {
    user = { ...user!, twoFactorEnabled: false };

    const response = await request(createApp())
      .get('/panel-session')
      .set('Cookie', `refreshToken=${encodeURIComponent(refreshToken)}`);

    expect(response.status).toBe(403);
    expect(response.body).toEqual({
      code: 'PANEL_MFA_REQUIRED',
      message: 'Multi-factor authentication is required for admin panel access.',
    });
  });

  it.each([
    ['a deleted user', null],
    ['a deletion-fenced user', { agentTriggerDeletionStartedAt: new Date() }],
    ['a retired refresh credential', { credentialsChangedAt: new Date(Date.now() + 1000) }],
  ])('rejects %s as unauthenticated', async (_label, override) => {
    user = override == null ? null : { ...user!, ...override };

    const response = await request(createApp())
      .get('/panel-session')
      .set('Cookie', `refreshToken=${encodeURIComponent(refreshToken)}`);

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ message: 'Unauthorized' });
  });

  it('fails closed with 503 when a live-state read is unavailable', async () => {
    (deps.findSession as jest.Mock).mockRejectedValue(new Error('database detail'));

    const response = await request(createApp())
      .get('/panel-session')
      .set('Cookie', `refreshToken=${encodeURIComponent(refreshToken)}`);

    expect(response.status).toBe(503);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      message: 'Panel session validation is temporarily unavailable.',
    });
    expect(deps.warn).toHaveBeenCalledWith(
      '[adminPanelSession] live session validation unavailable',
    );
  });
});
