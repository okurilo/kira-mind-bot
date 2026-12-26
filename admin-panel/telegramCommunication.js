'use strict';

const PATH = '/api/telegram-communication';
const PAGE_SIZE = 25;
const KEYS = {
  ownerOnly: 'global:TELEGRAM_OWNER_ONLY',
  notify: 'global:TELEGRAM_AUDIT_NOTIFY',
};

async function readSettings(pool, required = []) {
  const { rows } = await pool.query('SELECT key, value FROM bot_settings WHERE key = ANY($1)', [Object.values(KEYS)]);
  const values = new Map(rows.map(row => [row.key, row.value]));
  if (required.some(field => !values.has(KEYS[field]))) throw Error('Missing Telegram setting');
  const read = (key, fallback) => {
    if (!values.has(key)) return fallback;
    const value = values.get(key);
    if (value !== 'true' && value !== 'false') throw Error('Invalid Telegram setting');
    return value === 'true';
  };
  return { ownerOnly: read(KEYS.ownerOnly, false), notify: read(KEYS.notify, true) };
}

function registerTelegramCommunication(app, { requireAuth, createDbPool }) {
  // Always acquire the selected account's pool after authentication. Nothing in
  // a request body or cursor gets to select an account, database or profile.
  const scoped = (operation, error) => async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    let pool;
    try {
      pool = createDbPool();
      await operation(req, res, pool);
    } catch {
      res.status(503).json({ error });
    } finally {
      if (pool) await pool.end().catch(() => {});
    }
  };

  app.get(PATH, requireAuth, scoped(async (_req, res, pool) => {
    res.json(await readSettings(pool));
  }, 'Не удалось проверить настройки общения.'));

  app.post(PATH, requireAuth, scoped(async (req, res, pool) => {
    const patch = req.body;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length
      || Object.entries(patch).some(([field, value]) => !Object.hasOwn(KEYS, field) || typeof value !== 'boolean')) {
      return res.status(400).json({ error: 'Проверьте параметры общения.' });
    }
    // One atomic statement, updating only explicitly changed switches.
    const fields = Object.keys(KEYS).filter(field => Object.hasOwn(patch, field));
    await pool.query(
      `INSERT INTO bot_settings (key, value)
       SELECT * FROM unnest($1::text[], $2::text[])
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = NOW()`,
      [fields.map(field => KEYS[field]), fields.map(field => String(patch[field]))],
    );
    const saved = await readSettings(pool, fields);
    if (fields.some(field => saved[field] !== patch[field])) throw Error('Settings changed');
    res.json(saved);
  }, 'Не удалось подтвердить сохранение. Загрузите настройки заново.'));

  app.get(PATH + '/audit', requireAuth, scoped(async (req, res, pool) => {
    const { before } = req.query;
    if (Object.keys(req.query).some(key => key !== 'before') || (before !== undefined
      && (typeof before !== 'string' || !/^[1-9]\d{0,18}$/.test(before) || BigInt(before) > 9223372036854775807n))) {
      return res.status(400).json({ error: 'Неверная страница журнала.' });
    }
    // Keep cursors lossless even beyond Number.MAX_SAFE_INTEGER.
    const { rows } = await pool.query(
      `SELECT id::text AS id, created_at AS "createdAt", sender, recipient_id AS "recipientId",
              recipient_name AS "recipientName", kind, body, message_id AS "messageId"
       FROM telegram_outbound_audit
       WHERE profile = $1 AND created_at >= NOW() - INTERVAL '30 days'
         AND ($2::bigint IS NULL OR id < $2::bigint)
       ORDER BY telegram_outbound_audit.id DESC LIMIT $3`,
      ['KiraMindBot', before ?? null, PAGE_SIZE + 1],
    );
    const entries = rows.slice(0, PAGE_SIZE);
    res.json({ entries, next: rows.length > PAGE_SIZE ? entries[PAGE_SIZE - 1].id : null });
  }, 'Не удалось загрузить журнал отправок.'));
}

module.exports = { registerTelegramCommunication };
