require('dotenv').config();
process.env.MONGO_AUTO_INDEX = 'false';
process.env.MONGO_AUTO_CREATE = 'false';

const mongoose = require('mongoose');
const { isDeepStrictEqual } = require('node:util');
const { createIndexesWithRetry, createModels } = require('@librechat/data-schemas');
const connect = require('./connect');

const REQUIRED_MODELS = [
  'ConversationRetentionJob',
  'SubagentContent',
  'SkillDeletion',
  'SkillUploadIntent',
  'ToolApprovalGrant',
];

function sameIndexKey(actual, expected) {
  return isDeepStrictEqual(Object.entries(actual), Object.entries(expected));
}

function equivalentIndex(index, key, options) {
  return (
    sameIndexKey(index.key, key) &&
    Boolean(index.unique) === Boolean(options.unique) &&
    Boolean(index.sparse) === Boolean(options.sparse) &&
    isDeepStrictEqual(index.partialFilterExpression, options.partialFilterExpression) &&
    isDeepStrictEqual(index.collation, options.collation) &&
    Boolean(index.hidden) === Boolean(options.hidden) &&
    index.expireAfterSeconds === options.expireAfterSeconds
  );
}

/**
 * MongoDB rejects an equivalent index when only its name differs. The workers do not hint by
 * name, so a visible, semantically equivalent legacy index satisfies the migration and must be
 * preserved. A same-name index with a different definition is an operator-visible conflict.
 */
async function ensureNamedSchemaIndex(model, name) {
  const declared = model.schema.indexes().find(([, options]) => options.name === name);
  if (!declared) throw new Error(`Missing declared index: ${name}`);
  const [key, options] = declared;
  let indexes;
  try {
    indexes = await model.collection.indexes();
  } catch (error) {
    if (error?.code !== 26) throw error;
    indexes = [];
  }
  const named = indexes.find((index) => index.name === name);
  if (named) {
    if (!equivalentIndex(named, key, options)) {
      throw new Error(`Index ${name} exists with an unexpected definition.`);
    }
    return;
  }

  const legacyEquivalent = indexes.find((index) => equivalentIndex(index, key, options));
  if (legacyEquivalent?.name) {
    console.log(`Preserved equivalent legacy index ${legacyEquivalent.name} for ${name}.`);
    return;
  }
  await model.collection.createIndex(key, options);
}

async function main() {
  try {
    const models = createModels(mongoose);
    await connect();

    for (const modelName of REQUIRED_MODELS) {
      const model = models[modelName];
      if (model == null) {
        throw new Error(`Model is not registered: ${modelName}`);
      }
      await createIndexesWithRetry(model);
      console.log(`Provisioned declared indexes for ${modelName}.`);
    }
    for (const [model, name] of [
      [models.Conversation, 'conversation_retention_inactivity'],
      [models.File, 'conversation_retention_files_due'],
    ]) {
      await ensureNamedSchemaIndex(model, name);
      console.log(`Provisioned ${name}.`);
    }
  } catch (error) {
    console.error('v0.8.9 index provisioning failed:', error);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main();
}

module.exports = { ensureNamedSchemaIndex, main };
