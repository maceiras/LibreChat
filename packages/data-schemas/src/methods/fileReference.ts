import type { Model, Types } from 'mongoose';
import { activeExpirationFilter } from '~/utils/retention';

const AGENT_FILE_RESOURCE_KEYS = [
  'execute_code',
  'file_search',
  'image_edit',
  'context',
  'ocr',
] as const;

type ReferenceDocument = {
  _id?: Types.ObjectId;
  conversationId?: string;
  messageId?: string;
  file_id?: string;
  file_ids?: unknown;
  files?: unknown;
  attachments?: unknown;
  content?: unknown;
  tool_resources?: unknown;
  fileSnapshots?: unknown;
  avatar?: unknown;
  filepath?: string;
  storageKey?: string;
  source?: string;
};

type FileReference = {
  file_id?: string;
  filepath?: string;
  storageKey?: string;
  source?: string;
};

export type ConversationReferenceScope = {
  userId: string;
  tenantId?: string | null;
  conversationIds: string[];
};

export type LiveFileReferenceScope = {
  userId: string;
  tenantId?: string | null;
  fileIds: string[];
  /** Preview-only exclusion. Destructive callers recheck after these conversations are absent. */
  excludeConversationIds?: string[];
};

export interface FileReferenceMethods {
  /** File ids named by the conversations, their messages, queued turns, or file records. */
  getConversationFileIds(scope: ConversationReferenceScope): Promise<string[]>;
  /** Conversation ids that still exist for the owner. Used to fence file cleanup after deletion. */
  getExistingConversationIds(scope: ConversationReferenceScope): Promise<string[]>;
  /** Candidate ids that still have any persisted live reference. */
  getLiveFileReferenceIds(scope: LiveFileReferenceScope): Promise<string[]>;
  /** Owned candidate file records with no reference outside the proposed conversation lineage. */
  previewConversationFileRetention(
    scope: ConversationReferenceScope,
  ): Promise<{ fileIds: string[] }>;
}

function normalizeIds(values: string[], name: string): string[] {
  const ids = [...new Set(values)];
  if (ids.some((value) => typeof value !== 'string' || value.length === 0)) {
    throw new Error(`${name} must contain non-empty strings`);
  }
  return ids;
}

function referenceFrom(value: unknown): FileReference | null {
  if (typeof value === 'string') return value.length > 0 ? { file_id: value } : null;
  if (value == null || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const reference: FileReference = {};
  for (const field of ['file_id', 'filepath', 'storageKey', 'source'] as const) {
    if (typeof record[field] === 'string' && record[field].length > 0) {
      reference[field] = record[field];
    }
  }
  return Object.keys(reference).length > 0 ? reference : null;
}

function referencesFrom(value: unknown): FileReference[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const reference = referenceFrom(entry);
    return reference ? [reference] : [];
  });
}

/** Explicit message-content file shapes used by replay and shared-link snapshots. */
function contentReferencesFrom(value: unknown): FileReference[] {
  if (!Array.isArray(value)) return [];
  const references: FileReference[] = [];
  for (const part of value) {
    if (part == null || typeof part !== 'object') continue;
    const record = part as Record<string, unknown>;
    references.push(...referencesFrom(record.files));
    for (const nested of [record.file, record.image_file, record]) {
      const reference = referenceFrom(nested);
      if (reference) references.push(reference);
    }
  }
  return references;
}

function documentReferences(document: ReferenceDocument): FileReference[] {
  return [
    ...referencesFrom(document.file_ids),
    ...referencesFrom(document.files),
    ...referencesFrom(document.attachments),
    ...contentReferencesFrom(document.content),
  ];
}

function collectDocumentFileIds(document: ReferenceDocument, found: Set<string>): void {
  for (const reference of documentReferences(document)) {
    if (reference.file_id) found.add(reference.file_id);
  }
}

function collectAgentFileIds(value: unknown, candidates: Set<string>, found: Set<string>): void {
  if (value == null || typeof value !== 'object') return;
  const resources = value as Record<string, unknown>;
  for (const resource of AGENT_FILE_RESOURCE_KEYS) {
    const config = resources[resource];
    if (config == null || typeof config !== 'object' || !('file_ids' in config)) continue;
    for (const reference of referencesFrom(config.file_ids)) {
      if (reference.file_id && candidates.has(reference.file_id)) found.add(reference.file_id);
    }
  }
}

