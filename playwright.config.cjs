const path = require('path');

const parsedWorkers = Number(process.env.PW_WORKERS);
const workers =
  Number.isInteger(parsedWorkers) && parsedWorkers > 0 ? parsedWorkers : process.env.CI ? 2 : 4;

/** @type {import('@playwright/test').PlaywrightTestConfig} */
module.exports = {
  testDir: path.join(__dirname, 'tests/browser'),
  testMatch: '**/*.spec.js',
  timeout: 90_000,
  expect: { timeout: 10_000 },
  workers,
  fullyParallel: true,
  reporter: [['list']],
};
