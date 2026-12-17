import { Schema } from 'mongoose';
import type { IBanner } from '~/types/banner';

const bannerSchema: Schema<IBanner> = new Schema<IBanner>(
  {
    bannerId: {
      type: String,
      required: true,
    },
    message: {
      type: String,
      required: true,
    },
    displayFrom: {
      type: Date,
      required: true,
      default: Date.now,
    },
    displayTo: {
      type: Date,
    },
    type: {
      type: String,
      enum: ['banner', 'popup'],
      default: 'banner',
    },
    isPublic: {
      type: Boolean,
      default: false,
    },
    persistable: {
      type: Boolean,
      default: false,
    },
    tenantId: {
      type: String,
      index: true,
    },
  },
  { timestamps: true },
);

bannerSchema.index({ tenantId: 1, type: 1, displayFrom: -1, _id: -1 });
bannerSchema.index({ tenantId: 1, type: 1, bannerId: 1 });

export default bannerSchema;
