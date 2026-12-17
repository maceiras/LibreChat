import type { Model } from 'mongoose';
import type { IBanner, IUser, ActivePopupRecord } from '~/types';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import logger from '~/config/winston';

export function createBannerMethods(mongoose: typeof import('mongoose')): {
  getBanner: (user?: IUser | null) => Promise<IBanner | null>;
  getActivePopup: (now?: Date) => Promise<ActivePopupRecord | null>;
  popupExists: (bannerId: string) => Promise<boolean>;
} {
  /**
   * Retrieves the current active banner.
   */
  async function getBanner(user?: IUser | null): Promise<IBanner | null> {
    try {
      const Banner = mongoose.models.Banner as Model<IBanner>;
      const now = new Date();
      const banner = (await Banner.findOne({
        displayFrom: { $lte: now },
        $or: [{ displayTo: { $gte: now } }, { displayTo: null }],
        type: 'banner',
      }).lean()) as IBanner | null;

      if (!banner || banner.isPublic || user != null) {
        return banner;
      }

      return null;
    } catch (error) {
      logger.error('[getBanners] Error getting banners', error);
      throw new Error('Error getting banners');
    }
  }

  async function getActivePopup(now = new Date()): Promise<ActivePopupRecord | null> {
    const Banner = mongoose.models.Banner as Model<IBanner>;
    return Banner.findOne({
      ...tenantPartitionFilter('getActivePopup'),
      type: 'popup',
      displayFrom: { $lte: now },
      $and: [{ $or: [{ displayTo: { $gte: now } }, { displayTo: null }] }],
    })
      .select('bannerId message displayFrom displayTo -_id')
      .sort({ displayFrom: -1, _id: -1 })
      .lean<ActivePopupRecord>();
  }

  async function popupExists(bannerId: string): Promise<boolean> {
    const Banner = mongoose.models.Banner as Model<IBanner>;
    return (
      (await Banner.exists({
        ...tenantPartitionFilter('popupExists'),
        type: 'popup',
        bannerId,
      })) != null
    );
  }

  return { getBanner, getActivePopup, popupExists };
}

export type BannerMethods = ReturnType<typeof createBannerMethods>;
