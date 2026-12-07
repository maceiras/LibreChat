import type { HydratedDocument, Model, Types } from 'mongoose';
import type { IConversation, IMessage } from '~/types';

export interface IConversationRetentionJob {
  _id: string;
  userId: string;
  tenantId: string | null;
  rootConversationId: string;
  cutoff: Date;
  conversationIds: string[];
  attempts: number;
  retryAt: Date;
  claimToken?: string;
  claimExpiresAt?: Date;
  deletedAt?: Date;
  lastErrorCode?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export type ConversationRetentionJob = Omit<IConversationRetentionJob, '_id'> & { id: string };

export interface InactiveConversationCursor {
  updatedAt: Date;
  id: string;
}

export interface InactiveConversationCandidate {
  userId: string;
  tenantId: string | null;
  rootConversationId: string;
  updatedAt: Date;
  cursor: InactiveConversationCursor;
}

export type InactiveConversationLineage =
  | { status: 'missing' }
  | { status: 'active' }
  | {
      status: 'eligible';
      userId: string;
      tenantId: string | null;
      rootConversationId: string;
      conversationIds: string[];
    };

export interface ConversationRetentionMethods {
  listInactiveConversationCandidates(input: {
    cutoff: Date;
    cursor?: InactiveConversationCursor;
    limit: number;
  }): Promise<InactiveConversationCandidate[]>;
  previewInactiveConversationLineage(input: {
    userId: string;
    tenantId: string | null;
    rootConversationId: string;
    cutoff: Date;
  }): Promise<InactiveConversationLineage>;
  claimInactiveConversationLineage(input: {
    intentId: string;
    userId: string;
    tenantId: string | null;
    rootConversationId: string;
    cutoff: Date;
    claimedAt: Date;
  }): Promise<InactiveConversationLineage>;
  releaseInactiveConversationLineageClaim(input: {
    intentId: string;
    userId: string;
    tenantId: string | null;
  }): Promise<void>;
  beginConversationRetentionJob(input: {
    userId: string;
    tenantId: string | null;
    rootConversationId: string;
    cutoff: Date;
    conversationIds: string[];
    now: Date;
  }): Promise<ConversationRetentionJob>;
  listConversationRetentionJobs(now: Date, limit: number): Promise<ConversationRetentionJob[]>;
  claimConversationRetentionJob(input: {
    id: string;
    claimToken: string;
    now: Date;
    claimExpiresAt: Date;
  }): Promise<ConversationRetentionJob | null>;
  appendConversationRetentionIds(input: {
    id: string;
    claimToken: string;
    conversationIds: string[];
  }): Promise<boolean>;
  markConversationRetentionDeleted(input: {
    id: string;
    claimToken: string;
    conversationIds: string[];
    deletedAt: Date;
  }): Promise<boolean>;
  deferConversationRetentionJob(input: {
    id: string;
    claimToken: string;
    retryAt: Date;
    errorCode: string;
  }): Promise<boolean>;
  cancelConversationRetentionJob(id: string, claimToken: string): Promise<boolean>;
  completeConversationRetentionJob(id: string, claimToken: string): Promise<boolean>;
  deleteConversationRetentionJobsForUser(userId: string): Promise<number>;
}

type LineageRow = Pick<
  IConversation,
  'conversationId' | 'tenantId' | 'updatedAt' | 'retentionDeletion'
>;

function jobView(job: HydratedDocument<IConversationRetentionJob>): ConversationRetentionJob {
  const value = job.toObject();
  return { ...value, id: job._id };
}

export function createConversationRetentionMethods(
  mongoose: typeof import('mongoose'),
): ConversationRetentionMethods {
  const jobModel = () =>
    mongoose.models.ConversationRetentionJob as Model<IConversationRetentionJob>;
  const conversationModel = () => mongoose.models.Conversation as Model<IConversation>;

  async function listInactiveConversationCandidates(
    input: Parameters<ConversationRetentionMethods['listInactiveConversationCandidates']>[0],
  ): Promise<InactiveConversationCandidate[]> {
    const cursorQuery = input.cursor
      ? {
          $or: [
            { updatedAt: { $gt: input.cursor.updatedAt } },
            {
              updatedAt: input.cursor.updatedAt,
              _id: { $gt: new mongoose.Types.ObjectId(input.cursor.id) },
            },
          ],
        }
      : {};
    const rows = await conversationModel()
      .find({
        subagentThread: { $exists: false },
        retentionDeletion: { $exists: false },
        updatedAt: { $lt: input.cutoff },
        ...cursorQuery,
      })
      .select('user tenantId conversationId updatedAt')
      .sort({ updatedAt: 1, _id: 1 })
      .limit(input.limit)
      .lean<
        Array<
          Pick<IConversation, 'user' | 'tenantId' | 'conversationId' | 'updatedAt'> & {
            _id: Types.ObjectId;
          }
        >
      >();
    return rows.map((row) => ({
      userId: row.user as string,
      tenantId: row.tenantId ?? null,
      rootConversationId: row.conversationId,
      updatedAt: row.updatedAt as Date,
      cursor: { updatedAt: row.updatedAt as Date, id: row._id.toString() },
    }));
  }

  async function readLineage(input: {
    userId: string;
    tenantId: string | null;
    rootConversationId: string;
  }): Promise<{ root: LineageRow | null; rows: LineageRow[] }> {
    const Conversation = conversationModel();
    const [root, descendants] = await Promise.all([
      Conversation.findOne({
        user: input.userId,
        tenantId: input.tenantId,
        conversationId: input.rootConversationId,
        subagentThread: { $exists: false },
      })
        .select('conversationId tenantId updatedAt +retentionDeletion')
        .lean<LineageRow>(),
      Conversation.find({
        user: input.userId,
        tenantId: input.tenantId,
        'subagentThread.rootConversationId': input.rootConversationId,
      })
        .select('conversationId tenantId updatedAt +retentionDeletion')
        .lean<LineageRow[]>(),
    ]);
    return { root, rows: root ? [root, ...descendants] : descendants };
  }

  function eligibleLineage(
    input: { userId: string; tenantId: string | null; rootConversationId: string; cutoff: Date },
    root: LineageRow,
    rows: LineageRow[],
  ): InactiveConversationLineage {
    if (rows.some((row) => row.updatedAt == null || row.updatedAt >= input.cutoff)) {
      return { status: 'active' };
    }
    return {
      status: 'eligible',
      userId: input.userId,
      tenantId: input.tenantId,
      rootConversationId: input.rootConversationId,
      conversationIds: rows.map((row) => row.conversationId),
    };
  }

  async function hasRecentMessages(
    userId: string,
    tenantId: string | null,
    conversationIds: string[],
    cutoff: Date,
  ): Promise<boolean> {
    if (conversationIds.length === 0) return false;
    const Message = mongoose.models.Message as Model<IMessage>;
    const recent = await Message.exists({
      user: userId,
      tenantId,
      conversationId: { $in: conversationIds },
      updatedAt: { $gte: cutoff },
    });
    return recent != null;
  }

  async function previewInactiveConversationLineage(
    input: Parameters<ConversationRetentionMethods['previewInactiveConversationLineage']>[0],
  ): Promise<InactiveConversationLineage> {
    const { root, rows } = await readLineage(input);
    if (!root) return { status: 'missing' };
    const result = eligibleLineage(input, root, rows);
    if (
      result.status === 'eligible' &&
      (await hasRecentMessages(input.userId, input.tenantId, result.conversationIds, input.cutoff))
    ) {
      return { status: 'active' };
    }
    return result;
  }

  async function releaseInactiveConversationLineageClaim(input: {
    intentId: string;
    userId: string;
    tenantId: string | null;
  }): Promise<void> {
    await conversationModel().updateMany(
      {
        user: input.userId,
        tenantId: input.tenantId,
        'retentionDeletion.intentId': input.intentId,
      },
      { $unset: { retentionDeletion: 1 } },
      { timestamps: false },
    );
  }

  async function claimInactiveConversationLineage(
    input: Parameters<ConversationRetentionMethods['claimInactiveConversationLineage']>[0],
  ): Promise<InactiveConversationLineage> {
    const Conversation = conversationModel();
    const claim = {
      intentId: input.intentId,
      cutoff: input.cutoff,
      claimedAt: input.claimedAt,
    };
    const root = await Conversation.findOneAndUpdate(
      {
        user: input.userId,
        tenantId: input.tenantId,
        conversationId: input.rootConversationId,
        subagentThread: { $exists: false },
        $or: [
          { 'retentionDeletion.intentId': input.intentId },
          {
            retentionDeletion: { $exists: false },
            updatedAt: { $lt: input.cutoff },
          },
        ],
      },
      { $set: { retentionDeletion: claim } },
      { new: true, timestamps: false },
    )
      .select('conversationId tenantId updatedAt +retentionDeletion')
      .lean<LineageRow>();
    if (!root) {
      const exists = await Conversation.exists({
        user: input.userId,
        tenantId: input.tenantId,
        conversationId: input.rootConversationId,
      });
      return { status: exists ? 'active' : 'missing' };
    }

    await Conversation.updateMany(
      {
        user: input.userId,
        tenantId: input.tenantId,
        'subagentThread.rootConversationId': input.rootConversationId,
        $or: [
          { 'retentionDeletion.intentId': input.intentId },
          {
            retentionDeletion: { $exists: false },
            updatedAt: { $lt: input.cutoff },
          },
        ],
      },
      { $set: { retentionDeletion: claim } },
      { timestamps: false },
    );

    const lineage = await readLineage(input);
    const conversationIds = lineage.rows.map((row) => row.conversationId);
    const crossTenantConflict =
      conversationIds.length > 0
        ? await Conversation.exists({
            user: input.userId,
            conversationId: { $in: conversationIds },
            tenantId: { $ne: input.tenantId },
          })
        : null;
    const blocked =
      lineage.rows.some((row) => row.retentionDeletion?.intentId !== input.intentId) ||
      crossTenantConflict != null ||
      (await hasRecentMessages(input.userId, input.tenantId, conversationIds, input.cutoff));
    if (!lineage.root || blocked) {
      await releaseInactiveConversationLineageClaim(input);
      return { status: lineage.root ? 'active' : 'missing' };
    }
    return {
      status: 'eligible',
      userId: input.userId,
      tenantId: input.tenantId,
      rootConversationId: input.rootConversationId,
      conversationIds,
    };
  }

  async function beginConversationRetentionJob(
    input: Parameters<ConversationRetentionMethods['beginConversationRetentionJob']>[0],
  ): Promise<ConversationRetentionJob> {
    const job = await jobModel().findOneAndUpdate(
      { _id: `${input.tenantId ?? '__tenantless__'}:${input.userId}:${input.rootConversationId}` },
      {
        $setOnInsert: {
          _id: `${input.tenantId ?? '__tenantless__'}:${input.userId}:${input.rootConversationId}`,
          userId: input.userId,
          tenantId: input.tenantId,
          rootConversationId: input.rootConversationId,
          cutoff: input.cutoff,
          attempts: 0,
          retryAt: input.now,
        },
        $addToSet: { conversationIds: { $each: input.conversationIds } },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    );
    if (!job) throw new Error('Conversation retention job was not returned.');
    return jobView(job);
  }

  async function listConversationRetentionJobs(
    now: Date,
    limit: number,
  ): Promise<ConversationRetentionJob[]> {
    const jobs = await jobModel()
      .find({
        retryAt: { $lte: now },
        $or: [{ claimToken: { $exists: false } }, { claimExpiresAt: { $lte: now } }],
      })
      .sort({ retryAt: 1, createdAt: 1, _id: 1 })
      .limit(limit);
    return jobs.map(jobView);
  }

  async function claimConversationRetentionJob(
    input: Parameters<ConversationRetentionMethods['claimConversationRetentionJob']>[0],
  ): Promise<ConversationRetentionJob | null> {
    const job = await jobModel().findOneAndUpdate(
      {
        _id: input.id,
        retryAt: { $lte: input.now },
        $or: [{ claimToken: { $exists: false } }, { claimExpiresAt: { $lte: input.now } }],
      },
      {
        $set: { claimToken: input.claimToken, claimExpiresAt: input.claimExpiresAt },
        $unset: { lastErrorCode: '' },
      },
      { new: true },
    );
    return job ? jobView(job) : null;
  }

  async function appendConversationRetentionIds(
    input: Parameters<ConversationRetentionMethods['appendConversationRetentionIds']>[0],
  ): Promise<boolean> {
    const result = await jobModel().updateOne(
      { _id: input.id, claimToken: input.claimToken },
      { $addToSet: { conversationIds: { $each: input.conversationIds } } },
    );
    return result.matchedCount === 1;
  }

  async function markConversationRetentionDeleted(
    input: Parameters<ConversationRetentionMethods['markConversationRetentionDeleted']>[0],
  ): Promise<boolean> {
    const result = await jobModel().updateOne(
      { _id: input.id, claimToken: input.claimToken },
      {
        $set: { deletedAt: input.deletedAt },
        $addToSet: { conversationIds: { $each: input.conversationIds } },
      },
    );
    return result.matchedCount === 1;
  }

  async function deferConversationRetentionJob(
    input: Parameters<ConversationRetentionMethods['deferConversationRetentionJob']>[0],
  ): Promise<boolean> {
    const result = await jobModel().updateOne(
      { _id: input.id, claimToken: input.claimToken },
      {
        $inc: { attempts: 1 },
        $set: { retryAt: input.retryAt, lastErrorCode: input.errorCode },
        $unset: { claimToken: '', claimExpiresAt: '' },
      },
    );
    return result.matchedCount === 1;
  }

  async function removeClaimed(id: string, claimToken: string): Promise<boolean> {
    const result = await jobModel().deleteOne({ _id: id, claimToken });
    return result.deletedCount === 1;
  }

  async function deleteConversationRetentionJobsForUser(userId: string): Promise<number> {
    const result = await jobModel().deleteMany({ userId });
    return result.deletedCount;
  }

  return {
    listInactiveConversationCandidates,
    previewInactiveConversationLineage,
    claimInactiveConversationLineage,
    releaseInactiveConversationLineageClaim,
    beginConversationRetentionJob,
    listConversationRetentionJobs,
    claimConversationRetentionJob,
    appendConversationRetentionIds,
    markConversationRetentionDeleted,
    deferConversationRetentionJob,
    cancelConversationRetentionJob: removeClaimed,
    completeConversationRetentionJob: removeClaimed,
    deleteConversationRetentionJobsForUser,
  };
}
