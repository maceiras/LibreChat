import type { Model } from 'mongoose';
import type { IMongoFile } from '~/types';
import { getTenantId } from '~/config/tenantContext';
import logger from '~/config/winston';

export class PresetFileUnavailableError extends Error {
  constructor() {
    super('One or more preset files are unavailable');
    this.name = 'PresetFileUnavailableError';
  }
}

interface IPreset {
  user?: string;
  presetId?: string;
  order?: number;
  defaultPreset?: boolean;
  tools?: (string | { pluginKey?: string })[];
  updatedAt?: Date;
  file_ids?: string[];
  [key: string]: unknown;
}

export function createPresetMethods(mongoose: typeof import('mongoose')): {
  getPresets: (
    user: string,
    filter?: Record<string, unknown>,
  ) => Promise<
    | (import('mongoose').FlattenMaps<{
        [x: string]: unknown;
        user?: string | undefined;
        presetId?: string | undefined;
        order?: number | undefined;
        defaultPreset?: boolean | undefined;
        tools?:
          | (
              | string
              | {
                  pluginKey?: string | undefined;
                }
            )[]
          | undefined;
        updatedAt?: Date | undefined;
      }> & {
        _id: import('mongoose').Types.ObjectId;
      } & {
        __v: number;
      })[]
    | {
        message: string;
      }
  >;
  savePreset: (
    user: string,
    {
      presetId,
      newPresetId,
      defaultPreset,
      ...preset
    }: {
      presetId?: string;
      newPresetId?: string;
      defaultPreset?: boolean;
      [key: string]: unknown;
    },
  ) => Promise<
    | IPreset
    | {
        message: string;
      }
  >;
  deletePresets: (
    user: string,
    filter?: Record<string, unknown>,
  ) => Promise<import('mongodb').DeleteResult>;
} {
  /**
   * Retrieves all presets for a user, sorted by order then updatedAt.
   */
  async function getPresets(
    user: string,
    filter: Record<string, unknown> = {},
  ): Promise<
    | (import('mongoose').FlattenMaps<{
        [x: string]: unknown;
        user?: string | undefined;
        presetId?: string | undefined;
        order?: number | undefined;
        defaultPreset?: boolean | undefined;
        tools?:
          | (
              | string
              | {
                  pluginKey?: string | undefined;
                }
            )[]
          | undefined;
        updatedAt?: Date | undefined;
      }> & {
        _id: import('mongoose').Types.ObjectId;
      } & {
        __v: number;
      })[]
    | {
        message: string;
      }
  > {
    try {
      const Preset = mongoose.models.Preset as Model<IPreset>;
      const presets = await Preset.find({ ...filter, user }).lean();
      const defaultValue = 10000;

      presets.sort((a, b) => {
        const orderA = a.order !== undefined ? a.order : defaultValue;
        const orderB = b.order !== undefined ? b.order : defaultValue;

        if (orderA !== orderB) {
          return orderA - orderB;
        }

        return new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime();
      });

      return presets;
    } catch (error) {
      logger.error('[getPresets] Error getting presets', error);
      return { message: 'Error retrieving presets' };
    }
  }

  /**
   * Saves a preset. Handles default preset logic and tool normalization.
   */
  async function savePreset(
    user: string,
    {
      presetId,
      newPresetId,
      defaultPreset,
      ...preset
    }: {
      presetId?: string;
      newPresetId?: string;
      defaultPreset?: boolean;
      [key: string]: unknown;
    },
  ): Promise<
    | IPreset
    | {
        message: string;
      }
  > {
    try {
      const Preset = mongoose.models.Preset as Model<IPreset>;
      const File = mongoose.models.File as Model<IMongoFile>;
      const setter: Record<string, unknown> = { $set: {} };
      const { user: _unusedUser, ...cleanPreset } = preset;
      const update: Record<string, unknown> = { presetId, ...cleanPreset };
      const fileIds = Array.isArray(cleanPreset.file_ids)
        ? [
            ...new Set(
              cleanPreset.file_ids.filter(
                (fileId): fileId is string => typeof fileId === 'string' && fileId.length > 0,
              ),
            ),
          ]
        : [];
      const unavailableFileIds = async (): Promise<string[]> => {
        if (fileIds.length === 0) return [];
        const available = new Set(
          await File.distinct('file_id', {
            file_id: { $in: fileIds },
            user,
            tenantId: getTenantId() ?? null,
            'storageOperations.deletionPending': { $ne: true },
            'storageOperations.deleting': { $exists: false },
          }),
        );
        return fileIds.filter((fileId) => !available.has(fileId));
      };
      if ((await unavailableFileIds()).length > 0) {
        throw new PresetFileUnavailableError();
      }
      if (preset.tools && Array.isArray(preset.tools)) {
        update.tools =
          (preset.tools as Array<string | { pluginKey?: string }>)
            .map((tool) => (typeof tool === 'object' && tool?.pluginKey ? tool.pluginKey : tool))
            .filter((toolName) => typeof toolName === 'string') ?? [];
      }
      if (newPresetId) {
        update.presetId = newPresetId;
      }

      if (defaultPreset) {
        update.defaultPreset = defaultPreset;
        update.order = 0;

        /** One write demotes every other default, instead of a read then a by-id update. */
        await Preset.updateMany(
          { user, defaultPreset: true, ...(presetId != null && { presetId: { $ne: presetId } }) },
          { $unset: { defaultPreset: '', order: '' } },
        );
      } else if (defaultPreset === false) {
        update.defaultPreset = undefined;
        update.order = undefined;
        setter['$unset'] = { defaultPreset: '', order: '' };
      }

      setter.$set = update;
      const saved = await Preset.findOneAndUpdate({ presetId, user }, setter, {
        new: true,
        upsert: true,
      });
      const unavailable = await unavailableFileIds();
      if (unavailable.length > 0) {
        /* Pulling only the unavailable ids is safe against concurrent preset
         * edits: it neither replaces their fields nor deletes their document. */
        await Preset.updateOne(
          { _id: saved._id, file_ids: { $in: unavailable } },
          { $pullAll: { file_ids: unavailable } },
        );
        throw new PresetFileUnavailableError();
      }
      return saved;
    } catch (error) {
      if (error instanceof PresetFileUnavailableError) throw error;
      logger.error('[savePreset] Error saving preset', error);
      return { message: 'Error saving preset' };
    }
  }

  /**
   * Deletes presets matching the given filter for a user.
   */
  async function deletePresets(
    user: string,
    filter: Record<string, unknown> = {},
  ): Promise<import('mongodb').DeleteResult> {
    const Preset = mongoose.models.Preset as Model<IPreset>;
    const deleteCount = await Preset.deleteMany({ ...filter, user });
    return deleteCount;
  }

  return {
    getPresets,
    savePreset,
    deletePresets,
  };
}

export type PresetMethods = ReturnType<typeof createPresetMethods>;
