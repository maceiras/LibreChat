import path from 'node:path';
import { defineConfig } from '@playwright/test';
import mockConfig from './playwright.config.mock';

const rootPath = path.resolve(__dirname, '..');
const baseURL = process.env.E2E_NATIVE_IMAGES_BASE_URL ?? 'http://127.0.0.1:3097';
const providerPort = process.env.E2E_NATIVE_IMAGES_PROVIDER_PORT ?? '8897';
const providerServer = path.resolve(rootPath, 'e2e/setup/fake-native-images-responses-server.js');
const configPath = path.resolve(rootPath, 'e2e/config/librechat.native-images.yaml');
const storageState = path.resolve(rootPath, 'e2e/specs/native-images/.auth.json');
const runtimeEnvPath = path.resolve(
  rootPath,
  'e2e/specs/native-images/.test-results/runtime-env.json',
);
const outputDir = path.resolve(rootPath, 'e2e/specs/native-images/.test-results');

/** Keep this lane independent from the ordinary mock and Lighthouse users. */
process.env.E2E_USER_EMAIL ??= 'native-images-e2e@example.com';
process.env.E2E_USER_NAME ??= 'Native Images E2E';
process.env.E2E_USER_PASSWORD ??= 'native-images-e2e-password';
process.env.E2E_RUNTIME_ENV_PATH = runtimeEnvPath;

const appServers = (Array.isArray(mockConfig.webServer) ? mockConfig.webServer : []).filter(
  (server) => server.command.endsWith('start-server.js'),
);
if (appServers.length !== 1) {
  throw new Error('Native image E2E requires the isolated single-server harness.');
}

const appURL = new URL(baseURL);
const appServer = appServers[0];

export default defineConfig({
  ...mockConfig,
  globalTeardown: require.resolve('./setup/global-teardown'),
  testDir: 'specs/native-images',
  outputDir,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  reporter: [['line']],
  use: {
    ...mockConfig.use,
    baseURL,
    storageState,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: [
    {
      command: `node ${providerServer}`,
      cwd: rootPath,
      env: {
        ...process.env,
        E2E_NATIVE_IMAGES_PROVIDER_PORT: providerPort,
      },
      url: `http://127.0.0.1:${providerPort}/`,
      stdout: 'pipe',
      timeout: 60_000,
      reuseExistingServer: false,
    },
    {
      ...appServer,
      env: {
        ...appServer.env,
        HOST: appURL.hostname,
        PORT: appURL.port,
        DOMAIN_CLIENT: baseURL,
        DOMAIN_SERVER: baseURL,
        CONFIG_PATH: configPath,
        MONGO_URI: 'mongodb://127.0.0.1:27017/LibreChat-native-images-e2e',
        E2E_USE_MEMORY_MONGO: 'true',
        E2E_RUNTIME_ENV_PATH: runtimeEnvPath,
        E2E_NATIVE_IMAGES_PROVIDER_PORT: providerPort,
        LIBRECHAT_TEST_RUN_HOOK: '',
        AUTOLLM_API_KEY: 'e2e-local-provider-key',
        OPENAI_API_KEY: '',
        ASSISTANTS_API_KEY: '',
        GOOGLE_KEY: '',
        IMAGE_GEN_OAI_MODEL: 'gpt-image-2.5-flare',
        ENDPOINTS: 'custom',
        CHECK_BALANCE: 'true',
      },
      url: baseURL,
      timeout: 120_000,
      reuseExistingServer: false,
    },
  ],
});
