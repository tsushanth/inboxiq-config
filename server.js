import express from 'express';
import Database from 'better-sqlite3';
import fs from 'fs';

const DB_PATH = process.env.DB_PATH || '/data/inboxiq-config.db';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;

fs.mkdirSync(DB_PATH.substring(0, DB_PATH.lastIndexOf('/')) || '.', { recursive: true });
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS send_outcomes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_model TEXT NOT NULL,
    carrier TEXT NOT NULL,
    strategy_id TEXT NOT NULL,
    success INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS device_strategy_config (
    device_model TEXT NOT NULL,
    carrier TEXT NOT NULL,
    strategy_id TEXT NOT NULL,
    confidence REAL NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (device_model, carrier)
  );

  CREATE INDEX IF NOT EXISTS idx_outcomes_device_carrier ON send_outcomes(device_model, carrier);
`);

const app = express();
app.use(express.json());

function requireAdmin(req, res, next) {
  if (!ADMIN_TOKEN || req.headers.authorization !== `Bearer ${ADMIN_TOKEN}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

// App calls this before/after an MMS send attempt to check for a known-good
// strategy for this device+carrier combo. No message content is ever involved —
// only the device model and carrier (MCC/MNC) fingerprint.
app.get('/mms-strategy', (req, res) => {
  const { device, carrier } = req.query;
  if (!device || !carrier) {
    return res.status(400).json({ error: 'device and carrier query params required' });
  }
  const row = db
    .prepare('SELECT strategy_id, confidence, updated_at FROM device_strategy_config WHERE device_model = ? AND carrier = ?')
    .get(device, carrier);
  if (!row) return res.json({ strategyId: null });
  res.json({ strategyId: row.strategy_id, confidence: row.confidence, updatedAt: row.updated_at });
});

// App reports the outcome of every MMS send attempt — this is the evidence
// that later gets aggregated into a device_strategy_config fix.
app.post('/mms-outcome', (req, res) => {
  const { device, carrier, strategyId, success } = req.body || {};
  if (!device || !carrier || !strategyId || typeof success !== 'boolean') {
    return res.status(400).json({ error: 'device, carrier, strategyId, success required' });
  }
  db.prepare(
    'INSERT INTO send_outcomes (device_model, carrier, strategy_id, success, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(device, carrier, strategyId, success ? 1 : 0, Date.now());
  res.json({ ok: true });
});

// Admin-only: aggregated failure clusters for a human to review before
// approving a new device_strategy_config row. Never auto-applied.
app.get('/admin/failure-summary', requireAdmin, (req, res) => {
  const rows = db
    .prepare(
      `SELECT device_model, carrier, strategy_id,
              SUM(success) AS successes,
              COUNT(*) - SUM(success) AS failures,
              COUNT(*) AS total
       FROM send_outcomes
       GROUP BY device_model, carrier, strategy_id
       HAVING failures > 0
       ORDER BY failures DESC`,
    )
    .all();
  res.json({ clusters: rows });
});

// Admin-only: approve a fix. This is the only way device_strategy_config
// gets written — nothing here is autonomous.
app.post('/admin/strategy-config', requireAdmin, (req, res) => {
  const { device, carrier, strategyId, confidence } = req.body || {};
  if (!device || !carrier || !strategyId) {
    return res.status(400).json({ error: 'device, carrier, strategyId required' });
  }
  db.prepare(
    `INSERT INTO device_strategy_config (device_model, carrier, strategy_id, confidence, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(device_model, carrier) DO UPDATE SET
       strategy_id = excluded.strategy_id,
       confidence = excluded.confidence,
       updated_at = excluded.updated_at`,
  ).run(device, carrier, strategyId, confidence ?? 1, Date.now());
  res.json({ ok: true });
});

app.get('/health', (req, res) => res.json({ ok: true }));

const port = process.env.PORT || 8080;
app.listen(port, () => console.log(`inboxiq-config listening on ${port}`));
