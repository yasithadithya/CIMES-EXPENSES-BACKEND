// Runs before each test file (before any app module is imported): point the app at the test database.
process.loadEnvFile?.('.env');
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL is not set (see .env.example)');
process.env.DATABASE_URL = testUrl;
process.env.DIRECT_URL = testUrl;
process.env.NODE_ENV = 'test';
process.env.WEB_ORIGIN ??= 'http://localhost:3000';
process.env.JWT_ACCESS_SECRET ??= 'test-secret-test-secret-test-secret-1234';