function tenantFilter(tenantId?: string | null): Record<string, unknown> {
  return { tenantId: tenantId ?? null };
}

function identityKeys(reference: FileReference): string[] {
  const source = reference.source || 'local';
  return [
    ...(reference.storageKey ? [`${source}\u0000key\u0000${reference.storageKey}`] : []),
    ...(reference.filepath ? [`${source}\u0000path\u0000${reference.filepath}`] : []),
  ];
}

/** Database-backed reference discovery for conversation retention. Every query fails closed. */
export function createFileReferenceMethods(
  mongoose: typeof import('mongoose'),
): FileReferenceMethods {
  const model = (name: string): Model<ReferenceDocument> =>
    mongoose.models[name] as Model<ReferenceDocument>;

  const ownerObjectId = (userId: string): Types.ObjectId => {
    if (!mongoose.isObjectIdOrHexString(userId)) {
      throw new Error('userId must be a MongoDB ObjectId');
    }
    return new mongoose.Types.ObjectId(userId);
  };

  async function getConversationFileIds({
    userId,
    tenantId,
    conversationIds: values,
  }: ConversationReferenceScope): Promise<string[]> {
    const conversationIds = normalizeIds(values, 'conversationIds');
    if (conversationIds.length === 0) return [];
    const owner = ownerObjectId(userId);
    const [messages, conversations, queuedTurns, toolCalls] = await Promise.all([
      model('Message')
        .find(
          {
            user: userId,
            ...tenantFilter(tenantId),
            conversationId: { $in: conversationIds },
          },
          { messageId: 1, files: 1, attachments: 1, content: 1 },
        )
        .lean<ReferenceDocument[]>(),
      model('Conversation')
        .find(
          {
            user: userId,
            ...tenantFilter(tenantId),
            conversationId: { $in: conversationIds },
          },
          { file_ids: 1, files: 1 },
        )
        .lean<ReferenceDocument[]>(),
      model('AgentQueuedTurn')
        .find(
          {
            user: owner,
            ...tenantFilter(tenantId),
            conversationId: { $in: conversationIds },
          },
          { files: 1 },
        )
        .lean<ReferenceDocument[]>(),
      model('ToolCall')
        .find(
          {
            user: owner,
            ...tenantFilter(tenantId),
            conversationId: { $in: conversationIds },
          },
          { messageId: 1, attachments: 1 },
        )
        .lean<ReferenceDocument[]>(),
    ]);
    const messageIds = [...messages, ...toolCalls].flatMap((message) =>
      typeof message.messageId === 'string' ? [message.messageId] : [],
    );
    const messageReferences = [...messages, ...toolCalls].flatMap(documentReferences);
    const filepaths = messageReferences.flatMap((reference) =>
      reference.filepath ? [reference.filepath] : [],
    );
    const storageKeys = messageReferences.flatMap((reference) =>
      reference.storageKey ? [reference.storageKey] : [],
    );
    const fileRecordClauses: Record<string, unknown>[] = [
      { conversationId: { $in: conversationIds } },
    ];
    if (messageIds.length > 0) {
      fileRecordClauses.push(
        { messageId: { $in: messageIds } },
        { 'metadata.codeOutput.messageId': { $in: messageIds } },
      );
    }
    if (filepaths.length > 0) fileRecordClauses.push({ filepath: { $in: filepaths } });
    if (storageKeys.length > 0) fileRecordClauses.push({ storageKey: { $in: storageKeys } });
    const files = await model('File')
      .find({ user: owner, ...tenantFilter(tenantId), $or: fileRecordClauses }, { file_id: 1 })
      .lean<ReferenceDocument[]>();

    const found = new Set<string>();
    for (const file of files) {
      if (typeof file.file_id === 'string' && file.file_id.length > 0) found.add(file.file_id);
    }
    for (const document of [...messages, ...conversations, ...queuedTurns, ...toolCalls]) {
      collectDocumentFileIds(document, found);
    }
    return [...found];
  }

  async function getExistingConversationIds({
    userId,
    tenantId,
    conversationIds: values,
  }: ConversationReferenceScope): Promise<string[]> {
    const conversationIds = normalizeIds(values, 'conversationIds');
    if (conversationIds.length === 0) return [];
    const conversations = await model('Conversation')
      .find(
        {
          user: userId,
          ...tenantFilter(tenantId),
          conversationId: { $in: conversationIds },
        },
        { conversationId: 1 },
      )
      .lean<ReferenceDocument[]>();
    const existing = new Set(
      conversations.flatMap((conversation) =>
        typeof conversation.conversationId === 'string' ? [conversation.conversationId] : [],
      ),
    );
    return conversationIds.filter((conversationId) => existing.has(conversationId));
  }

  async function getLiveFileReferenceIds({
    userId,
    tenantId,
    fileIds: values,
    excludeConversationIds: excludedValues = [],
  }: LiveFileReferenceScope): Promise<string[]> {
    const fileIds = normalizeIds(values, 'fileIds');
    const excludeConversationIds = normalizeIds(excludedValues, 'excludeConversationIds');
    if (fileIds.length === 0) return [];
    const owner = ownerObjectId(userId);
    const candidates = new Set(fileIds);
    const candidateFiles = await model('File')
      .find(
        { user: owner, ...tenantFilter(tenantId), file_id: { $in: fileIds } },
        { _id: 1, file_id: 1, conversationId: 1, filepath: 1, storageKey: 1, source: 1 },
      )
      .lean<ReferenceDocument[]>();
    const identityToCandidateIds = new Map<string, Set<string>>();
    for (const file of candidateFiles) {
      if (!file.file_id || !candidates.has(file.file_id)) continue;
      for (const key of identityKeys(file)) {
        const ids = identityToCandidateIds.get(key) ?? new Set<string>();
        ids.add(file.file_id);
        identityToCandidateIds.set(key, ids);
      }
    }
    const storageKeys = [
      ...new Set(candidateFiles.flatMap((file) => (file.storageKey ? [file.storageKey] : []))),
    ];
    const filepaths = [
      ...new Set(candidateFiles.flatMap((file) => (file.filepath ? [file.filepath] : []))),
    ];
    const identityMatch: Record<string, unknown>[] = [
      ...(storageKeys.length > 0 ? [{ storageKey: { $in: storageKeys } }] : []),
      ...(filepaths.length > 0 ? [{ filepath: { $in: filepaths } }] : []),
    ];
    const conversationFilter =
      excludeConversationIds.length === 0
        ? {}
        : { conversationId: { $nin: excludeConversationIds } };
    const messageMatch = {
      $or: [
        { 'files.file_id': { $in: fileIds } },
        {
          $expr: {
            $gt: [
              {
                $size: {
                  $setIntersection: [{ $cond: [{ $isArray: '$files' }, '$files', []] }, fileIds],
                },
              },
              0,
            ],
          },
        },
        { 'attachments.file_id': { $in: fileIds } },
        { 'content.files.file_id': { $in: fileIds } },
        { 'content.file.file_id': { $in: fileIds } },
        { 'content.image_file.file_id': { $in: fileIds } },
        { 'content.file_id': { $in: fileIds } },
        ...(storageKeys.length > 0
          ? [
              { 'files.storageKey': { $in: storageKeys } },
              { 'attachments.storageKey': { $in: storageKeys } },
              { 'content.files.storageKey': { $in: storageKeys } },
            ]
          : []),
        ...(filepaths.length > 0
          ? [
              { 'files.filepath': { $in: filepaths } },
              { 'attachments.filepath': { $in: filepaths } },
              { 'content.files.filepath': { $in: filepaths } },
            ]
          : []),
      ],
    };
    const idMatch = {
      $or: [{ file_ids: { $in: fileIds } }, { files: { $in: fileIds } }],
    };
    const agentMatch = {
      $or: AGENT_FILE_RESOURCE_KEYS.map((key) => ({
        [`tool_resources.${key}.file_ids`]: { $in: fileIds },
      })),
    };
    const avatarMatch = filepaths.length === 0 ? [] : [{ 'avatar.filepath': { $in: filepaths } }];
    const shareConversationExclusion =
      excludeConversationIds.length === 0
        ? {}
        : {
            $nor: [
              {
                user: userId,
                ...tenantFilter(tenantId),
                conversationId: { $in: excludeConversationIds },
              },
            ],
          };
    const [
      messages,
      toolCalls,
      conversations,
      queuedTurns,
      projects,
      assistants,
      presets,
      schedules,
      agents,
      sharedLinks,
      duplicateFiles,
      skillFiles,
      avatarUsers,
    ] = await Promise.all([
      model('Message')
        .find(
          {
            user: userId,
            ...tenantFilter(tenantId),
            ...conversationFilter,
            ...messageMatch,
          },
          { files: 1, attachments: 1, content: 1 },
        )
        .lean<ReferenceDocument[]>(),
      model('ToolCall')
        .find(
          {
            user: owner,
            ...tenantFilter(tenantId),
            ...conversationFilter,
            ...messageMatch,
          },
          { attachments: 1 },
        )
        .lean<ReferenceDocument[]>(),
      model('Conversation')
        .find(
          {
            user: userId,
            ...tenantFilter(tenantId),
            ...conversationFilter,
            ...idMatch,
          },
          { file_ids: 1, files: 1 },
        )
        .lean<ReferenceDocument[]>(),
      model('AgentQueuedTurn')
        .find(
          { user: owner, ...tenantFilter(tenantId), ...conversationFilter, ...messageMatch },
          { files: 1, attachments: 1, content: 1 },
        )
        .lean<ReferenceDocument[]>(),
      model('ChatProject')
        .find(
          { user: userId, ...tenantFilter(tenantId), file_ids: { $in: fileIds } },
          { file_ids: 1 },
        )
        .lean<ReferenceDocument[]>(),
      model('Assistant')
        .find(
          {
            $or: [
              { user: owner, ...tenantFilter(tenantId), file_ids: { $in: fileIds } },
              ...avatarMatch,
            ],
          },
          { file_ids: 1, avatar: 1 },
        )
        .lean<ReferenceDocument[]>(),
      model('Preset')
        .find(
          { user: userId, ...tenantFilter(tenantId), file_ids: { $in: fileIds } },
          { file_ids: 1 },
        )
        .lean<ReferenceDocument[]>(),
      model('Schedule')
        .find(
          { user: owner, ...tenantFilter(tenantId), file_ids: { $in: fileIds } },
          { file_ids: 1 },
        )
        .lean<ReferenceDocument[]>(),
      model('Agent')
        .find({ $or: [...agentMatch.$or, ...avatarMatch] }, { tool_resources: 1, avatar: 1 })
        .lean<ReferenceDocument[]>(),
      model('SharedLink')
        .find(
          {
            snapshotFiles: { $ne: false },
            ...shareConversationExclusion,
            $and: [
              activeExpirationFilter(),
              {
                $or: [
                  {
                    user: userId,
                    ...tenantFilter(tenantId),
                    'fileSnapshots.file_id': { $in: fileIds },
                  },
                  ...identityMatch.map((clause) => {
                    const [field, value] = Object.entries(clause)[0];
                    return { [`fileSnapshots.${field}`]: value };
                  }),
                ],
              },
            ],
          },
          { fileSnapshots: 1 },
        )
        .lean<ReferenceDocument[]>(),
      identityMatch.length === 0
        ? Promise.resolve([])
        : model('File')
            .find(
              {
                _id: { $nin: candidateFiles.flatMap((file) => (file._id ? [file._id] : [])) },
                $or: identityMatch,
              },
              { file_id: 1, filepath: 1, storageKey: 1, source: 1 },
            )
            .lean<ReferenceDocument[]>(),
      identityMatch.length === 0
        ? Promise.resolve([])
        : model('SkillFile')
            .find({ $or: identityMatch }, { file_id: 1, filepath: 1, storageKey: 1, source: 1 })
            .lean<ReferenceDocument[]>(),
      filepaths.length === 0
        ? Promise.resolve([])
        : model('User')
            .find({ avatar: { $in: filepaths } }, { avatar: 1 })
            .lean<ReferenceDocument[]>(),
    ]);

    const found = new Set<string>();
    const markReference = (reference: FileReference): void => {
      if (reference.file_id && candidates.has(reference.file_id)) found.add(reference.file_id);
      for (const key of identityKeys(reference)) {
        for (const fileId of identityToCandidateIds.get(key) ?? []) found.add(fileId);
      }
      if (!reference.source && (reference.storageKey || reference.filepath)) {
        for (const candidate of candidateFiles) {
          if (
            (reference.storageKey && reference.storageKey === candidate.storageKey) ||
            (reference.filepath && reference.filepath === candidate.filepath)
          ) {
            if (candidate.file_id) found.add(candidate.file_id);
          }
        }
      }
    };
    for (const document of [...messages, ...conversations, ...queuedTurns, ...toolCalls]) {
      for (const reference of documentReferences(document)) markReference(reference);
    }
    for (const document of [...projects, ...assistants, ...presets, ...schedules]) {
      for (const reference of referencesFrom(document.file_ids)) markReference(reference);
    }
    for (const document of [...assistants, ...agents]) {
      const avatar = referenceFrom(document.avatar);
      if (avatar) markReference(avatar);
    }
    for (const agent of agents) collectAgentFileIds(agent.tool_resources, candidates, found);
    for (const share of sharedLinks) {
      for (const reference of referencesFrom(share.fileSnapshots)) markReference(reference);
    }
    for (const duplicate of duplicateFiles) markReference(duplicate);
    for (const skillFile of skillFiles) {
      for (const key of identityKeys(skillFile)) {
        for (const fileId of identityToCandidateIds.get(key) ?? []) found.add(fileId);
      }
    }
    for (const user of avatarUsers) {
      if (typeof user.avatar === 'string') markReference({ filepath: user.avatar });
    }

    const linkedConversationIds = [
      ...new Set(
        candidateFiles.flatMap((file) =>
          typeof file.conversationId === 'string' ? [file.conversationId] : [],
        ),
      ),
    ];
    if (linkedConversationIds.length > 0) {
      const linkedConversations = await model('Conversation')
        .find(
          {
            user: userId,
            ...tenantFilter(tenantId),
            conversationId: {
              $in: linkedConversationIds,
              ...(excludeConversationIds.length === 0 ? {} : { $nin: excludeConversationIds }),
            },
          },
          { conversationId: 1 },
        )
        .lean<ReferenceDocument[]>();
      const existingConversationIds = new Set(
        linkedConversations.flatMap((conversation) =>
          typeof conversation.conversationId === 'string' ? [conversation.conversationId] : [],
        ),
      );
      for (const file of candidateFiles) {
        if (
          file.file_id &&
          file.conversationId &&
          existingConversationIds.has(file.conversationId)
        ) {
          found.add(file.file_id);
        }
      }
    }
    return fileIds.filter((fileId) => found.has(fileId));
  }

  async function previewConversationFileRetention(
    scope: ConversationReferenceScope,
  ): Promise<{ fileIds: string[] }> {
    const conversationIds = normalizeIds(scope.conversationIds, 'conversationIds');
    if (conversationIds.length === 0) return { fileIds: [] };
    const owner = ownerObjectId(scope.userId);
    const candidates = await getConversationFileIds({ ...scope, conversationIds });
    if (candidates.length === 0) return { fileIds: [] };
    const ownedRows = await model('File')
      .find(
        {
          user: owner,
          ...tenantFilter(scope.tenantId),
          file_id: { $in: candidates },
        },
        { file_id: 1 },
      )
      .lean<ReferenceDocument[]>();
    const owned = new Set(ownedRows.flatMap((file) => (file.file_id ? [file.file_id] : [])));
    const ownedCandidates = candidates.filter((fileId) => owned.has(fileId));
    const live = new Set(
      await getLiveFileReferenceIds({
        userId: scope.userId,
        tenantId: scope.tenantId,
        fileIds: ownedCandidates,
        excludeConversationIds: conversationIds,
      }),
    );
    return { fileIds: ownedCandidates.filter((fileId) => !live.has(fileId)) };
  }

  return {
    getConversationFileIds,
    getExistingConversationIds,
    getLiveFileReferenceIds,
    previewConversationFileRetention,
  };
}
