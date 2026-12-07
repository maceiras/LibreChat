require('dotenv').config();
process.env.MONGO_AUTO_INDEX = 'false';
process.env.MONGO_AUTO_CREATE = 'false';

const mongoose = require('mongoose');
const { createIndexesWithRetry, createModels } = require('@librechat/data-schemas');
const connect = require('./connect');

const REQUIRED_MODELS = [
  'SubagentContent',
  'SkillDeletion',
  'SkillUploadIntent',
  'ToolApprovalGrant',
];

(async () => {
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
  } catch (error) {
    console.error('v0.8.9 index provisioning failed:', error);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
})();
