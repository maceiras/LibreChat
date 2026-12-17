const express = require('express');
const request = require('supertest');

const mockGetBanner = jest.fn().mockResolvedValue(null);
const mockGetActivePopup = jest.fn();
const mockPopupExists = jest.fn();
const mockDismissPopupForUser = jest.fn();
const mockRequireJwtAuth = jest.fn((req, _res, next) => {
  req.user = { id: 'user-1' };
  next();
});
const mockOptionalJwtAuth = jest.fn((_req, _res, next) => next());
const mockPopupHandlers = {
  get: jest.fn((_req, res) => res.json({ popup: null })),
  dismiss: jest.fn((_req, res) => res.json({ ok: true })),
};
const mockCreatePopupHandlers = jest.fn(() => mockPopupHandlers);

jest.mock('@librechat/data-schemas', () => ({ logger: { error: jest.fn() } }));
jest.mock('@librechat/api', () => ({ createPopupHandlers: mockCreatePopupHandlers }));
jest.mock('~/models', () => ({
  getBanner: mockGetBanner,
  getActivePopup: mockGetActivePopup,
  popupExists: mockPopupExists,
  dismissPopupForUser: mockDismissPopupForUser,
}));
jest.mock('~/server/middleware', () => ({ requireJwtAuth: mockRequireJwtAuth }));
jest.mock('~/server/middleware/optionalJwtAuth', () => mockOptionalJwtAuth);

function app() {
  const server = express();
  server.use('/api/banner', require('./banner'));
  return server;
}

describe('banner routes', () => {
  beforeEach(() => jest.clearAllMocks());

  it('wires popup storage and protects both popup routes with JWT auth', async () => {
    const server = app();
    expect(mockCreatePopupHandlers).toHaveBeenCalledWith({
      getActivePopup: mockGetActivePopup,
      popupExists: mockPopupExists,
      dismissPopupForUser: mockDismissPopupForUser,
    });

    await request(server).get('/api/banner/popup').expect(200, { popup: null });
    await request(server).post('/api/banner/popup/popup-1/dismiss').expect(200, { ok: true });

    expect(mockRequireJwtAuth).toHaveBeenCalledTimes(2);
    expect(mockPopupHandlers.get).toHaveBeenCalledTimes(1);
    expect(mockPopupHandlers.dismiss).toHaveBeenCalledTimes(1);
    expect(mockOptionalJwtAuth).not.toHaveBeenCalled();
  });

  it('keeps the classic banner route on optional authentication', async () => {
    await request(app()).get('/api/banner').expect(200);
    expect(mockOptionalJwtAuth).toHaveBeenCalledTimes(1);
    expect(mockRequireJwtAuth).not.toHaveBeenCalled();
    expect(mockGetBanner).toHaveBeenCalledTimes(1);
  });
});
