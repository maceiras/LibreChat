import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { createBannerModel } from '~/models/banner';
import { createBannerMethods } from './banner';

const db = new mongoose.Mongoose();
db.set('autoIndex', false);
db.set('autoCreate', false);
const Banner = createBannerModel(db);
const methods = createBannerMethods(db);
const now = new Date('2026-12-17T12:00:00.000Z');
let mongo: MongoMemoryServer;

const inTenant = <T>(tenantId: string, operation: () => Promise<T>): Promise<T> =>
  tenantStorage.run({ tenantId }, operation);
const popup = (overrides = {}) => ({
  bannerId: 'popup-1',
  message: 'New release',
  type: 'popup',
  displayFrom: new Date('2026-12-17T10:00:00.000Z'),
  displayTo: new Date('2026-12-18T10:00:00.000Z'),
  isPublic: false,
  persistable: false,
  ...overrides,
});

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await db.connect(mongo.getUri());
  await Banner.createIndexes();
});

afterAll(async () => {
  await db.disconnect();
  await mongo.stop();
});

beforeEach(async () => Banner.deleteMany({}));

describe('popup persistence', () => {
  it('selects the latest active popup and ignores banners and inactive records', async () => {
    await inTenant('tenant-a', async () => {
      await Banner.create([
        popup({ bannerId: 'old', displayFrom: new Date('2026-12-16T10:00:00.000Z') }),
        popup({ bannerId: 'banner', type: 'banner' }),
        popup({ bannerId: 'future', displayFrom: new Date('2026-12-17T13:00:00.000Z') }),
        popup({ bannerId: 'expired', displayTo: new Date('2026-12-17T11:59:59.000Z') }),
        popup({ bannerId: 'latest', displayFrom: new Date('2026-12-17T11:30:00.000Z') }),
      ]);
      await expect(methods.getActivePopup(now)).resolves.toMatchObject({ bannerId: 'latest' });
    });
  });

  it('uses _id as the deterministic tie breaker', async () => {
    await inTenant('tenant-a', async () => {
      await Banner.create(popup({ bannerId: 'first' }));
      await Banner.create(popup({ bannerId: 'second' }));
      await expect(methods.getActivePopup(now)).resolves.toMatchObject({ bannerId: 'second' });
    });
  });

  it('isolates reused banner ids by tenant for reads and existence checks', async () => {
    await inTenant('tenant-a', async () => Banner.create(popup({ message: 'Tenant A' })));
    await inTenant('tenant-b', async () => Banner.create(popup({ message: 'Tenant B' })));

    await inTenant('tenant-a', async () => {
      await expect(methods.getActivePopup(now)).resolves.toMatchObject({ message: 'Tenant A' });
      await expect(methods.popupExists('popup-1')).resolves.toBe(true);
    });
    await inTenant('tenant-b', async () => {
      await expect(methods.getActivePopup(now)).resolves.toMatchObject({ message: 'Tenant B' });
      await expect(methods.popupExists('popup-1')).resolves.toBe(true);
    });
    await inTenant('tenant-c', async () => {
      await expect(methods.getActivePopup(now)).resolves.toBeNull();
      await expect(methods.popupExists('popup-1')).resolves.toBe(false);
    });
  });

  it('keeps system reads in the tenantless deployment partition', async () => {
    await Banner.create(popup({ bannerId: 'deployment', message: 'Deployment' }));
    await inTenant('tenant-a', async () =>
      Banner.create(
        popup({
          bannerId: 'tenant-only',
          message: 'Tenant A',
          displayFrom: new Date('2026-12-17T11:00:00.000Z'),
        }),
      ),
    );

    await runAsSystem(async () => {
      await expect(methods.getActivePopup(now)).resolves.toMatchObject({
        bannerId: 'deployment',
      });
      await expect(methods.popupExists('deployment')).resolves.toBe(true);
      await expect(methods.popupExists('tenant-only')).resolves.toBe(false);
    });
  });

  it('defines indexes for active selection and dismissal verification', async () => {
    expect(await Banner.listIndexes()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: { tenantId: 1, type: 1, displayFrom: -1, _id: -1 } }),
        expect.objectContaining({ key: { tenantId: 1, type: 1, bannerId: 1 } }),
      ]),
    );
  });
});
