import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { operatorRouteAllowed } from '../platform/publicAccounts/operatorProxy';
import { getActiveBotProfile } from '../utils/botIdentity';

const express = require('../admin-panel/node_modules/express');
const { registerTelegramCommunication } = require('../admin-panel/telegramCommunication');

async function fixture(t: TestContext, query: (sql: string, params: unknown[]) => Promise<unknown>) {
  const app = express();
  app.use(express.json());
  registerTelegramCommunication(app, {
    requireAuth: (req: any, res: any, next: any) => req.headers.authorization === 'Bearer synthetic-admin' ? next() : res.status(401).end(),
    createDbPool: () => ({ query, end: async () => {} }),
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/telegram-communication';
  return (suffix = '', patch?: unknown, auth = true) => fetch(url + suffix, {
    method: patch === undefined ? 'GET' : 'POST',
    headers: { authorization: auth ? 'Bearer synthetic-admin' : '', 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

test('operator exposes only scoped Telegram history reads and settings reads/writes', () => {
  const path = '/api/account-scopes/' + randomUUID() + '/telegram-communication';
  assert.ok(operatorRouteAllowed('GET', path));
  assert.ok(operatorRouteAllowed('POST', path));
  assert.ok(operatorRouteAllowed('GET', path + '/audit'));
  assert.ok(!operatorRouteAllowed('POST', path + '/audit'));
  assert.ok(!operatorRouteAllowed('DELETE', path));
});

test('Telegram communication rejects unauthorized access and invalid patches/cursors before querying', async t => {
  let queries = 0;
  const request = await fixture(t, async () => { queries++; throw Error('private data'); });
  assert.equal((await request('', undefined, false)).status, 401);
  assert.equal((await request('', { ownerOnly: false }, false)).status, 401);
  assert.equal((await request('/audit', undefined, false)).status, 401);
  for (const patch of [{}, [], { ownerOnly: 'false' }, { notify: 0 }, { notify: true, profile: 'other' }, { constructor: true }]) {
    assert.equal((await request('', patch)).status, 400);
  }
  for (const query of ['profile=other', 'before=9223372036854775808', 'before=0', 'before=2&before=3', 'before=1%20or%202']) {
    assert.equal((await request('/audit?' + query)).status, 400);
  }
  assert.equal(queries, 0);
  for (const response of [await request(), await request('/audit'), await request('', { ownerOnly: true })]) {
    assert.equal(response.status, 503);
    assert.match(response.headers.get('cache-control')!, /no-store/);
    assert.doesNotMatch(await response.text(), /private data|ownerOnly|entries/);
  }
});

test('Telegram communication never confirms an unverified write or invalid value', async t => {
  const rows: { key: string, value: string }[] = [];
  const request = await fixture(t, async () => ({ rows }));
  assert.deepEqual(await (await request()).json(), { ownerOnly: false, notify: true });
  assert.equal((await request('', { ownerOnly: true })).status, 503);
  assert.equal((await request('', { ownerOnly: false })).status, 503);
  rows.push({ key: 'global:TELEGRAM_OWNER_ONLY', value: 'garbled' });
  assert.equal((await request()).status, 503);
});

const port = process.env.KIRA_PLATFORM_TEST_PG_PORT;
test('Telegram switches persist independently and history isolates profile, retention and bigint pages', { skip: !port }, async t => {
  const db = new (require('pg').Client)({ host: '127.0.0.1', port: Number(port), database: 'postgres',
    user: 'postgres', password: 'synthetic-platform-test' });
  await db.connect();
  t.after(async () => { await db.end(); });
  await db.query(`CREATE TEMP TABLE bot_settings(key text PRIMARY KEY, value text, "updatedAt" timestamptz DEFAULT now());
    CREATE TEMP TABLE telegram_outbound_audit(id bigint PRIMARY KEY, created_at timestamptz DEFAULT now(),
      profile text, sender text, recipient_id text, recipient_name text, kind text, body text, message_id text)`);
  const request = await fixture(t, (sql, params) => db.query(sql, params));
  assert.deepEqual(await (await request('', { ownerOnly: true, notify: false })).json(), { ownerOnly: true, notify: false });
  assert.deepEqual(await (await request('', { notify: true })).json(), { ownerOnly: true, notify: true });
  assert.deepEqual(await (await request()).json(), { ownerOnly: true, notify: true });
  await db.query(`INSERT INTO telegram_outbound_audit
    SELECT 9007199254740992 + n, now() - (CASE WHEN n = 27 THEN interval '31 days' ELSE interval '1 minute' END),
      CASE WHEN n = 28 THEN 'other' ELSE $1 END, 'user', '-123', 'Группа', 'photo', '<caption>', n::text
    FROM generate_series(1,28) n`, [getActiveBotProfile()]);
  const response = await request('/audit');
  assert.match(response.headers.get('cache-control')!, /no-store/);
  const first = await response.json() as any;
  assert.equal(first.entries.length, 25);
  assert.deepEqual(first.entries[0], { id: '9007199254741018', sender: 'user', recipientId: '-123', recipientName: 'Группа',
    kind: 'photo', body: '<caption>', messageId: '26', createdAt: first.entries[0].createdAt });
  assert.ok(Date.parse(first.entries[0].createdAt));
  assert.equal(first.next, '9007199254740994');
  const last = await (await request('/audit?before=' + first.next)).json() as any;
  assert.equal(last.entries.length, 1);
  assert.equal(last.entries[0].id, '9007199254740993');
  assert.equal(last.next, null);
});

test('runtime schema, delivery and cleanup work with the standalone migration', { skip: !port }, async t => {
  const { ensureTelegramAuditSchema, saveTelegramDelivery, pruneTelegramAudit } = await import('../services/telegramAuditStore');
  const db = new (require('pg').Client)({ host: '127.0.0.1', port: Number(port), database: 'postgres',
    user: 'postgres', password: 'synthetic-platform-test' });
  await db.connect();
  const schema = 'audit_' + randomUUID().replace(/-/g, '');
  t.after(async () => {
    try { await db.query('ROLLBACK'); await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await db.end(); }
  });
  await db.query('CREATE SCHEMA ' + schema + '; SET search_path TO ' + schema);
  await ensureTelegramAuditSchema(db, 'postgres');
  await db.query(require('fs').readFileSync(require.resolve('../scripts/migrations/2026-12-26-telegram-audit.sql'), 'utf8'));
  const entry = { sender: 'bot' as const, recipientId: -42, kind: 'text', body: 'Тест 🖐' };
  await saveTelegramDelivery(db, entry);
  await db.query("UPDATE telegram_outbound_audit SET created_at=now()-interval '31 days'");
  await saveTelegramDelivery(db, { ...entry, sender: 'user' });
  await pruneTelegramAudit(db);
  assert.deepEqual((await db.query('SELECT sender,body FROM telegram_outbound_audit')).rows, [{ sender: 'user', body: entry.body }]);
});
