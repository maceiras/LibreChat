import type { ActivePopupRecord } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ServerRequest } from '~/types';
import { createPopupHandlers, popupResponse } from './handlers';

const active = (overrides: Record<string, unknown> = {}): ActivePopupRecord =>
  ({
    bannerId: 'popup-1',
    message: '<p>Discover the <strong>new workspace</strong>.</p>',
    displayFrom: new Date('2026-12-17T10:00:00.000Z'),
    ...overrides,
  }) as ActivePopupRecord;

const req = (overrides = {}) =>
  ({ user: { id: 'user-1' }, params: {}, query: {}, body: {}, ...overrides }) as ServerRequest;

interface TestResponse {
  statusCode: number;
  body: unknown;
  set: jest.Mock;
  status: jest.Mock;
  json: jest.Mock;
}

function res(): Response & TestResponse {
  const value: TestResponse = {
    statusCode: 200,
    body: undefined as unknown,
    set: jest.fn(),
    status: jest.fn((code: number): TestResponse => {
      value.statusCode = code;
      return value;
    }),
    json: jest.fn((body: unknown): TestResponse => {
      value.body = body;
      return value;
    }),
  };
  value.set.mockReturnValue(value);
  return value as unknown as Response & TestResponse;
}

function setup(overrides = {}) {
  const deps = {
    getActivePopup: jest.fn().mockResolvedValue(active()),
    popupExists: jest.fn().mockResolvedValue(true),
    dismissPopupForUser: jest.fn().mockResolvedValue(true),
    ...overrides,
  };
  return { handlers: createPopupHandlers(deps), deps };
}

describe('popupResponse', () => {
  it('projects safe fields and ISO dates', () => {
    expect(popupResponse(active(), false)).toEqual({
      bannerId: 'popup-1',
      message: '<p>Discover the <strong>new workspace</strong>.</p>',
      dismissed: false,
      displayFrom: '2026-12-17T10:00:00.000Z',
    });
  });

  it.each([
    { message: '   ' },
    { message: 'x'.repeat(10_001) },
    { bannerId: '../popup' },
    { displayFrom: 'invalid' },
  ])('rejects invalid required legacy data', (overrides) => {
    expect(popupResponse(active(overrides), false)).toBeNull();
  });
});

describe('createPopupHandlers', () => {
  it('serves the authenticated account without shared caching', async () => {
    const { handlers, deps } = setup();
    const response = res();
    await handlers.get(req({ user: { id: 'user-1', dismissedPopupIds: ['popup-1'] } }), response);
    expect(deps.getActivePopup).toHaveBeenCalledWith();
    expect(response.set).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(response.body).toEqual({
      popup: expect.objectContaining({ bannerId: 'popup-1', dismissed: true }),
    });
  });

  it('requires authentication at the handler boundary', async () => {
    const { handlers, deps } = setup();
    const response = res();
    await handlers.get(req({ user: undefined }), response);
    expect(response.statusCode).toBe(401);
    expect(deps.getActivePopup).not.toHaveBeenCalled();
  });

  it('records a validated dismissal', async () => {
    const { handlers, deps } = setup();
    const response = res();
    await handlers.dismiss(req({ params: { bannerId: 'popup-1' } }), response);
    expect(deps.popupExists).toHaveBeenCalledWith('popup-1');
    expect(deps.dismissPopupForUser).toHaveBeenCalledWith('user-1', 'popup-1');
    expect(response.body).toEqual({ ok: true });
  });

  it('rejects invalid and unknown announcement ids', async () => {
    const { handlers, deps } = setup();
    const invalid = res();
    await handlers.dismiss(req({ params: { bannerId: '../popup' } }), invalid);
    expect(invalid.statusCode).toBe(400);
    expect(deps.popupExists).not.toHaveBeenCalled();

    deps.popupExists.mockResolvedValueOnce(false);
    const missing = res();
    await handlers.dismiss(req({ params: { bannerId: 'missing' } }), missing);
    expect(missing.statusCode).toBe(404);
  });

  it('returns safe errors when storage fails', async () => {
    const { handlers } = setup({
      getActivePopup: jest.fn().mockRejectedValue(new Error('private database detail')),
    });
    const response = res();
    await handlers.get(req(), response);
    expect(response.statusCode).toBe(500);
    expect(response.body).toEqual({ message: 'Failed to load popup' });
  });
});
