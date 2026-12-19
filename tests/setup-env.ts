import { TEST_ENV } from './test-env';

// Runs before each test file imports the app, so config/env.ts sees test values.
Object.assign(process.env, TEST_ENV);
