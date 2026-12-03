import assert from 'node:assert/strict';
import { test } from 'node:test';
import { databaseUrlFromParts, loadConfig } from '../src/config.js';

test('the database can be given as separate settings, and the password is escaped', () => {
  const env = { WF_DATABASE_HOST: 'db.internal', WF_DATABASE_PORT: '5433', WF_DATABASE_NAME: 'factory', WF_DATABASE_USER: 'factory', WF_DATABASE_PASSWORD: 'p@ss/w:rd?', WF_DATABASE_SSLMODE: 'verify-full' };
  assert.equal(databaseUrlFromParts(env), 'postgres://factory:p%40ss%2Fw%3Ard%3F@db.internal:5433/factory?sslmode=verify-full');
  assert.equal(databaseUrlFromParts({}), undefined);
  assert.equal(loadConfig({ configFile: '/nonexistent.yaml' }, env).databaseUrl, databaseUrlFromParts(env));
  assert.equal(loadConfig({ configFile: '/nonexistent.yaml' }, { ...env, WF_DATABASE_URL: 'postgres://x/y' }).databaseUrl, 'postgres://x/y');
});
