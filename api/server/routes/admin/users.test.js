const express = require('express');
const request = require('supertest');

const USER_ID = '507f1f77bcf86cd799439011';
const mockCapabilities = {
  ACCESS_ADMIN: 'access:admin',
  READ_USERS: 'read:users',
  MANAGE_USERS: 'manage:users',
};

let mockCanAccessAdmin = true;
let mockCanManageUsers = true;
let mockHasPanelSession = true;
let mockAdminUsersDependencies;

const mockGetAppConfig = jest.fn().mockResolvedValue({ marker: 'app-config' });
const mockRevokeUserCodeEnvironmentWorkers = jest.fn().mockResolvedValue(0);

const mockDeleteUser = jest.fn((req, res) =>
  res.status(202).json({ id: req.params.id, message: 'deletion accepted' }),
);

const mockRequireJwtAuth = jest.fn((req, res, next) => {
  if (req.headers.authorization !== 'Bearer admin') {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  req.user = { id: 'admin-1', role: 'ADMIN' };
  next();
});

const mockRequireAdminPanelSession = jest.fn((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!mockHasPanelSession) {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  next();
});

const mockRequireCapability = jest.fn((capability) => (_req, res, next) => {
  if (capability === mockCapabilities.ACCESS_ADMIN && !mockCanAccessAdmin) {
    return res.status(403).json({ message: 'Forbidden' });
  }
  if (capability === mockCapabilities.MANAGE_USERS && !mockCanManageUsers) {
    return res.status(403).json({ message: 'Forbidden' });
  }
  next();
});

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: mockRequireJwtAuth,
  requireAdminPanelSession: mockRequireAdminPanelSession,
}));

jest.mock('~/server/middleware/roles/capabilities', () => ({
  requireCapability: mockRequireCapability,
}));

jest.mock('@librechat/data-schemas', () => ({
  SystemCapabilities: mockCapabilities,
  runAsSystem: jest.fn((operation) => operation()),
  tenantStorage: { run: jest.fn((_context, operation) => operation()) },
}));

jest.mock('@librechat/api', () => ({
  GenerationJobManager: {},
  openCheckpointDeletion: jest.fn(),
  deleteAllSharedLinksWithCleanup: jest.fn(),
  createErasureResolver: jest.fn(() => jest.fn()),
  createAdminUsersHandlers: jest.fn((dependencies) => {
    mockAdminUsersDependencies = dependencies;
    return {
      listUsers: jest.fn(),
      searchUsers: jest.fn(),
      deleteUser: mockDeleteUser,
    };
  }),
  revokeUserCodeEnvironmentWorkers: mockRevokeUserCodeEnvironmentWorkers,
}));

jest.mock('~/server/services/Agents/triggers', () => ({
  drainAgentTriggerDeliveriesForUser: jest.fn(),
  prepareAgentTriggerUserPurge: jest.fn(),
  cancelAgentTriggerUserPurge: jest.fn(),
  purgeAgentTriggerDeliveriesForUser: jest.fn(),
}));

jest.mock('~/server/services/Files/process', () => ({ processDeleteRequest: jest.fn() }));
jest.mock('~/server/services/Config/getCachedTools', () => ({ invalidateCachedTools: jest.fn() }));
jest.mock('~/config', () => ({
  getMCPManager: jest.fn(),
  getMCPServersRegistry: jest.fn(),
}));
jest.mock('~/server/services/MCP/oauthCleanup', () => ({ maybeUninstallOAuthMCP: jest.fn() }));
jest.mock('~/server/services/Endpoints/agents/subagentThreadStore', () => ({
  cancelAndDrainForOwner: jest.fn(),
}));
jest.mock('~/server/services/Schedules', () => ({
  quiesceUserSchedules: jest.fn(),
  restoreUserSchedulesFromDeletion: jest.fn(),
}));
jest.mock('~/models', () => ({}));
jest.mock('~/server/services/Config', () => ({
  getAppConfig: mockGetAppConfig,
  invalidateConfigCaches: jest.fn(),
  invalidateCodeEnvironmentConfigCache: jest.fn(),
}));

function createApp() {
  const app = express();
  app.use('/api/admin/users', require('./users'));
  return app;
}

describe('admin user routes', () => {
  let app;

  beforeAll(() => {
    app = createApp();
  });

  beforeEach(() => {
    mockCanAccessAdmin = true;
    mockCanManageUsers = true;
    mockHasPanelSession = true;
  });

  it('rejects an unauthenticated deletion before checking permissions', async () => {
    const response = await request(app).delete(`/api/admin/users/${USER_ID}`);

    expect(response.status).toBe(401);
    expect(mockDeleteUser).not.toHaveBeenCalled();
  });

  it('requires the manage-users capability', async () => {
    mockCanManageUsers = false;

    const response = await request(app)
      .delete(`/api/admin/users/${USER_ID}`)
      .set('authorization', 'Bearer admin');

    expect(response.status).toBe(403);
    expect(mockDeleteUser).not.toHaveBeenCalled();
  });

  it('requires the same live panel session after bearer authentication', async () => {
    mockHasPanelSession = false;

    const response = await request(app)
      .delete(`/api/admin/users/${USER_ID}`)
      .set('authorization', 'Bearer admin');

    expect(response.status).toBe(401);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(mockDeleteUser).not.toHaveBeenCalled();
  });

  it('requires access to the admin API before checking route permissions', async () => {
    mockCanAccessAdmin = false;

    const response = await request(app)
      .delete(`/api/admin/users/${USER_ID}`)
      .set('authorization', 'Bearer admin');

    expect(response.status).toBe(403);
    expect(mockDeleteUser).not.toHaveBeenCalled();
  });

  it('forwards the authorized request and handler response', async () => {
    const response = await request(app)
      .delete(`/api/admin/users/${USER_ID}`)
      .set('authorization', 'Bearer admin');

    expect(response.status).toBe(202);
    expect(mockDeleteUser).toHaveBeenCalledTimes(1);
    expect(response.body).toEqual({ id: USER_ID, message: 'deletion accepted' });
  });

  it('uses strict worker revocation for admin deletions', async () => {
    await mockAdminUsersDependencies.revokeUserCodeEnvironmentWorkers(USER_ID);

    expect(mockGetAppConfig).toHaveBeenCalledWith({ baseOnly: true });
    expect(mockRevokeUserCodeEnvironmentWorkers).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        appConfig: { marker: 'app-config' },
        throwOnFailure: true,
      }),
    );
  });
});
