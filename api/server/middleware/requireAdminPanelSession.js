const cookie = require('cookie');
const { logger, runAsSystem } = require('@librechat/data-schemas');
const { createAdminPanelSessionGuard } = require('@librechat/api');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { findSession, getUserById } = require('~/models');

module.exports = createAdminPanelSessionGuard({
  parseCookie: cookie.parse,
  findSession,
  getUserById,
  runAsSystem,
  hasCapability,
  warn: (message) => logger.warn(message),
});
