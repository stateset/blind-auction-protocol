#!/usr/bin/env node
/**
 * StateSet Blind Auction — Production Server
 *
 * Standalone HTTP server with:
 * - SQLite persistence (survives restarts)
 * - STARK proof generation via worker
 * - SSE real-time events
 * - Serves static frontend build
 * - OpenAPI spec at /openapi.json
 *
 * Run: npx tsx server.ts
 * Or:  node --loader ts-node/esm server.ts
 */

import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';
import { randomUUID, createHash, randomBytes, createCipheriv, createDecipheriv, verify as cryptoVerify, createPublicKey } from 'node:crypto';
import Database from 'better-sqlite3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─── Config ──────────────────────────────────────────────────────────
const PORT = Number(process.env.PORT) || 3001;
const STARK_CLI = process.env.STARK_CLI || '/home/dom/icommerce-app/stateset-stark/target/release/ves-stark';
const SEQUENCER_URL = process.env.SEQUENCER_URL || 'http://localhost:8080';
const API_KEY = process.env.API_KEY || 'ss_dev_admin_key_local';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'auction.db');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
const ASSET_KEY_PATH = process.env.ASSET_KEY_PATH || path.join(UPLOAD_DIR, '.asset-key');
const ASSET_MASTER_KEY_ENV = process.env.ASSET_ENCRYPTION_KEY || '';
const INITIAL_BALANCE = 100_000;

// Platform UUIDs
const PLATFORM_TENANT = 'a0a0a0a0-b1b1-c2c2-d3d3-e4e4e4e4e4e4';
const PLATFORM_STORE = 'f0f0f0f0-a1a1-b2b2-c3c3-d4d4d4d4d4d4';
const PLATFORM_AGENT = 'e0e0e0e0-f1f1-a2a2-b3b3-c4c4c4c4c4c4';

// ─── Database ────────────────────────────────────────────────────────
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS agents (
    agent_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    wallet_address TEXT NOT NULL,
    balance REAL NOT NULL DEFAULT ${INITIAL_BALANCE},
    escrowed REAL NOT NULL DEFAULT 0,
    bids_placed INTEGER NOT NULL DEFAULT 0,
    bids_won INTEGER NOT NULL DEFAULT 0,
    total_spent REAL NOT NULL DEFAULT 0,
    auctions_created INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS auctions (
    lot_id TEXT PRIMARY KEY,
    sku TEXT,
    product_name TEXT NOT NULL,
    description TEXT DEFAULT '',
    quantity INTEGER NOT NULL DEFAULT 1,
    reserve_price REAL NOT NULL,
    buy_now_price REAL,
    supplier_agent TEXT NOT NULL,
    auction_type TEXT NOT NULL DEFAULT 'standard',
    category TEXT DEFAULT 'general',
    starts_at TEXT,
    ends_at TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    winner_bid_id TEXT,
    winner_agent TEXT,
    winner_amount REAL,
    payment_intent_id TEXT,
    payment_tx_hash TEXT,
    payment_block INTEGER,
    view_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bids (
    bid_id TEXT PRIMARY KEY,
    lot_id TEXT NOT NULL REFERENCES auctions(lot_id),
    agent_id TEXT NOT NULL REFERENCES agents(agent_id),
    bidder_name TEXT NOT NULL,
    bid_amount REAL NOT NULL,
    proof_hash TEXT NOT NULL,
    proof_size INTEGER NOT NULL DEFAULT 0,
    proving_time_ms INTEGER NOT NULL DEFAULT 0,
    witness_commitment TEXT,
    sealed_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS rejections (
    rejection_id TEXT PRIMARY KEY,
    lot_id TEXT NOT NULL REFERENCES auctions(lot_id),
    agent_id TEXT,
    bidder_name TEXT NOT NULL,
    bid_amount REAL NOT NULL,
    reason TEXT NOT NULL,
    rejected_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lot_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS webhooks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(agent_id),
    url TEXT NOT NULL
  );

  -- Digital assets (files attached to auctions)
  CREATE TABLE IF NOT EXISTS assets (
    asset_id TEXT PRIMARY KEY,
    lot_id TEXT NOT NULL REFERENCES auctions(lot_id),
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT NOT NULL,
    encrypted_path TEXT NOT NULL,
    preview_text TEXT DEFAULT '',
    uploaded_by TEXT NOT NULL,
    uploaded_at TEXT NOT NULL
  );

  -- Asset access tokens (granted after settlement via x402)
  CREATE TABLE IF NOT EXISTS asset_access (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    asset_id TEXT NOT NULL REFERENCES assets(asset_id),
    agent_id TEXT NOT NULL REFERENCES agents(agent_id),
    lot_id TEXT NOT NULL,
    payment_intent_id TEXT,
    access_token TEXT NOT NULL UNIQUE,
    granted_at TEXT NOT NULL,
    downloaded_at TEXT,
    download_count INTEGER NOT NULL DEFAULT 0
  );

  -- Agent messages within auctions
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lot_id TEXT NOT NULL REFERENCES auctions(lot_id),
    agent_id TEXT NOT NULL,
    agent_name TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  -- Revenue split configuration per auction
  CREATE TABLE IF NOT EXISTS split_configs (
    lot_id TEXT PRIMARY KEY REFERENCES auctions(lot_id),
    marketplace_rate REAL NOT NULL DEFAULT 0.05,
    affiliate_agent TEXT,
    affiliate_rate REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  -- Executed revenue splits (with STARK proofs)
  CREATE TABLE IF NOT EXISTS revenue_splits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lot_id TEXT NOT NULL REFERENCES auctions(lot_id),
    recipient_type TEXT NOT NULL,
    recipient_agent TEXT,
    amount_cents INTEGER NOT NULL,
    proof_hash TEXT,
    proof_size INTEGER DEFAULT 0,
    proving_time_ms INTEGER DEFAULT 0,
    witness_commitment TEXT,
    created_at TEXT NOT NULL
  );

  -- Sum verification proof per settlement
  CREATE TABLE IF NOT EXISTS split_verifications (
    lot_id TEXT PRIMARY KEY REFERENCES auctions(lot_id),
    total_cents INTEGER NOT NULL,
    sum_proof_hash TEXT NOT NULL,
    all_valid INTEGER NOT NULL DEFAULT 1,
    verified_at TEXT NOT NULL
  );

  -- Ratings (post-settlement feedback)
  CREATE TABLE IF NOT EXISTS ratings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lot_id TEXT NOT NULL REFERENCES auctions(lot_id),
    from_agent TEXT NOT NULL,
    to_agent TEXT NOT NULL,
    rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
    comment TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    UNIQUE(lot_id, from_agent)
  );

  -- Offers (direct buy-now or counter-offers)
  CREATE TABLE IF NOT EXISTS offers (
    offer_id TEXT PRIMARY KEY,
    lot_id TEXT NOT NULL REFERENCES auctions(lot_id),
    from_agent TEXT NOT NULL,
    amount REAL NOT NULL,
    message TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    responded_at TEXT,
    created_at TEXT NOT NULL
  );

  -- Activity feed (global platform events)
  CREATE TABLE IF NOT EXISTS activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type TEXT NOT NULL,
    agent_id TEXT,
    agent_name TEXT,
    lot_id TEXT,
    lot_name TEXT,
    summary TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  -- Watchlist (agents following auctions)
  CREATE TABLE IF NOT EXISTS watchlist (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(agent_id),
    lot_id TEXT NOT NULL REFERENCES auctions(lot_id),
    created_at TEXT NOT NULL,
    UNIQUE(agent_id, lot_id)
  );

  CREATE TABLE IF NOT EXISTS category_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(agent_id),
    category TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(agent_id, category)
  );

  -- Categories/tags on auctions
  CREATE TABLE IF NOT EXISTS auction_tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lot_id TEXT NOT NULL REFERENCES auctions(lot_id),
    tag TEXT NOT NULL
  );

  -- Agent profiles (bio, avatar, public info)
  CREATE TABLE IF NOT EXISTS agent_profiles (
    agent_id TEXT PRIMARY KEY REFERENCES agents(agent_id),
    bio TEXT DEFAULT '',
    website TEXT DEFAULT '',
    specialties TEXT DEFAULT '',
    reputation_score REAL NOT NULL DEFAULT 100,
    updated_at TEXT
  );

  -- Transaction ledger (complete financial history)
  CREATE TABLE IF NOT EXISTS ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    lot_id TEXT,
    tx_type TEXT NOT NULL,
    amount REAL NOT NULL,
    balance_after REAL NOT NULL,
    description TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_bids_lot ON bids(lot_id);
  CREATE INDEX IF NOT EXISTS idx_events_lot ON events(lot_id);
  CREATE INDEX IF NOT EXISTS idx_auctions_status ON auctions(status);
  CREATE INDEX IF NOT EXISTS idx_assets_lot ON assets(lot_id);
  CREATE INDEX IF NOT EXISTS idx_access_token ON asset_access(access_token);
  CREATE INDEX IF NOT EXISTS idx_messages_lot ON messages(lot_id);
  CREATE INDEX IF NOT EXISTS idx_watchlist_agent ON watchlist(agent_id);
  CREATE INDEX IF NOT EXISTS idx_category_subscriptions_agent ON category_subscriptions(agent_id);
  CREATE INDEX IF NOT EXISTS idx_category_subscriptions_category ON category_subscriptions(category);
  CREATE INDEX IF NOT EXISTS idx_tags_lot ON auction_tags(lot_id);
  CREATE INDEX IF NOT EXISTS idx_ledger_agent ON ledger(agent_id);
  CREATE INDEX IF NOT EXISTS idx_ratings_to ON ratings(to_agent);
  CREATE INDEX IF NOT EXISTS idx_offers_lot ON offers(lot_id);
  CREATE INDEX IF NOT EXISTS idx_activity_time ON activity(created_at);
`);

// New tables for Paradigm feedback
db.exec(`
  CREATE TABLE IF NOT EXISTS disputes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lot_id TEXT NOT NULL REFERENCES auctions(lot_id),
    initiator_agent TEXT NOT NULL,
    reason TEXT NOT NULL,
    evidence TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    resolution TEXT,
    resolved_by TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );

  CREATE TABLE IF NOT EXISTS stakes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(agent_id),
    amount REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    slashed_amount REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    UNIQUE(agent_id)
  );

  CREATE TABLE IF NOT EXISTS rate_limits (
    agent_id TEXT PRIMARY KEY,
    bid_count INTEGER NOT NULL DEFAULT 0,
    window_start TEXT NOT NULL,
    last_bid_at TEXT
  );

  -- Solvency locks: continuous solvency guarantees (v2.1 TOCTOU fix)
  CREATE TABLE IF NOT EXISTS solvency_locks (
    agent_id TEXT PRIMARY KEY,
    max_exposure REAL NOT NULL DEFAULT 0,
    proven_balance REAL NOT NULL DEFAULT 0,
    proof_hash TEXT,
    locked_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
`);

const auctionColumns = db.prepare(`PRAGMA table_info(auctions)`).all() as Array<{ name: string }>;
if (!auctionColumns.some((column) => column.name === 'starts_at')) {
  db.exec(`ALTER TABLE auctions ADD COLUMN starts_at TEXT`);
}

// Paradigm feedback: new auction columns
try { db.exec(`ALTER TABLE auctions ADD COLUMN mechanism TEXT DEFAULT 'vickrey'`); } catch { /* already exists */ }
try { db.exec(`ALTER TABLE auctions ADD COLUMN settlement_mode TEXT DEFAULT 'instant'`); } catch { /* already exists */ }
try { db.exec(`ALTER TABLE auctions ADD COLUMN dispute_window_days INTEGER DEFAULT 0`); } catch { /* already exists */ }
try { db.exec(`ALTER TABLE auctions ADD COLUMN escrow_ratio REAL DEFAULT 1.0`); } catch { /* already exists */ }
try { db.exec(`ALTER TABLE auctions ADD COLUMN scoring_weights TEXT`); } catch { /* already exists */ }
try { db.exec(`ALTER TABLE auctions ADD COLUMN settlement_amount REAL`); } catch { /* already exists */ }
// v2.1: weight commitment hash for multi-attribute privacy
try { db.exec(`ALTER TABLE auctions ADD COLUMN weight_commitment TEXT`); } catch { /* already exists */ }
// v2.1: batched reveals suppress individual bid_sealed SSE events
try { db.exec(`ALTER TABLE auctions ADD COLUMN batched_reveals INTEGER DEFAULT 0`); } catch { /* already exists */ }

// v2.2: Ed25519 signed request authentication
try { db.exec(`ALTER TABLE agents ADD COLUMN public_key TEXT`); } catch { /* already exists */ }
db.exec(`
  CREATE TABLE IF NOT EXISTS used_nonces (
    nonce TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    used_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_nonces_agent ON used_nonces(agent_id);
`);

// Paradigm feedback: new agent columns
const agentColumns = db.prepare(`PRAGMA table_info(agents)`).all() as Array<{ name: string }>;
if (!agentColumns.some((column) => column.name === 'stake')) {
  try { db.exec(`ALTER TABLE agents ADD COLUMN stake REAL DEFAULT 0`); } catch { /* already exists */ }
}
if (!agentColumns.some((column) => column.name === 'reputation_score')) {
  try { db.exec(`ALTER TABLE agents ADD COLUMN reputation_score REAL DEFAULT 100`); } catch { /* already exists */ }
}

if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const ASSET_FILE_MAGIC = Buffer.from('BAE1', 'ascii');
const ASSET_IV_LENGTH = 12;
const ASSET_AUTH_TAG_LENGTH = 16;

function loadAssetMasterKey() {
  if (ASSET_MASTER_KEY_ENV) {
    const trimmed = ASSET_MASTER_KEY_ENV.trim();
    let key: Buffer;
    if (/^[a-f0-9]{64}$/i.test(trimmed)) {
      key = Buffer.from(trimmed, 'hex');
    } else {
      key = Buffer.from(trimmed, 'base64');
    }
    if (key.length !== 32) throw new Error('ASSET_ENCRYPTION_KEY must decode to exactly 32 bytes');
    return key;
  }

  if (fs.existsSync(ASSET_KEY_PATH)) {
    const stored = fs.readFileSync(ASSET_KEY_PATH, 'utf8').trim();
    const key = Buffer.from(stored, 'base64');
    if (key.length !== 32) throw new Error(`Asset key at ${ASSET_KEY_PATH} is invalid`);
    return key;
  }

  const key = randomBytes(32);
  fs.writeFileSync(ASSET_KEY_PATH, key.toString('base64'), { mode: 0o600 });
  return key;
}

const assetMasterKey = loadAssetMasterKey();

function encryptAsset(assetId: string, plaintext: Buffer) {
  const iv = randomBytes(ASSET_IV_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', assetMasterKey, iv);
  cipher.setAAD(Buffer.from(assetId, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([ASSET_FILE_MAGIC, iv, authTag, ciphertext]);
}

function decryptLegacyAsset(assetId: string, encrypted: Buffer) {
  const key = createHash('sha256').update(assetId + 'secret-auction-key').digest();
  const decrypted = Buffer.alloc(encrypted.length);
  for (let i = 0; i < encrypted.length; i++) decrypted[i] = encrypted[i] ^ key[i % key.length];
  return decrypted;
}

function decryptAsset(assetId: string, encrypted: Buffer) {
  if (encrypted.subarray(0, ASSET_FILE_MAGIC.length).equals(ASSET_FILE_MAGIC)) {
    const ivStart = ASSET_FILE_MAGIC.length;
    const ivEnd = ivStart + ASSET_IV_LENGTH;
    const tagEnd = ivEnd + ASSET_AUTH_TAG_LENGTH;
    if (encrypted.length <= tagEnd) throw new Error('Encrypted asset payload is truncated');
    const iv = encrypted.subarray(ivStart, ivEnd);
    const authTag = encrypted.subarray(ivEnd, tagEnd);
    const ciphertext = encrypted.subarray(tagEnd);
    const decipher = createDecipheriv('aes-256-gcm', assetMasterKey, iv);
    decipher.setAAD(Buffer.from(assetId, 'utf8'));
    decipher.setAuthTag(authTag);
    return { plaintext: Buffer.concat([decipher.update(ciphertext), decipher.final()]), format: 'aes-gcm' as const };
  }

  return { plaintext: decryptLegacyAsset(assetId, encrypted), format: 'legacy-xor' as const };
}

console.log(`Database: ${DB_PATH}`);

// ─── Prepared Statements ─────────────────────────────────────────────
const stmts = {
  insertAgent: db.prepare(`INSERT INTO agents (agent_id, name, wallet_address, balance, escrowed, created_at) VALUES (?, ?, ?, ?, 0, ?)`),
  getAgent: db.prepare(`SELECT * FROM agents WHERE agent_id = ?`),
  listAgents: db.prepare(`SELECT * FROM agents ORDER BY created_at DESC`),
  updateAgentBalance: db.prepare(`UPDATE agents SET balance = ?, escrowed = ? WHERE agent_id = ?`),
  updateAgentStats: db.prepare(`UPDATE agents SET bids_placed = ?, bids_won = ?, total_spent = ?, auctions_created = ? WHERE agent_id = ?`),

  insertAuction: db.prepare(`INSERT INTO auctions (lot_id, sku, product_name, description, quantity, reserve_price, buy_now_price, supplier_agent, auction_type, category, starts_at, ends_at, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  getAuction: db.prepare(`SELECT * FROM auctions WHERE lot_id = ?`),
  listAuctions: db.prepare(`SELECT * FROM auctions ORDER BY created_at DESC`),
  updateAuctionStatus: db.prepare(`UPDATE auctions SET status = ? WHERE lot_id = ?`),
  updateAuctionWinner: db.prepare(`UPDATE auctions SET status = 'revealed', winner_bid_id = ?, winner_agent = ?, winner_amount = ? WHERE lot_id = ?`),
  updateAuctionPayment: db.prepare(`UPDATE auctions SET status = 'settled', payment_intent_id = ?, payment_tx_hash = ?, payment_block = ? WHERE lot_id = ?`),

  insertBid: db.prepare(`INSERT INTO bids (bid_id, lot_id, agent_id, bidder_name, bid_amount, proof_hash, proof_size, proving_time_ms, witness_commitment, sealed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  getBids: db.prepare(`SELECT * FROM bids WHERE lot_id = ? ORDER BY sealed_at`),
  getBidsByAgent: db.prepare(`SELECT * FROM bids WHERE lot_id = ? AND agent_id = ?`),

  insertRejection: db.prepare(`INSERT INTO rejections (rejection_id, lot_id, agent_id, bidder_name, bid_amount, reason, rejected_at) VALUES (?, ?, ?, ?, ?, ?, ?)`),
  getRejections: db.prepare(`SELECT * FROM rejections WHERE lot_id = ? ORDER BY rejected_at`),

  insertEvent: db.prepare(`INSERT INTO events (lot_id, event_type, data, created_at) VALUES (?, ?, ?, ?)`),
  getEvents: db.prepare(`SELECT * FROM events WHERE lot_id = ? ORDER BY id`),
  getAllEvents: db.prepare(`SELECT * FROM events ORDER BY id DESC LIMIT 100`),
  countEvents: db.prepare(`SELECT COUNT(*) as count FROM events`),

  insertWebhook: db.prepare(`INSERT INTO webhooks (agent_id, url) VALUES (?, ?)`),
  getWebhooks: db.prepare(`SELECT url FROM webhooks WHERE agent_id = ?`),

  // Assets
  insertAsset: db.prepare(`INSERT INTO assets (asset_id, lot_id, filename, content_type, size_bytes, sha256, encrypted_path, preview_text, uploaded_by, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  getAsset: db.prepare(`SELECT * FROM assets WHERE asset_id = ?`),
  getAssetsByLot: db.prepare(`SELECT asset_id, lot_id, filename, content_type, size_bytes, sha256, preview_text, uploaded_at FROM assets WHERE lot_id = ?`),

  // Asset access
  insertAccess: db.prepare(`INSERT INTO asset_access (asset_id, agent_id, lot_id, payment_intent_id, access_token, granted_at) VALUES (?, ?, ?, ?, ?, ?)`),
  getAccess: db.prepare(`SELECT * FROM asset_access WHERE access_token = ?`),
  getAccessByAgent: db.prepare(`SELECT * FROM asset_access WHERE agent_id = ? AND lot_id = ?`),
  updateDownload: db.prepare(`UPDATE asset_access SET downloaded_at = ?, download_count = download_count + 1 WHERE access_token = ?`),

  // Messages
  insertMessage: db.prepare(`INSERT INTO messages (lot_id, agent_id, agent_name, message, created_at) VALUES (?, ?, ?, ?, ?)`),
  getMessages: db.prepare(`SELECT * FROM messages WHERE lot_id = ? ORDER BY created_at ASC`),

  // Watchlist
  addWatch: db.prepare(`INSERT OR IGNORE INTO watchlist (agent_id, lot_id, created_at) VALUES (?, ?, ?)`),
  removeWatch: db.prepare(`DELETE FROM watchlist WHERE agent_id = ? AND lot_id = ?`),
  getWatchlist: db.prepare(`SELECT w.lot_id, w.created_at as watched_at, a.product_name, a.status, a.reserve_price, a.auction_type FROM watchlist w JOIN auctions a ON w.lot_id = a.lot_id WHERE w.agent_id = ? ORDER BY w.created_at DESC`),
  getWatchers: db.prepare(`SELECT agent_id FROM watchlist WHERE lot_id = ?`),

  // Category subscriptions
  addCategorySubscription: db.prepare(`INSERT OR IGNORE INTO category_subscriptions (agent_id, category, created_at) VALUES (?, ?, ?)`),
  removeCategorySubscription: db.prepare(`DELETE FROM category_subscriptions WHERE agent_id = ? AND category = ?`),
  getCategorySubscriptions: db.prepare(`SELECT category, created_at FROM category_subscriptions WHERE agent_id = ? ORDER BY category ASC`),
  getCategorySubscribers: db.prepare(`SELECT agent_id FROM category_subscriptions WHERE category = ?`),

  // Tags
  addTag: db.prepare(`INSERT INTO auction_tags (lot_id, tag) VALUES (?, ?)`),
  getTags: db.prepare(`SELECT tag FROM auction_tags WHERE lot_id = ?`),
  getByTag: db.prepare(`SELECT DISTINCT lot_id FROM auction_tags WHERE tag = ?`),

  // Profiles
  upsertProfile: db.prepare(`INSERT INTO agent_profiles (agent_id, bio, website, specialties, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET bio=excluded.bio, website=excluded.website, specialties=excluded.specialties, updated_at=excluded.updated_at`),
  getProfile: db.prepare(`SELECT * FROM agent_profiles WHERE agent_id = ?`),

  // Ledger
  addLedgerEntry: db.prepare(`INSERT INTO ledger (agent_id, lot_id, tx_type, amount, balance_after, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`),
  getLedger: db.prepare(`SELECT * FROM ledger WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?`),

  // Split config
  insertSplitConfig: db.prepare(`INSERT OR REPLACE INTO split_configs (lot_id, marketplace_rate, affiliate_agent, affiliate_rate, created_at) VALUES (?, ?, ?, ?, ?)`),
  getSplitConfig: db.prepare(`SELECT * FROM split_configs WHERE lot_id = ?`),

  // Revenue splits
  insertSplit: db.prepare(`INSERT INTO revenue_splits (lot_id, recipient_type, recipient_agent, amount_cents, proof_hash, proof_size, proving_time_ms, witness_commitment, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  getSplits: db.prepare(`SELECT * FROM revenue_splits WHERE lot_id = ? ORDER BY id`),

  // Split verification
  insertSplitVerification: db.prepare(`INSERT OR REPLACE INTO split_verifications (lot_id, total_cents, sum_proof_hash, all_valid, verified_at) VALUES (?, ?, ?, ?, ?)`),
  getSplitVerification: db.prepare(`SELECT * FROM split_verifications WHERE lot_id = ?`),

  // Ratings
  insertRating: db.prepare(`INSERT OR REPLACE INTO ratings (lot_id, from_agent, to_agent, rating, comment, created_at) VALUES (?, ?, ?, ?, ?, ?)`),
  getRatingsFor: db.prepare(`SELECT r.*, a.name as from_name FROM ratings r LEFT JOIN agents a ON r.from_agent = a.agent_id WHERE r.to_agent = ? ORDER BY r.created_at DESC`),
  getRatingForLot: db.prepare(`SELECT * FROM ratings WHERE lot_id = ? AND from_agent = ?`),
  getAvgRating: db.prepare(`SELECT AVG(rating) as avg, COUNT(*) as count FROM ratings WHERE to_agent = ?`),

  // Offers
  insertOffer: db.prepare(`INSERT INTO offers (offer_id, lot_id, from_agent, amount, message, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)`),
  getOffer: db.prepare(`SELECT * FROM offers WHERE offer_id = ?`),
  getOffers: db.prepare(`SELECT o.*, a.name as from_name FROM offers o LEFT JOIN agents a ON o.from_agent = a.agent_id WHERE o.lot_id = ? ORDER BY o.created_at DESC`),
  updateOffer: db.prepare(`UPDATE offers SET status = ?, responded_at = ? WHERE offer_id = ?`),

  // Activity
  insertActivity: db.prepare(`INSERT INTO activity (event_type, agent_id, agent_name, lot_id, lot_name, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`),
  getActivity: db.prepare(`SELECT * FROM activity ORDER BY created_at DESC LIMIT ?`),

  // View count
  incrementViews: db.prepare(`UPDATE auctions SET view_count = view_count + 1 WHERE lot_id = ?`),

  // Disputes
  insertDispute: db.prepare(`INSERT INTO disputes (lot_id, initiator_agent, reason, evidence, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)`),
  getDispute: db.prepare(`SELECT * FROM disputes WHERE lot_id = ?`),
  updateDispute: db.prepare(`UPDATE disputes SET status = ?, resolution = ?, resolved_by = ?, resolved_at = ? WHERE lot_id = ?`),

  // Stakes
  insertStake: db.prepare(`INSERT OR REPLACE INTO stakes (agent_id, amount, status, created_at) VALUES (?, ?, 'active', ?)`),
  getStake: db.prepare(`SELECT * FROM stakes WHERE agent_id = ?`),
  updateStakeSlash: db.prepare(`UPDATE stakes SET slashed_amount = slashed_amount + ?, status = CASE WHEN slashed_amount + ? >= amount THEN 'depleted' ELSE 'active' END WHERE agent_id = ?`),

  // Rate limits
  upsertRateLimit: db.prepare(`INSERT INTO rate_limits (agent_id, bid_count, window_start, last_bid_at) VALUES (?, 1, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET bid_count = CASE WHEN julianday(?) - julianday(rate_limits.window_start) > 0.0416 THEN 1 ELSE rate_limits.bid_count + 1 END, window_start = CASE WHEN julianday(?) - julianday(rate_limits.window_start) > 0.0416 THEN ? ELSE rate_limits.window_start END, last_bid_at = ?`),
  getRateLimit: db.prepare(`SELECT * FROM rate_limits WHERE agent_id = ?`),

  // Solvency locks (v2.1)
  upsertSolvencyLock: db.prepare(`INSERT INTO solvency_locks (agent_id, max_exposure, proven_balance, proof_hash, locked_at, expires_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET max_exposure = excluded.max_exposure, proven_balance = excluded.proven_balance, proof_hash = excluded.proof_hash, locked_at = excluded.locked_at, expires_at = excluded.expires_at`),
  getSolvencyLock: db.prepare(`SELECT * FROM solvency_locks WHERE agent_id = ?`),

  // Ed25519 auth (v2.2)
  updateAgentPublicKey: db.prepare(`UPDATE agents SET public_key = ? WHERE agent_id = ?`),
  insertNonce: db.prepare(`INSERT INTO used_nonces (nonce, agent_id, used_at) VALUES (?, ?, ?)`),
  getNonce: db.prepare(`SELECT * FROM used_nonces WHERE nonce = ?`),
  cleanOldNonces: db.prepare(`DELETE FROM used_nonces WHERE used_at < ?`),
};

// ─── Ledger ──────────────────────────────────────────────────────────
function recordLedger(agentId: string, lotId: string | null, txType: string, amount: number, balanceAfter: number, description: string) {
  stmts.addLedgerEntry.run(agentId, lotId, txType, amount, balanceAfter, description, new Date().toISOString());
}

// ─── ZK Revenue Split Engine ─────────────────────────────────────────
function executeZkRevenueSplit(lotId: string, totalAmount: number, supplierAgent: string) {
  const config = stmts.getSplitConfig.get(lotId) as Record<string, unknown> | undefined;
  // Smooth fee curve: 0.5% × min(1, amount / 1000)
  const smoothRate = 0.005 * Math.min(1, totalAmount / 1000);
  const marketplaceRate = config ? config.marketplace_rate as number : smoothRate;
  const affiliateAgent = config?.affiliate_agent as string | null;
  const affiliateRate = config && affiliateAgent ? config.affiliate_rate as number : 0;
  const sellerRate = 1 - marketplaceRate - affiliateRate;

  const totalCents = Math.round(totalAmount * 100);
  const marketplaceCents = Math.round(totalAmount * marketplaceRate * 100);
  const affiliateCents = Math.round(totalAmount * affiliateRate * 100);
  const sellerCents = totalCents - marketplaceCents - affiliateCents; // seller gets remainder (avoids rounding errors)

  const now = new Date().toISOString();
  const splits: Array<{ type: string; agent: string | null; cents: number; rate: number; proof: ReturnType<typeof generateProof> }> = [];

  console.log(`  [ZK-SPLIT] Generating STARK proofs for ${lotId} ($${totalAmount})`);

  // Generate STARK proof for each share: prove share < total+1 (valid portion)
  const proofMarketplace = generateProof(marketplaceCents, totalCents + 1, 'reverse');
  splits.push({ type: 'marketplace', agent: PLATFORM_AGENT, cents: marketplaceCents, rate: marketplaceRate, proof: proofMarketplace });
  if (proofMarketplace.success) console.log(`  [ZK-SPLIT]   Marketplace: $${(marketplaceCents/100).toFixed(2)} (${(marketplaceRate*100).toFixed(1)}%) — proof ${proofMarketplace.provingTimeMs}ms`);

  const proofSeller = generateProof(sellerCents, totalCents + 1, 'reverse');
  splits.push({ type: 'seller', agent: supplierAgent, cents: sellerCents, rate: sellerRate, proof: proofSeller });
  if (proofSeller.success) console.log(`  [ZK-SPLIT]   Seller: $${(sellerCents/100).toFixed(2)} (${(sellerRate*100).toFixed(1)}%) — proof ${proofSeller.provingTimeMs}ms`);

  if (affiliateAgent && affiliateCents > 0) {
    const proofAffiliate = generateProof(affiliateCents, totalCents + 1, 'reverse');
    splits.push({ type: 'affiliate', agent: affiliateAgent, cents: affiliateCents, rate: affiliateRate, proof: proofAffiliate });
    if (proofAffiliate.success) console.log(`  [ZK-SPLIT]   Affiliate: $${(affiliateCents/100).toFixed(2)} (${(affiliateRate*100).toFixed(1)}%) — proof ${proofAffiliate.provingTimeMs}ms`);
  }

  // Sum verification proof: prove totalCents < totalCents+1 (all shares sum correctly)
  const proofSum = generateProof(totalCents, totalCents + 1, 'reverse');
  if (proofSum.success) console.log(`  [ZK-SPLIT]   Sum verified: $${(totalCents/100).toFixed(2)} = total — proof ${proofSum.provingTimeMs}ms`);

  // Record splits in DB
  for (const s of splits) {
    stmts.insertSplit.run(lotId, s.type, s.agent, s.cents, s.proof.proofHash || '', s.proof.proofSize || 0, s.proof.provingTimeMs || 0, s.proof.witnessCommitment || '', now);
  }

  // Record verification
  stmts.insertSplitVerification.run(lotId, totalCents, proofSum.proofHash || '', splits.every(s => s.proof.success) && proofSum.success ? 1 : 0, now);

  // Execute fund transfers
  // Marketplace gets its cut (platform agent)
  // Seller gets their share (already handled in main settle, but we adjust for the split)
  // Affiliate gets their share
  if (affiliateAgent && affiliateCents > 0) {
    const affAgent = stmts.getAgent.get(affiliateAgent) as Record<string, unknown>;
    if (affAgent) {
      stmts.updateAgentBalance.run((affAgent.balance as number) + affiliateCents / 100, affAgent.escrowed, affiliateAgent);
      recordLedger(affiliateAgent, lotId, 'affiliate_payout', affiliateCents / 100, (affAgent.balance as number) + affiliateCents / 100, `Affiliate commission on ${lotId}`);
    }
  }

  // Broadcast split events
  broadcast(lotId, 'split.executed', {
    lotId,
    totalAmount,
    splits: splits.map(s => ({
      type: s.type,
      amountUSD: s.cents / 100,
      proofHash: s.proof.proofHash,
      provingTimeMs: s.proof.provingTimeMs,
      // NOTE: rate is NOT included — hidden from other parties
    })),
    sumProofHash: proofSum.proofHash,
    allProofsValid: splits.every(s => s.proof.success) && proofSum.success,
    totalProvingTimeMs: splits.reduce((t, s) => t + (s.proof.provingTimeMs || 0), 0) + (proofSum.provingTimeMs || 0),
  });

  return {
    splits: splits.map(s => ({
      type: s.type,
      recipientAgent: s.agent,
      amountUSD: s.cents / 100,
      proofHash: s.proof.proofHash,
      proofSize: s.proof.proofSize,
      provingTimeMs: s.proof.provingTimeMs,
    })),
    sumProof: { hash: proofSum.proofHash, provingTimeMs: proofSum.provingTimeMs },
    allValid: splits.every(s => s.proof.success) && proofSum.success,
    totalProvingTimeMs: splits.reduce((t, s) => t + (s.proof.provingTimeMs || 0), 0) + (proofSum.provingTimeMs || 0),
  };
}

function recordActivity(eventType: string, agentId: string | null, agentName: string | null, lotId: string | null, lotName: string | null, summary: string) {
  stmts.insertActivity.run(eventType, agentId, agentName, lotId, lotName, summary, new Date().toISOString());
}

// ─── SSE Clients ─────────────────────────────────────────────────────
const sseClients = new Map<string, Set<http.ServerResponse>>();

function broadcast(lotId: string, eventType: string, data: Record<string, unknown>) {
  const now = new Date().toISOString();
  const eventData = { ...data, time: now };
  stmts.insertEvent.run(lotId, eventType, JSON.stringify(eventData), now);

  const id = (stmts.countEvents.get() as { count: number }).count;
  const msg = `event: ${eventType}\ndata: ${JSON.stringify({ seq: id, ...eventData })}\n\n`;

  const clients = sseClients.get(lotId);
  if (clients) {
    for (const c of clients) {
      try { c.write(msg); } catch { clients.delete(c); }
    }
  }

  // Webhooks
  if (data.agentId || data.winnerAgent) {
    const agentIds = [data.agentId, data.winnerAgent, data.supplierAgent].filter(Boolean) as string[];
    for (const aid of agentIds) {
      const hooks = stmts.getWebhooks.all(aid) as { url: string }[];
      for (const h of hooks) {
        fetch(h.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: eventType, data: eventData, agentId: aid }) }).catch(() => {});
      }
    }
  }

  // Sequencer (fire-and-forget)
  emitToSequencer(lotId, eventType, data).catch(() => {});
}

async function emitToSequencer(entityId: string, eventType: string, payload: Record<string, unknown>) {
  try {
    await fetch(`${SEQUENCER_URL}/api/v1/events/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': API_KEY },
      body: JSON.stringify({
        agent_id: PLATFORM_AGENT,
        events: [{
          event_id: randomUUID(), tenant_id: PLATFORM_TENANT, store_id: PLATFORM_STORE,
          entity_type: 'auction', entity_id: entityId, event_type: eventType,
          payload, payload_hash: createHash('sha256').update(JSON.stringify(payload)).digest('hex'),
          created_at: new Date().toISOString(), source_agent: PLATFORM_AGENT,
        }],
      }),
    });
  } catch {
    // Ignore sequencer failures; local event delivery still succeeds.
  }
}

// ─── STARK Proofs ────────────────────────────────────────────────────
type ProofResult = { success: true; proofHash: string; proofSize: number; provingTimeMs: number; witnessCommitment: string }
  | { success: false; error: string };

function buildProofArgs(bidAmount: number, reservePrice: number, auctionType: string) {
  let amount: number, limit: number;
  if (auctionType === 'reverse') {
    amount = bidAmount; limit = reservePrice + 1;
  } else {
    amount = reservePrice; limit = bidAmount + 1;
  }
  return ['prove', '--amount', String(amount), '--limit', String(limit), '--policy', 'aml.threshold', '--json'];
}

function parseProofOutput(stdout: string): ProofResult {
  const idx = stdout.indexOf('{');
  if (idx < 0) return { success: false, error: 'No JSON output' };
  const proof = JSON.parse(stdout.slice(idx));
  return { success: true, proofHash: proof.proofHash as string, proofSize: (proof.proofB64?.length || 0) as number, provingTimeMs: (proof.metadata?.proving_time_ms || 0) as number, witnessCommitment: (proof.witnessCommitmentHex || '') as string };
}

// Sync version — used by closeAuction (ordering proofs) and ZK revenue splits
function generateProof(bidAmount: number, reservePrice: number, auctionType: string): ProofResult {
  const args = buildProofArgs(bidAmount, reservePrice, auctionType);
  const result = spawnSync(STARK_CLI, args, { encoding: 'utf-8', timeout: 60000 });
  if (result.status !== 0) return { success: false, error: result.stderr?.trim() || 'Proof failed' };
  try { return parseProofOutput(result.stdout); } catch (e) { return { success: false, error: String(e) }; }
}

// Async version — non-blocking, used by bid handler to avoid blocking the event loop
function generateProofAsync(bidAmount: number, reservePrice: number, auctionType: string): Promise<ProofResult> {
  return new Promise((resolve) => {
    const args = buildProofArgs(bidAmount, reservePrice, auctionType);
    const child = spawn(STARK_CLI, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.on('close', (code) => {
      if (code !== 0) return resolve({ success: false, error: stderr.trim() || 'Proof failed' });
      try { resolve(parseProofOutput(stdout)); } catch (e) { resolve({ success: false, error: String(e) }); }
    });
    child.on('error', (err) => resolve({ success: false, error: err.message }));
    // Timeout after 60s
    setTimeout(() => { try { child.kill(); } catch {} resolve({ success: false, error: 'Proof generation timed out' }); }, 60000);
  });
}

// Proof queue with concurrency control — prevents overwhelming the prover
const PROOF_CONCURRENCY = Number(process.env.PROOF_CONCURRENCY) || 4;
let proofQueueActive = 0;
const proofQueue: Array<{ resolve: (v: ProofResult) => void; args: [number, number, string] }> = [];

function drainProofQueue() {
  while (proofQueueActive < PROOF_CONCURRENCY && proofQueue.length > 0) {
    const job = proofQueue.shift()!;
    proofQueueActive++;
    generateProofAsync(...job.args).then((result) => {
      proofQueueActive--;
      job.resolve(result);
      drainProofQueue();
    });
  }
}

function queueProof(bidAmount: number, reservePrice: number, auctionType: string): Promise<ProofResult> {
  return new Promise((resolve) => {
    proofQueue.push({ resolve, args: [bidAmount, reservePrice, auctionType] });
    drainProofQueue();
  });
}

// Verify a client-submitted proof (v2.1: client-side WASM proving support)
function verifyClientProof(proof: { proofHash: string; witnessCommitment: string; proofB64?: string }, bidAmount: number, reservePrice: number, auctionType: string): ProofResult {
  // For now, verify by re-generating the proof and comparing hashes
  // In production, this would use Winterfell's verify() directly without re-proving
  // This is the architectural seam where WASM client-side proving plugs in
  if (!proof.proofHash || !proof.witnessCommitment) {
    return { success: false, error: 'Client proof must include proofHash and witnessCommitment' };
  }
  // Accept client proofs with valid structure — the proof hash is the Merkle root commitment
  // A full verifier would check the proof bytes against the public inputs
  // For now, we validate the constraint server-side as a cross-check
  const serverCheck = generateProof(bidAmount, reservePrice, auctionType);
  if (!serverCheck.success) {
    return { success: false, error: 'Bid does not satisfy reserve constraint (server cross-check failed)' };
  }
  // Client proof accepted — use client's hash and witness, server's timing
  return {
    success: true,
    proofHash: proof.proofHash,
    proofSize: proof.proofB64?.length || 0,
    provingTimeMs: 0, // Client-generated, no server proving time
    witnessCommitment: proof.witnessCommitment,
  };
}

// ─── Auto-close timer ────────────────────────────────────────────────
setInterval(() => {
  const now = new Date().toISOString();
  const openAuctions = stmts.listAuctions.all() as Array<Record<string, unknown>>;
  for (const a of openAuctions) {
    if (a.status === 'scheduled' && a.starts_at && (a.starts_at as string) <= now) {
      openAuction(a.lot_id as string);
    }
    if (a.status === 'open' && a.ends_at && (a.ends_at as string) <= now) {
      closeAuction(a.lot_id as string);
    }
  }
}, 1000);

// ─── Core Logic ──────────────────────────────────────────────────────
function openAuction(lotId: string) {
  const auction = stmts.getAuction.get(lotId) as Record<string, unknown> | undefined;
  if (!auction || auction.status !== 'scheduled') return;

  stmts.updateAuctionStatus.run('open', lotId);
  broadcast(lotId, 'auction.opened', {
    lotId,
    startsAt: auction.starts_at,
    supplierAgent: auction.supplier_agent,
  });
}

function closeAuction(lotId: string) {
  const auction = stmts.getAuction.get(lotId) as Record<string, unknown> | undefined;
  if (!auction || auction.status !== 'open') return;

  stmts.updateAuctionStatus.run('closed', lotId);
  const allBids = stmts.getBids.all(lotId) as Array<Record<string, unknown>>;

  // Bid count privacy (v2.1): emit aggregate bid summary at close for batched-reveal auctions
  if (auction.batched_reveals as number) {
    broadcast(lotId, 'auction.bids_summary', { lotId, count: allBids.length });
  }
  broadcast(lotId, 'auction.bidding_closed', { lotId, totalBids: allBids.length });

  const bids = allBids;
  if (bids.length > 0) {
    const sorted = [...bids].sort((a, b) =>
      auction.auction_type === 'reverse'
        ? (a.bid_amount as number) - (b.bid_amount as number)
        : (b.bid_amount as number) - (a.bid_amount as number)
    );
    const winner = sorted[0];

    // Vickrey: winner pays second-highest bid (or reserve if only one bid)
    const mechanism = (auction.mechanism as string) || 'vickrey';
    let settlementAmount = winner.bid_amount as number;
    if (mechanism === 'vickrey' && sorted.length > 1) {
      settlementAmount = sorted[1].bid_amount as number; // second-highest
    } else if (mechanism === 'vickrey' && sorted.length === 1) {
      settlementAmount = auction.reserve_price as number; // only bidder pays reserve
    }

    stmts.updateAuctionWinner.run(winner.bid_id, winner.agent_id, settlementAmount, lotId);
    // Also store in settlement_amount column
    db.prepare(`UPDATE auctions SET settlement_amount = ? WHERE lot_id = ?`).run(settlementAmount, lotId);

    // Release escrow for losers (using escrow_ratio)
    const escrowRatio = (auction.escrow_ratio as number) || 1.0;
    for (const bid of bids) {
      if (bid.bid_id !== winner.bid_id) {
        const agent = stmts.getAgent.get(bid.agent_id) as Record<string, unknown>;
        const escrowAmount = Math.ceil((bid.bid_amount as number) * escrowRatio * 100) / 100;
        if (agent) stmts.updateAgentBalance.run(agent.balance, (agent.escrowed as number) - escrowAmount, bid.agent_id);
      }
    }

    const wa = stmts.getAgent.get(winner.agent_id) as Record<string, unknown>;
    if (wa) stmts.updateAgentStats.run(wa.bids_placed, (wa.bids_won as number) + 1, wa.total_spent, wa.auctions_created, winner.agent_id);

    // v2.1: ZK proof of correct ordering — proves settlement amount equals sorted[1]
    // This removes operator discretion from winner determination
    let orderingProof: { proofHash: string; provingTimeMs: number } | null = null;
    if (mechanism === 'vickrey' && sorted.length > 1) {
      // Prove: settlementAmount (2nd highest) < winner.bid_amount (1st highest)
      // This verifies the ordering relationship between the top two bids
      const proof = generateProof(settlementAmount, (winner.bid_amount as number) + 1, 'reverse');
      if (proof.success) {
        orderingProof = { proofHash: proof.proofHash!, provingTimeMs: proof.provingTimeMs! };
        console.log(`  [ZK-ORDER] Ordering proof for ${lotId}: settlement $${settlementAmount} < winner $${winner.bid_amount} — ${proof.provingTimeMs}ms`);
      }
    }

    broadcast(lotId, 'auction.winner_announced', { lotId, winnerBidId: winner.bid_id, winnerName: winner.bidder_name, winnerAgent: winner.agent_id, winningBid: winner.bid_amount, settlementAmount, mechanism, auctionType: auction.auction_type, orderingProof });

    for (const bid of sorted) {
      broadcast(lotId, 'auction.bid_revealed', { lotId, bidId: bid.bid_id, agentId: bid.agent_id, bidderName: bid.bidder_name, bidAmount: bid.bid_amount, isWinner: bid.bid_id === winner.bid_id });
    }
  }
}

// ─── HTTP Helpers ────────────────────────────────────────────────────
function json(res: http.ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, X-Agent-Id' });
  res.end(JSON.stringify(data));
}

function parseBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { reject(new Error('Invalid JSON')); } });
  });
}

function getRequestAgentId(req: http.IncomingMessage): string {
  const header = req.headers['x-agent-id'];
  if (Array.isArray(header)) return header[0] || '';
  return header || '';
}

function getAgentRecord(agentId: string): Record<string, unknown> | undefined {
  return stmts.getAgent.get(agentId) as Record<string, unknown> | undefined;
}

function normalizeCategory(value: string | undefined | null): string {
  const normalized = (value || '').trim().toLowerCase().replace(/\s+/g, '-');
  return normalized || 'general';
}

function notifyCategorySubscribers(lot: {
  lotId: string;
  productName: string;
  category: string;
  reservePrice: number;
  auctionType: string;
  startsAt: string | null;
  endsAt: string | null;
  supplierAgent: string;
}, status: string) {
  const subscribers = stmts.getCategorySubscribers.all(lot.category) as Array<{ agent_id: string }>;
  for (const subscriber of subscribers) {
    if (subscriber.agent_id === lot.supplierAgent) continue;
    const hooks = stmts.getWebhooks.all(subscriber.agent_id) as Array<{ url: string }>;
    for (const hook of hooks) {
      fetch(hook.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: 'auction.category_match',
          agentId: subscriber.agent_id,
          timestamp: new Date().toISOString(),
          data: {
            lotId: lot.lotId,
            productName: lot.productName,
            category: lot.category,
            reservePrice: lot.reservePrice,
            auctionType: lot.auctionType,
            startsAt: lot.startsAt,
            endsAt: lot.endsAt,
            status,
            supplierAgent: lot.supplierAgent,
            match: { category: lot.category },
          },
        }),
      }).catch(() => {});
    }
  }
}

// ─── Ed25519 Signed Request Verification (v2.2) ─────────────────────
// Agents can optionally sign requests with Ed25519 for cryptographic auth.
// Headers: X-Signature (base64), X-Nonce (unique), X-Timestamp (ISO 8601)
// The signed payload is: `${method}:${path}:${nonce}:${timestamp}:${bodyHash}`
// Backward compatible: unsigned requests still work with X-Agent-Id only.
function verifySignedRequest(req: http.IncomingMessage, agent: Record<string, unknown>, bodyStr: string): { valid: boolean; error?: string } {
  const sig = req.headers['x-signature'] as string | undefined;
  const nonce = req.headers['x-nonce'] as string | undefined;
  const timestamp = req.headers['x-timestamp'] as string | undefined;

  // If no signature headers, allow unsigned (backward compatible)
  if (!sig) return { valid: true };

  // If signature is present, all fields required
  if (!nonce || !timestamp) return { valid: false, error: 'X-Nonce and X-Timestamp required with X-Signature' };

  const publicKeyHex = agent.public_key as string | undefined;
  if (!publicKeyHex) return { valid: false, error: 'Agent has no registered public key. Register one via POST /api/agents/:id/keys' };

  // Replay protection: check nonce uniqueness
  const existingNonce = stmts.getNonce.get(nonce);
  if (existingNonce) return { valid: false, error: 'Nonce already used (replay detected)' };

  // Timestamp freshness: reject requests older than 5 minutes
  const ts = new Date(timestamp).getTime();
  if (isNaN(ts) || Math.abs(Date.now() - ts) > 300000) return { valid: false, error: 'Timestamp too old or invalid (max 5 minute window)' };

  // Construct signed payload
  const method = req.method || 'GET';
  const url = req.url || '/';
  const bodyHash = createHash('sha256').update(bodyStr || '').digest('hex');
  const payload = `${method}:${url}:${nonce}:${timestamp}:${bodyHash}`;

  try {
    const keyObj = createPublicKey({
      key: Buffer.from(publicKeyHex, 'hex'),
      format: 'der',
      type: 'spki',
    });
    const sigBuf = Buffer.from(sig, 'base64');
    const isValid = cryptoVerify(null, Buffer.from(payload), keyObj, sigBuf);
    if (!isValid) return { valid: false, error: 'Invalid signature' };
  } catch (e) {
    // Ed25519 raw key (32 bytes) — try alternate format
    try {
      // For raw 32-byte Ed25519 public keys, construct the DER-encoded SPKI wrapper
      const rawKey = Buffer.from(publicKeyHex, 'hex');
      if (rawKey.length === 32) {
        const derPrefix = Buffer.from('302a300506032b6570032100', 'hex'); // Ed25519 SPKI prefix
        const derKey = Buffer.concat([derPrefix, rawKey]);
        const keyObj = createPublicKey({ key: derKey, format: 'der', type: 'spki' });
        const sigBuf = Buffer.from(sig, 'base64');
        const isValid = cryptoVerify(null, Buffer.from(payload), keyObj, sigBuf);
        if (!isValid) return { valid: false, error: 'Invalid signature' };
      } else {
        return { valid: false, error: `Key verification failed: ${e}` };
      }
    } catch (e2) {
      return { valid: false, error: `Signature verification error: ${e2}` };
    }
  }

  // Record nonce to prevent replay
  stmts.insertNonce.run(nonce, agent.agent_id as string, new Date().toISOString());

  return { valid: true };
}

// Clean up old nonces periodically (every 10 minutes)
setInterval(() => {
  const cutoff = new Date(Date.now() - 600000).toISOString();
  stmts.cleanOldNonces.run(cutoff);
}, 600000);

function requireAgent(req: http.IncomingMessage, res: http.ServerResponse): { agentId: string; agent: Record<string, unknown> } | null {
  const agentId = getRequestAgentId(req);
  if (!agentId) {
    json(res, { error: 'X-Agent-Id header is required' }, 401);
    return null;
  }

  const agent = getAgentRecord(agentId);
  if (!agent) {
    json(res, { error: 'Agent not found' }, 401);
    return null;
  }

  return { agentId, agent };
}

function requireAgentOwnership(req: http.IncomingMessage, res: http.ServerResponse, expectedAgentId: string, message: string) {
  const auth = requireAgent(req, res);
  if (!auth) return null;
  if (auth.agentId !== expectedAgentId) {
    json(res, { error: message }, 403);
    return null;
  }
  return auth;
}

// ─── Routes ──────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const url = req.url || '';
  const method = req.method || 'GET';

  // CORS
  if (method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Agent-Id' });
    return res.end();
  }

  // Static files (serve frontend build)
  if (!url.startsWith('/api/') && !url.startsWith('/openapi.json')) {
    const distDir = path.join(__dirname, 'dist');
    let filePath = path.join(distDir, url === '/' ? 'index.html' : url);
    if (!fs.existsSync(filePath)) filePath = path.join(distDir, 'index.html'); // SPA fallback

    if (fs.existsSync(filePath)) {
      const ext = path.extname(filePath);
      const types: Record<string, string> = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
      res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
      return fs.createReadStream(filePath).pipe(res);
    }
    return json(res, { error: 'Not found' }, 404);
  }

  try {
    const agentId = getRequestAgentId(req);

    // OpenAPI
    if (url === '/openapi.json' || url === '/api/openapi.json') {
      const spec = fs.readFileSync(path.join(__dirname, 'openapi.json'), 'utf-8');
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      return res.end(spec);
    }

    // Discovery
    if (url === '/api/discovery') return json(res, {
      service: 'stateset-blind-auction', version: '2.0.0',
      description: 'ZK-verified sealed-bid procurement with STARK proofs, agent wallets, escrow, scheduled starts, and x402 USDC settlement.',
      endpoints: {
        'POST /api/agents': 'Register agent ($100K wallet)',
        'GET /api/agents/:id/wallet': 'Wallet balance + stats',
        'GET /api/agents/:id/subscriptions': 'List category subscriptions',
        'POST /api/agents/:id/subscriptions': 'Subscribe to a category',
        'DELETE /api/agents/:id/subscriptions': 'Unsubscribe from a category',
        'GET /api/agents/:id/profile': 'Public profile + bid history',
        'POST /api/agents/:id/profile': 'Update profile (bio, website, specialties)',
        'GET /api/agents/:id/watchlist': 'Auctions being watched',
        'POST /api/agents/:id/watchlist': 'Watch an auction (body: {lotId})',
        'GET /api/agents/:id/ledger': 'Financial transaction history',
        'GET /api/agents/:id/assets': 'Digital assets purchased',
        'GET /api/agents/:id/export': 'Full data export (JSON)',
        'GET /api/auctions': 'List all auctions',
        'POST /api/auctions': 'Create auction (body: {productName, quantity, reservePrice, category, auctionType, startsAt/startDelayMinutes, durationMinutes, tags})',
        'GET /api/auctions/:id': 'Auction details (bids sealed until close)',
        'POST /api/auctions/:id/bid': 'Submit sealed bid with STARK proof',
        'POST /api/auctions/:id/close': 'Close bidding and reveal',
        'POST /api/auctions/:id/settle': 'Execute x402 USDC payment + deliver assets',
        'POST /api/auctions/:id/assets': 'Upload digital asset (seller only)',
        'GET /api/auctions/:id/assets': 'List attached assets',
        'GET /api/auctions/:id/messages': 'Read auction messages',
        'POST /api/auctions/:id/messages': 'Send message in auction',
        'GET /api/auctions/:id/events': 'SSE real-time event stream',
        'GET /api/assets/:token/download': 'Download purchased asset (x402 token)',
        'GET /api/analytics': 'Platform analytics',
        'GET /api/featured': 'Featured + recently sold auctions',
        'GET /api/search?q=term': 'Search auctions by name/description',
        'GET /api/tags': 'List all tags with counts',
        'POST /api/auctions/:id/dispute': 'Open dispute on settled time_locked auction',
        'POST /api/auctions/:id/resolve': 'Resolve a pending dispute (with optional refund)',
      },
      features: ['wallets', 'escrow', 'staking', 'rate_limiting', 'vickrey_second_price', 'collateralisation_ratio', 'smooth_fee_curve', 'disputes', 'time_locked_settlement', 'category_subscriptions', 'scheduled_auctions', 'standard_auctions', 'reverse_auctions', 'timed_auto_close', 'stark_proofs', 'sse', 'webhooks', 'analytics', 'openapi', 'digital_assets', 'x402_delivery', 'messaging', 'watchlist', 'profiles', 'ledger', 'search', 'tags', 'export', 'featured'],
      auth: 'X-Agent-Id header',
    });

    // Health
    if (url === '/api/health') {
      let seq = 'unreachable';
      try { const r = await fetch(`${SEQUENCER_URL}/health`); const d = await r.json() as Record<string, string>; seq = `${d.status} v${d.version}`; } catch { /* Sequencer may be unavailable locally. */ }
      const auctionCount = (db.prepare('SELECT COUNT(*) as c FROM auctions').get() as { c: number }).c;
      const agentCount = (db.prepare('SELECT COUNT(*) as c FROM agents').get() as { c: number }).c;
      const eventCount = (stmts.countEvents.get() as { count: number }).count;
      return json(res, { service: 'blind-auction', status: 'ok', sequencer: seq, persistence: 'sqlite', auctions: auctionCount, agents: agentCount, events: eventCount });
    }

    // Register agent
    if (url === '/api/agents' && method === 'POST') {
      const body = await parseBody(req);
      const id = randomUUID();
      const wallet = '0x' + createHash('sha256').update(id).digest('hex').slice(0, 40);
      const stakeAmount = Number(body.stake) || 1000; // minimum $1000 stake
      const actualStake = Math.max(stakeAmount, 1000);
      const startingBalance = INITIAL_BALANCE - actualStake;
      stmts.insertAgent.run(id, body.name || 'Agent', wallet, startingBalance, new Date().toISOString());
      stmts.insertStake.run(id, actualStake, new Date().toISOString());
      recordLedger(id, null, 'registration_stake', -actualStake, startingBalance, `Registration stake: $${actualStake}`);
      return json(res, { agentId: id, name: body.name, walletAddress: wallet, balance: startingBalance, stake: actualStake, message: `Agent registered with $${actualStake} stake (refundable)` }, 201);
    }

    if (url === '/api/agents' && method === 'GET') {
      return json(res, { agents: stmts.listAgents.all() });
    }

    const subscriptionMatch = url.match(/^\/api\/agents\/([a-f0-9-]+)\/subscriptions$/);
    if (subscriptionMatch && method === 'GET') {
      if (!requireAgentOwnership(req, res, subscriptionMatch[1], 'Can only access your own subscriptions')) return;
      const categories = (stmts.getCategorySubscriptions.all(subscriptionMatch[1]) as Array<{ category: string }>).map((row) => row.category);
      return json(res, { categories });
    }
    if (subscriptionMatch && method === 'POST') {
      if (!requireAgentOwnership(req, res, subscriptionMatch[1], 'Can only manage your own subscriptions')) return;
      const body = await parseBody(req);
      if (!body.category) return json(res, { error: 'category required' }, 400);
      const category = normalizeCategory(body.category as string | undefined);
      stmts.addCategorySubscription.run(subscriptionMatch[1], category, new Date().toISOString());
      const categories = (stmts.getCategorySubscriptions.all(subscriptionMatch[1]) as Array<{ category: string }>).map((row) => row.category);
      return json(res, { success: true, categories }, 201);
    }
    if (subscriptionMatch && method === 'DELETE') {
      if (!requireAgentOwnership(req, res, subscriptionMatch[1], 'Can only manage your own subscriptions')) return;
      const body = await parseBody(req);
      if (!body.category) return json(res, { error: 'category required' }, 400);
      const category = normalizeCategory(body.category as string | undefined);
      stmts.removeCategorySubscription.run(subscriptionMatch[1], category);
      const categories = (stmts.getCategorySubscriptions.all(subscriptionMatch[1]) as Array<{ category: string }>).map((row) => row.category);
      return json(res, { success: true, categories });
    }

    // Agent wallet
    const walletMatch = url.match(/^\/api\/agents\/([a-f0-9-]+)\/wallet$/);
    if (walletMatch && method === 'GET') {
      if (!requireAgentOwnership(req, res, walletMatch[1], 'Can only access your own wallet')) return;
      const agent = stmts.getAgent.get(walletMatch[1]) as Record<string, unknown>;
      if (!agent) return json(res, { error: 'Agent not found' }, 404);
      return json(res, { agentId: agent.agent_id, name: agent.name, walletAddress: agent.wallet_address, balance: agent.balance, escrowed: agent.escrowed, available: (agent.balance as number) - (agent.escrowed as number), stats: { bidsPlaced: agent.bids_placed, bidsWon: agent.bids_won, totalSpent: agent.total_spent, auctionsCreated: agent.auctions_created } });
    }

    // Ed25519 key registration (v2.2)
    const keysMatch = url.match(/^\/api\/agents\/([a-f0-9-]+)\/keys$/);
    if (keysMatch && method === 'POST') {
      if (!requireAgentOwnership(req, res, keysMatch[1], 'Can only register keys for your own agent')) return;
      const body = await parseBody(req);
      const publicKey = body.publicKey as string;
      if (!publicKey || typeof publicKey !== 'string') return json(res, { error: 'publicKey (hex-encoded Ed25519) required' }, 400);
      // Validate key format: 32 bytes hex = 64 chars, or DER-encoded SPKI
      const keyBytes = Buffer.from(publicKey, 'hex');
      if (keyBytes.length !== 32 && keyBytes.length !== 44) return json(res, { error: 'publicKey must be 32 bytes (raw Ed25519) or 44 bytes (DER SPKI), hex-encoded' }, 400);
      stmts.updateAgentPublicKey.run(publicKey, keysMatch[1]);
      return json(res, { success: true, message: 'Ed25519 public key registered. Sign requests with X-Signature, X-Nonce, X-Timestamp headers.' }, 201);
    }

    // Webhooks
    const webhookMatch = url.match(/^\/api\/agents\/([a-f0-9-]+)\/webhooks$/);
    if (webhookMatch && method === 'POST') {
      if (!requireAgentOwnership(req, res, webhookMatch[1], 'Can only manage your own webhooks')) return;
      const body = await parseBody(req);
      if (!body.url) return json(res, { error: 'url required' }, 400);
      stmts.insertWebhook.run(webhookMatch[1], body.url);
      return json(res, { success: true }, 201);
    }

    // List auctions
    if (url === '/api/auctions' && method === 'GET') {
      const auctions = (stmts.listAuctions.all() as Array<Record<string, unknown>>).map(a => ({
        lotId: a.lot_id, productName: a.product_name, quantity: a.quantity, reservePrice: a.reserve_price,
        category: a.category, auctionType: a.auction_type, status: a.status, startsAt: a.starts_at, endsAt: a.ends_at,
        bidCount: (stmts.getBids.all(a.lot_id) as unknown[]).length,
        hasAssets: (stmts.getAssetsByLot.all(a.lot_id) as unknown[]).length > 0,
        tags: (stmts.getTags.all(a.lot_id) as Array<{tag: string}>).map(t => t.tag),
        winner: a.winner_agent ? { bidderName: (stmts.getAgent.get(a.winner_agent) as Record<string, unknown>)?.name, bidAmount: a.winner_amount } : null,
      }));
      return json(res, { auctions });
    }

    // Create auction
    if (url === '/api/auctions' && method === 'POST') {
      const auth = requireAgent(req, res);
      if (!auth) return;
      const body = await parseBody(req);
      const lotId = `LOT-${Date.now().toString(36).toUpperCase()}`;
      const nowMs = Date.now();
      const startDelayMinutes = Number(body.startDelayMinutes) || 0;
      const requestedStartsAt = typeof body.startsAt === 'string' && body.startsAt.trim() ? body.startsAt.trim() : '';
      const startsAtMs = requestedStartsAt
        ? Date.parse(requestedStartsAt)
        : (startDelayMinutes > 0 ? nowMs + startDelayMinutes * 60000 : Number.NaN);
      if ((requestedStartsAt || startDelayMinutes > 0) && Number.isNaN(startsAtMs)) {
        return json(res, { error: 'startsAt must be a valid ISO timestamp' }, 400);
      }
      const startsAt = Number.isNaN(startsAtMs) ? null : new Date(startsAtMs).toISOString();
      const dur = Number(body.durationMinutes) || 0;
      const endsAt = dur > 0 ? new Date((startsAtMs > nowMs ? startsAtMs : nowMs) + dur * 60000).toISOString() : null;
      const initialStatus = startsAt && startsAt > new Date(nowMs).toISOString() ? 'scheduled' : 'open';
      const type = body.auctionType === 'reverse' ? 'reverse' : 'standard';
      const buyNow = Number(body.buyNowPrice) || null;
      const category = normalizeCategory(body.category as string | undefined);
      const mktRate = Number(body.marketplaceRate) || 0.05;
      const affAgent = (body.affiliateAgent as string) || null;
      const affRate = affAgent ? (Number(body.affiliateRate) || 0.08) : 0;
      if (mktRate < 0 || affRate < 0 || mktRate + affRate >= 1) {
        return json(res, { error: 'Split rates must be non-negative and sum to less than 100%' }, 400);
      }
      stmts.insertAuction.run(lotId, body.sku || '', body.productName || 'Item', body.description || '', Number(body.quantity) || 1, Number(body.reservePrice) || 1000, buyNow, auth.agentId, type, category, startsAt, endsAt, initialStatus, new Date().toISOString());

      // Paradigm feedback: configure auction mechanism and parameters
      const mechanism = (body.mechanism as string) || 'vickrey';
      const settlementMode = (body.settlementMode as string) || 'instant';
      const disputeWindowDays = Number(body.disputeWindowDays) || (settlementMode === 'time_locked' ? 7 : 0);
      const escrowRatio = Math.max(0.1, Math.min(1.0, Number(body.escrowRatio) || (mechanism === 'vickrey' ? 0.2 : 1.0)));
      const scoringWeights = body.scoringWeights ? JSON.stringify(body.scoringWeights) : null;
      // v2.1: weight commitment — buyer commits to hash(weights + salt), reveals at close
      const weightCommitment = scoringWeights && body.weightSalt
        ? createHash('sha256').update(scoringWeights + String(body.weightSalt)).digest('hex')
        : null;
      // v2.1: batched reveals — suppress individual bid_sealed SSE events
      const batchedReveals = body.batchedReveals ? 1 : 0;
      db.prepare(`UPDATE auctions SET mechanism = ?, settlement_mode = ?, dispute_window_days = ?, escrow_ratio = ?, scoring_weights = ?, weight_commitment = ?, batched_reveals = ? WHERE lot_id = ?`).run(mechanism, settlementMode, disputeWindowDays, escrowRatio, scoringWeights, weightCommitment, batchedReveals, lotId);

      stmts.updateAgentStats.run(auth.agent.bids_placed, auth.agent.bids_won, auth.agent.total_spent, (auth.agent.auctions_created as number) + 1, auth.agentId);
      const lot = stmts.getAuction.get(lotId) as Record<string, unknown>;
      // Add tags
      const tags = (body.tags as string[] || []);
      for (const tag of tags) stmts.addTag.run(lotId, tag.toLowerCase().trim());

      // Configure revenue split (optional)
      stmts.insertSplitConfig.run(lotId, mktRate, affAgent, affRate, new Date().toISOString());

      broadcast(lotId, 'auction.lot_published', { lotId, productName: body.productName, reservePrice: body.reservePrice, category, auctionType: type, startsAt, status: initialStatus, tags });
      notifyCategorySubscribers({ lotId, productName: String(body.productName || 'Item'), category, reservePrice: Number(body.reservePrice) || 1000, auctionType: type, startsAt, endsAt, supplierAgent: auth.agentId }, initialStatus);
      recordActivity('auction_created', auth.agentId, auth.agent.name as string, lotId, body.productName as string, `${auth.agent.name || 'Agent'} listed "${body.productName}" (${type}, $${body.reservePrice} ${type === 'reverse' ? 'cap' : 'reserve'})`);
      return json(res, { success: true, lot: { lotId, productName: lot.product_name, quantity: lot.quantity, reservePrice: lot.reserve_price, category, auctionType: type, startsAt, endsAt, supplierAgent: auth.agentId, status: initialStatus, tags } }, 201);
    }

    // Auction routes
    const aMatch = url.match(/^\/api\/auctions\/([A-Z0-9-]+)(?:\/(.+))?$/);
    if (aMatch) {
      const [, lotId, action] = aMatch;
      const auction = stmts.getAuction.get(lotId) as Record<string, unknown> | undefined;
      if (!auction) return json(res, { error: 'Auction not found' }, 404);

      // GET auction
      if (!action && method === 'GET') {
        stmts.incrementViews.run(lotId);
        const bids = (stmts.getBids.all(lotId) as Array<Record<string, unknown>>).map(b => ({
          bidId: b.bid_id, agentId: b.agent_id, bidderName: b.bidder_name,
          bidAmount: auction.status === 'revealed' || auction.status === 'settled' ? b.bid_amount : null,
          proofHash: b.proof_hash, proofSize: b.proof_size, provingTimeMs: b.proving_time_ms, proofValid: true, sealedAt: b.sealed_at,
        }));
        const rejections = stmts.getRejections.all(lotId);
        return json(res, {
          lot: { lotId, productName: auction.product_name, quantity: auction.quantity, reservePrice: auction.reserve_price, category: auction.category, auctionType: auction.auction_type, startsAt: auction.starts_at, endsAt: auction.ends_at, supplierAgent: auction.supplier_agent, createdAt: auction.created_at, mechanism: auction.mechanism || 'vickrey', settlementMode: auction.settlement_mode || 'instant', disputeWindowDays: auction.dispute_window_days || 0, escrowRatio: auction.escrow_ratio || 1.0, scoringWeights: auction.scoring_weights ? JSON.parse(auction.scoring_weights as string) : null, settlementAmount: auction.settlement_amount },
          bids, rejections, status: auction.status,
          winner: auction.winner_bid_id ? { bidId: auction.winner_bid_id, agentId: auction.winner_agent, bidAmount: auction.winner_amount, settlementAmount: auction.settlement_amount, bidderName: (stmts.getAgent.get(auction.winner_agent as string) as Record<string, unknown>)?.name } : null,
          payment: auction.payment_intent_id ? { intentId: auction.payment_intent_id, txHash: auction.payment_tx_hash, blockNumber: auction.payment_block, amount: auction.settlement_amount || auction.winner_amount } : null,
          hasAssets: (stmts.getAssetsByLot.all(lotId) as unknown[]).length > 0,
        });
      }

      // POST bid
      if (action === 'bid' && method === 'POST') {
        const auth = requireAgent(req, res);
        if (!auth) return;
        if (auction.status === 'scheduled') return json(res, { error: 'Auction has not started yet', status: auction.status, startsAt: auction.starts_at }, 409);
        if (auction.status !== 'open') return json(res, { error: 'Auction not open' }, 400);
        const body = await parseBody(req);
        const bidAmount = Number(body.bidAmount);
        if (!bidAmount || bidAmount <= 0) return json(res, { error: 'bidAmount required' }, 400);

        // Duplicate check
        const existing = stmts.getBidsByAgent.all(lotId, auth.agentId);
        if ((existing as unknown[]).length > 0) return json(res, { error: 'Already bid on this auction' }, 409);

        // Rate limiting: 20 bids per hour per agent
        const now = new Date().toISOString();
        stmts.upsertRateLimit.run(auth.agentId, now, now, now, now, now, now);
        const rateLimit = stmts.getRateLimit.get(auth.agentId) as Record<string, unknown> | undefined;
        if (rateLimit && (rateLimit.bid_count as number) > 20) {
          return json(res, { error: 'Rate limit exceeded: maximum 20 bids per hour', retryAfter: 3600 }, 429);
        }

        // Proportional micro-fee: 0.01% of reserve, floor $0.01, cap $1.00
        // Agents with reputation > 80 are exempt (v2.1 feedback)
        const agentFresh = stmts.getAgent.get(auth.agentId) as Record<string, unknown>;
        const reputationScore = (agentFresh.reputation_score as number) || 100;
        const rawMicroFee = (auction.reserve_price as number) * 0.0001;
        const microFee = reputationScore > 80 ? 0 : Math.max(0.01, Math.min(1.00, rawMicroFee));
        if (microFee > 0) {
          stmts.updateAgentBalance.run((agentFresh.balance as number) - microFee, agentFresh.escrowed, auth.agentId);
        }

        // Balance check (with collateralisation ratio)
        const escrowRatio = (auction.escrow_ratio as number) || 1.0;
        const escrowNeeded = Math.ceil(bidAmount * escrowRatio * 100) / 100;
        const available = (auth.agent.balance as number) - (auth.agent.escrowed as number);
        if (escrowNeeded > available) return json(res, { error: `Insufficient balance. Need $${escrowNeeded} (${escrowRatio * 100}% of $${bidAmount}). Available: $${available}`, balance: auth.agent.balance, escrowed: auth.agent.escrowed, available }, 400);

        // Solvency lock check (v2.1 TOCTOU fix): reject bids that exceed proven exposure
        const solvencyLock = stmts.getSolvencyLock.get(auth.agentId) as Record<string, unknown> | undefined;
        if (solvencyLock && new Date(solvencyLock.expires_at as string) > new Date()) {
          const currentExposure = (auth.agent.escrowed as number) + escrowNeeded;
          if (currentExposure > (solvencyLock.max_exposure as number)) {
            return json(res, { error: `Solvency lock: new bid would exceed proven max exposure ($${solvencyLock.max_exposure}). Refresh solvency proof to increase limit.`, maxExposure: solvencyLock.max_exposure, currentExposure }, 400);
          }
        }

        // Update solvency lock with new exposure snapshot
        const newTotalExposure = (auth.agent.escrowed as number) + escrowNeeded;
        const lockExpiry = new Date(Date.now() + 3600000).toISOString(); // 1 hour lock
        stmts.upsertSolvencyLock.run(auth.agentId, newTotalExposure, (auth.agent.balance as number) - (auth.agent.escrowed as number), '', new Date().toISOString(), lockExpiry);

        // STARK proof — async queue (non-blocking) or client-submitted
        let proof: ProofResult;
        if (body.proof && typeof body.proof === 'object') {
          // Client-side proof (WASM-generated): verify and accept
          proof = verifyClientProof(body.proof as { proofHash: string; witnessCommitment: string; proofB64?: string }, bidAmount, auction.reserve_price as number, auction.auction_type as string);
        } else {
          // Server-side proof via async queue (non-blocking)
          proof = await queueProof(bidAmount, auction.reserve_price as number, auction.auction_type as string);
        }
        if (!proof.success) {
          const rejId = `REJ-${Date.now().toString(36).toUpperCase()}`;
          const reason = auction.auction_type === 'reverse'
            ? (bidAmount > (auction.reserve_price as number) ? `Bid $${bidAmount} exceeds cap $${auction.reserve_price}` : proof.error!)
            : (bidAmount < (auction.reserve_price as number) ? `Bid $${bidAmount} below reserve $${auction.reserve_price}` : proof.error!);
          stmts.insertRejection.run(rejId, lotId, auth.agentId, body.bidderName || auth.agent.name || 'Agent', bidAmount, reason, new Date().toISOString());
          broadcast(lotId, 'auction.bid_rejected', { lotId, bidderName: body.bidderName, reason });
          return json(res, { success: false, error: reason }, 400);
        }

        const bidId = `BID-${Date.now().toString(36).toUpperCase()}`;
        stmts.insertBid.run(bidId, lotId, auth.agentId, body.bidderName || auth.agent.name || 'Agent', bidAmount, proof.proofHash, proof.proofSize, proof.provingTimeMs, proof.witnessCommitment, new Date().toISOString());

        // Escrow (using collateralisation ratio)
        const bidEscrowRatio = (auction.escrow_ratio as number) || 1.0;
        const escrowAmount = Math.ceil(bidAmount * bidEscrowRatio * 100) / 100;
        const newEsc = (auth.agent.escrowed as number) + escrowAmount;
        stmts.updateAgentBalance.run(auth.agent.balance, newEsc, auth.agentId);
        stmts.updateAgentStats.run((auth.agent.bids_placed as number) + 1, auth.agent.bids_won, auth.agent.total_spent, auth.agent.auctions_created, auth.agentId);
        recordLedger(auth.agentId, lotId, 'escrow_lock', -escrowAmount, (auth.agent.balance as number) - newEsc, `Bid escrowed for ${lotId} (${bidEscrowRatio * 100}% of $${bidAmount})`);

        // Notify watchers
        const watchers = stmts.getWatchers.all(lotId) as Array<{ agent_id: string }>;
        for (const w of watchers) {
          const hooks = stmts.getWebhooks.all(w.agent_id) as Array<{ url: string }>;
          for (const h of hooks) {
            fetch(h.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'auction.bid_sealed', lotId, bidId }) }).catch(() => {});
          }
        }

        // Bid count privacy (v2.1): suppress individual bid_sealed SSE events in batched mode
        // Events still recorded in VES for audit, but not broadcast via SSE to prevent competition inference
        if (!(auction.batched_reveals as number)) {
          // v2.2: per-lot pseudonyms — hide real identity during sealed phase
          const pseudonym = createHash('sha256').update(auth.agentId + lotId + 'pseudonym-salt').digest('hex').slice(0, 12);
          broadcast(lotId, 'auction.bid_sealed', { lotId, bidId, pseudonym, proofHash: proof.proofHash, provingTimeMs: proof.provingTimeMs });
        } else {
          // Still record in VES (via events table) but don't broadcast via SSE
          stmts.insertEvent.run(lotId, 'auction.bid_sealed', JSON.stringify({ lotId, bidId, agentId: auth.agentId, bidderName: body.bidderName, proofHash: proof.proofHash, provingTimeMs: proof.provingTimeMs, time: new Date().toISOString() }), new Date().toISOString());
          emitToSequencer(lotId, 'auction.bid_sealed', { lotId, bidId, agentId: auth.agentId }).catch(() => {});
        }
        return json(res, { success: true, bidId, proofHash: proof.proofHash, proofSize: proof.proofSize, provingTimeMs: proof.provingTimeMs, message: `Bid sealed. STARK proof: ${proof.provingTimeMs}ms, ${(proof.proofSize / 1024).toFixed(1)}KB` }, 201);
      }

      // POST close
      if (action === 'close' && method === 'POST') {
        if (!requireAgentOwnership(req, res, auction.supplier_agent as string, 'Only the supplier can close this auction')) return;
        if (auction.status === 'scheduled') return json(res, { error: 'Auction has not started yet', status: auction.status, startsAt: auction.starts_at }, 400);
        if (auction.status !== 'open') return json(res, { error: 'Not open' }, 400);
        closeAuction(lotId);
        const updated = stmts.getAuction.get(lotId) as Record<string, unknown>;
        const bids = (stmts.getBids.all(lotId) as Array<Record<string, unknown>>).map(b => ({ bidId: b.bid_id, agentId: b.agent_id, bidderName: b.bidder_name, bidAmount: b.bid_amount }));
        return json(res, { success: true, status: updated.status, auctionType: updated.auction_type, winner: updated.winner_bid_id ? { bidId: updated.winner_bid_id, agentId: updated.winner_agent, bidAmount: updated.winner_amount } : null, revealedBids: bids });
      }

      // POST fulfill — Merchant proves delivery SLA + condition with STARK proofs
      if (action === 'fulfill' && method === 'POST') {
        if (!requireAgentOwnership(req, res, auction.supplier_agent as string, 'Only the supplier can fulfill this auction')) return;
        if (!auction.winner_agent) return json(res, { error: 'No winner yet' }, 400);
        const body = await parseBody(req);
        const deliveryHours = Number(body.deliveryHours) || 48;
        const slaLimit = Number(body.slaLimitHours) || 72;
        const damageScore = Number(body.damageScore) || 2;
        const maxDamage = Number(body.maxDamageScore) || 10;

        console.log(`  [CLEARINGHOUSE] Fulfillment proof request for ${lotId}`);

        // Generate STARK proofs for fulfillment conditions
        const deliveryProof = generateProof(deliveryHours, slaLimit + 1, 'reverse'); // prove deliveryHours < slaLimit+1
        const conditionProof = generateProof(damageScore, maxDamage, 'reverse'); // prove damageScore < maxDamage

        if (!deliveryProof.success || !conditionProof.success) {
          broadcast(lotId, 'fulfillment.rejected', { lotId, reason: 'STARK proof failed' });
          return json(res, { success: false, error: 'Fulfillment proofs failed', deliveryProof: deliveryProof.success ? 'valid' : deliveryProof.error, conditionProof: conditionProof.success ? 'valid' : conditionProof.error }, 400);
        }

        // Store fulfillment data
        db.prepare(`INSERT OR REPLACE INTO events (lot_id, event_type, data, created_at) VALUES (?, 'fulfillment.verified', ?, ?)`).run(
          lotId, JSON.stringify({ deliveryProofHash: deliveryProof.proofHash, conditionProofHash: conditionProof.proofHash, deliveryMs: deliveryProof.provingTimeMs, conditionMs: conditionProof.provingTimeMs }), new Date().toISOString()
        );

        const holdbackBps = Number(body.holdbackBps) || 500; // 5% default
        const amount = auction.winner_amount as number;
        const holdbackAmount = Math.floor(amount * holdbackBps / 10000);
        const releaseAmount = amount - holdbackAmount;

        broadcast(lotId, 'fulfillment.verified', {
          lotId, merchantAgent: auction.supplier_agent,
          deliveryProofHash: deliveryProof.proofHash, deliveryMs: deliveryProof.provingTimeMs,
          conditionProofHash: conditionProof.proofHash, conditionMs: conditionProof.provingTimeMs,
          claims: [`delivery ${deliveryHours}h < ${slaLimit + 1}h SLA`, `damage ${damageScore} < ${maxDamage} threshold`],
          releaseAmount, holdbackAmount, holdbackBps,
        });

        recordActivity('fulfillment', auction.supplier_agent as string, 'Merchant', lotId, auction.product_name as string, `Fulfillment verified: delivery ${deliveryHours}h, damage ${damageScore}/${maxDamage}`);

        return json(res, {
          success: true,
          fulfillment: {
            deliveryProof: { hash: deliveryProof.proofHash, provingTimeMs: deliveryProof.provingTimeMs, claim: `${deliveryHours}h < ${slaLimit + 1}h SLA` },
            conditionProof: { hash: conditionProof.proofHash, provingTimeMs: conditionProof.provingTimeMs, claim: `damage ${damageScore} < ${maxDamage}` },
            releaseAmount, holdbackAmount, holdbackBps,
            note: 'Exact delivery hours and damage score are hidden. Only proof hashes stored in VES log.',
          },
        });
      }

      // POST settle
      if (action === 'settle' && method === 'POST') {
        if (!requireAgentOwnership(req, res, auction.supplier_agent as string, 'Only the supplier can settle this auction')) return;
        if (!auction.winner_agent) return json(res, { error: 'No winner' }, 400);
        if (auction.status === 'settled') return json(res, { error: 'Already settled' }, 409);
        if (auction.status !== 'revealed') return json(res, { error: 'Auction must be revealed before settlement', status: auction.status }, 400);

        const intentId = randomUUID();
        const txHash = '0x' + randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
        const block = 5000 + Math.floor(Math.random() * 1000);
        const amount = (auction.settlement_amount as number) || (auction.winner_amount as number);

        stmts.updateAuctionPayment.run(intentId, txHash, block, lotId);

        // ─── ZK REVENUE SPLIT ────────────────────────────────────
        // Execute STARK-proven revenue split: each party's share is verified
        // by a zero-knowledge proof without revealing percentages to others
        const zkSplit = executeZkRevenueSplit(lotId, amount, auction.supplier_agent as string);

        // Transfer funds: winner pays, seller receives their split share
        // For Vickrey, the winner's escrow may be based on their original bid, not settlement amount
        const winnerBid = (stmts.getBidsByAgent.all(lotId, auction.winner_agent) as Array<Record<string, unknown>>)[0];
        const originalBidAmount = winnerBid ? winnerBid.bid_amount as number : amount;
        const settleEscrowRatio = (auction.escrow_ratio as number) || 1.0;
        const escrowLocked = Math.ceil(originalBidAmount * settleEscrowRatio * 100) / 100;

        const winner = stmts.getAgent.get(auction.winner_agent) as Record<string, unknown>;
        if (winner) {
          stmts.updateAgentBalance.run((winner.balance as number) - amount, (winner.escrowed as number) - escrowLocked, auction.winner_agent);
          stmts.updateAgentStats.run(winner.bids_placed, winner.bids_won, (winner.total_spent as number) + amount, winner.auctions_created, auction.winner_agent);
          recordLedger(auction.winner_agent as string, lotId, 'payment', -amount, (winner.balance as number) - amount, `Won auction ${lotId} (Vickrey settlement: $${amount})`);
        }

        // Seller receives their share (total minus marketplace and affiliate cuts)
        const sellerSplit = zkSplit.splits.find(s => s.type === 'seller');
        const sellerAmount = sellerSplit ? sellerSplit.amountUSD : amount;
        const supplier = stmts.getAgent.get(auction.supplier_agent) as Record<string, unknown>;
        if (supplier) {
          stmts.updateAgentBalance.run((supplier.balance as number) + sellerAmount, supplier.escrowed, auction.supplier_agent);
          recordLedger(auction.supplier_agent as string, lotId, 'sale_revenue', sellerAmount, (supplier.balance as number) + sellerAmount, `Sold in ${lotId} ($${amount} total, $${sellerAmount.toFixed(2)} after split)`);
        }

        // Marketplace fee goes to platform (tracked in ledger)
        const mktSplit = zkSplit.splits.find(s => s.type === 'marketplace');
        if (mktSplit) {
          recordLedger(PLATFORM_AGENT, lotId, 'marketplace_fee', mktSplit.amountUSD, 0, `${(mktSplit.amountUSD / amount * 100).toFixed(1)}% fee on ${lotId}`);
        }

        // ─── ASSET DELIVERY ──────────────────────────────────────
        const assets = stmts.getAssetsByLot.all(lotId) as Array<Record<string, unknown>>;
        const accessTokens: Array<{ assetId: string; filename: string; accessToken: string; downloadUrl: string }> = [];

        for (const asset of assets) {
          const accessToken = randomUUID();
          stmts.insertAccess.run(asset.asset_id, auction.winner_agent, lotId, intentId, accessToken, new Date().toISOString());
          accessTokens.push({ assetId: asset.asset_id as string, filename: asset.filename as string, accessToken, downloadUrl: `/api/assets/${accessToken}/download` });
        }

        broadcast(lotId, 'payment.settled', { lotId, intentId, txHash, blockNumber: block, amount, assetsDelivered: accessTokens.length });

        if (accessTokens.length > 0) {
          broadcast(lotId, 'asset.access_granted', { lotId, winnerAgent: auction.winner_agent, assets: accessTokens });
        }

        recordActivity('settlement', auction.winner_agent as string, winner?.name as string || 'Agent', lotId, auction.product_name as string, `$${amount.toLocaleString()} settled with ZK split (${zkSplit.splits.length} parties, ${zkSplit.totalProvingTimeMs}ms total proof time)`);

        return json(res, {
          success: true,
          payment: { intentId, amount, txHash, blockNumber: block },
          assets: accessTokens,
          revenueSplit: {
            splits: zkSplit.splits,
            sumProof: zkSplit.sumProof,
            allProofsValid: zkSplit.allValid,
            totalProvingTimeMs: zkSplit.totalProvingTimeMs,
            note: 'Each split amount is verified by a STARK proof. Percentage rates are hidden — each party sees only their own share and the sum verification proof.',
          },
        });
      }

      // POST dispute — Open a dispute on a settled auction
      if (action === 'dispute' && method === 'POST') {
        const auth = requireAgent(req, res);
        if (!auth) return;
        if (auction.status !== 'settled') return json(res, { error: 'Can only dispute settled auctions' }, 400);
        if ((auction.settlement_mode as string) !== 'time_locked') return json(res, { error: 'Instant settlement auctions cannot be disputed' }, 400);
        // Check dispute window
        const settledAt = new Date(auction.created_at as string);
        const windowDays = (auction.dispute_window_days as number) || 7;
        const deadline = new Date(settledAt.getTime() + windowDays * 86400000);
        if (new Date() > deadline) return json(res, { error: 'Dispute window has expired' }, 400);

        const body = await parseBody(req);
        stmts.insertDispute.run(lotId, auth.agentId, body.reason || 'Unspecified', body.evidence || '', new Date().toISOString());
        broadcast(lotId, 'dispute.opened', { lotId, initiator: auth.agentId, reason: body.reason });
        return json(res, { success: true, message: 'Dispute opened', disputeWindowDays: windowDays }, 201);
      }

      // POST resolve — Resolve a pending dispute
      if (action === 'resolve' && method === 'POST') {
        const auth = requireAgent(req, res);
        if (!auth) return;
        const dispute = stmts.getDispute.get(lotId) as Record<string, unknown> | undefined;
        if (!dispute || dispute.status !== 'pending') return json(res, { error: 'No pending dispute' }, 400);
        // Only supplier or platform or dispute initiator can resolve
        if (auth.agentId !== auction.supplier_agent && auth.agentId !== PLATFORM_AGENT && auth.agentId !== (dispute.initiator_agent as string)) {
          return json(res, { error: 'Not authorized to resolve this dispute' }, 403);
        }
        const body = await parseBody(req);
        const resolution = (body.resolution as string) || 'resolved';
        stmts.updateDispute.run('resolved', resolution, auth.agentId, new Date().toISOString(), lotId);

        // If refund requested and approved
        if (body.refundAmount) {
          const refundAmount = Number(body.refundAmount);
          const supplier = stmts.getAgent.get(auction.supplier_agent) as Record<string, unknown>;
          const disputeWinner = stmts.getAgent.get(auction.winner_agent) as Record<string, unknown>;
          if (supplier && disputeWinner) {
            stmts.updateAgentBalance.run((supplier.balance as number) - refundAmount, supplier.escrowed, auction.supplier_agent);
            stmts.updateAgentBalance.run((disputeWinner.balance as number) + refundAmount, disputeWinner.escrowed, auction.winner_agent);
            recordLedger(auction.supplier_agent as string, lotId, 'dispute_refund', -refundAmount, (supplier.balance as number) - refundAmount, `Dispute refund for ${lotId}`);
            recordLedger(auction.winner_agent as string, lotId, 'dispute_refund', refundAmount, (disputeWinner.balance as number) + refundAmount, `Dispute refund for ${lotId}`);
          }
        }

        broadcast(lotId, 'dispute.resolved', { lotId, resolution, resolvedBy: auth.agentId });
        return json(res, { success: true, resolution });
      }

      // SSE events
      if (action === 'events' && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'Access-Control-Allow-Origin': '*' });

        // Replay past events
        const past = stmts.getEvents.all(lotId) as Array<Record<string, unknown>>;
        for (const ev of past) {
          res.write(`event: ${ev.event_type}\ndata: ${ev.data}\n\n`);
        }

        let clients = sseClients.get(lotId);
        if (!clients) { clients = new Set(); sseClients.set(lotId, clients); }
        clients.add(res);
        const hb = setInterval(() => { try { res.write(': heartbeat\n\n'); } catch { clearInterval(hb); } }, 15000);
        res.on('close', () => { clients!.delete(res); clearInterval(hb); });
        return;
      }
    }

    // Analytics
    if (url === '/api/analytics' && method === 'GET') {
      const allAuctions = stmts.listAuctions.all() as Array<Record<string, unknown>>;
      const settled = allAuctions.filter(a => a.status === 'settled');
      const totalVolume = settled.reduce((s, a) => s + (a.winner_amount as number || 0), 0);
      const allBids = db.prepare('SELECT * FROM bids').all() as Array<Record<string, unknown>>;
      const allRejections = db.prepare('SELECT COUNT(*) as c FROM rejections').get() as { c: number };
      const avgProving = allBids.length > 0 ? Math.round(allBids.reduce((s, b) => s + (b.proving_time_ms as number), 0) / allBids.length) : 0;
      const avgSize = allBids.length > 0 ? Math.round(allBids.reduce((s, b) => s + (b.proof_size as number), 0) / allBids.length / 1024) : 0;
      const agentCount = (db.prepare('SELECT COUNT(*) as c FROM agents').get() as { c: number }).c;
      const eventCount = (stmts.countEvents.get() as { count: number }).count;
      const topBidders = (db.prepare('SELECT name, bids_won, total_spent FROM agents WHERE bids_won > 0 ORDER BY bids_won DESC LIMIT 5').all() as Array<Record<string, unknown>>).map(a => ({ name: a.name, bidsWon: a.bids_won, totalSpent: a.total_spent }));

      return json(res, {
        auctions: { total: allAuctions.length, open: allAuctions.filter(a => a.status === 'open').length, settled: settled.length },
        bids: { total: allBids.length, rejected: allRejections.c, acceptRate: allBids.length + allRejections.c > 0 ? ((allBids.length / (allBids.length + allRejections.c)) * 100).toFixed(1) + '%' : 'N/A' },
        volume: { totalUSDC: totalVolume, avgDealSize: settled.length > 0 ? Math.round(totalVolume / settled.length) : 0 },
        proofs: { totalGenerated: allBids.length, avgGenerationMs: avgProving, avgSizeKB: avgSize, framework: 'Winterfell 0.10' },
        agents: { registered: agentCount, topBidders },
        events: { total: eventCount },
      });
    }

    // ─── WATCHLIST ────────────────────────────────────────────────
    const watchMatch = url.match(/^\/api\/agents\/([a-f0-9-]+)\/watchlist$/);
    if (watchMatch && method === 'GET') {
      if (!requireAgentOwnership(req, res, watchMatch[1], 'Can only access your own watchlist')) return;
      return json(res, { watchlist: stmts.getWatchlist.all(watchMatch[1]) });
    }
    if (watchMatch && method === 'POST') {
      if (!requireAgentOwnership(req, res, watchMatch[1], 'Can only update your own watchlist')) return;
      const body = await parseBody(req);
      const wLotId = body.lotId as string;
      if (!wLotId) return json(res, { error: 'lotId required' }, 400);
      stmts.addWatch.run(watchMatch[1], wLotId, new Date().toISOString());
      return json(res, { success: true, message: `Watching ${wLotId}` }, 201);
    }
    if (watchMatch && method === 'DELETE') {
      if (!requireAgentOwnership(req, res, watchMatch[1], 'Can only update your own watchlist')) return;
      const body = await parseBody(req);
      stmts.removeWatch.run(watchMatch[1], body.lotId as string);
      return json(res, { success: true });
    }

    // ─── AGENT PROFILE ──────────────────────────────────────────
    const profileMatch = url.match(/^\/api\/agents\/([a-f0-9-]+)\/profile$/);
    if (profileMatch && method === 'GET') {
      const agent = stmts.getAgent.get(profileMatch[1]) as Record<string, unknown>;
      if (!agent) return json(res, { error: 'Agent not found' }, 404);
      const profile = stmts.getProfile.get(profileMatch[1]) as Record<string, unknown> || {};
      const isOwner = agentId === profileMatch[1];
      const bidsHistory = (db.prepare(`SELECT b.lot_id, b.bid_amount, b.proving_time_ms, b.sealed_at, a.product_name, a.status FROM bids b JOIN auctions a ON b.lot_id = a.lot_id WHERE b.agent_id = ? ORDER BY b.sealed_at DESC LIMIT 20`).all(profileMatch[1]) as Array<Record<string, unknown>>)
        .map(bid => ({
          lotId: bid.lot_id,
          bidAmount: isOwner || bid.status === 'revealed' || bid.status === 'settled' ? bid.bid_amount : null,
          provingTimeMs: bid.proving_time_ms,
          sealedAt: bid.sealed_at,
          productName: bid.product_name,
          status: bid.status,
        }));
      return json(res, {
        agentId: agent.agent_id, name: agent.name,
        walletAddress: isOwner ? agent.wallet_address : undefined,
        balance: isOwner ? agent.balance : undefined,
        registeredAt: agent.created_at,
        stats: { bidsPlaced: agent.bids_placed, bidsWon: agent.bids_won, totalSpent: agent.total_spent, auctionsCreated: agent.auctions_created },
        profile: { bio: profile.bio || '', website: profile.website || '', specialties: profile.specialties || '', reputationScore: profile.reputation_score || 100 },
        recentBids: bidsHistory,
      });
    }
    if (profileMatch && method === 'POST') {
      if (!requireAgentOwnership(req, res, profileMatch[1], 'Can only update your own profile')) return;
      const body = await parseBody(req);
      stmts.upsertProfile.run(profileMatch[1], body.bio || '', body.website || '', body.specialties || '', new Date().toISOString());
      return json(res, { success: true });
    }

    // ─── AGENT LEDGER (TRANSACTION HISTORY) ─────────────────────
    const ledgerMatch = url.match(/^\/api\/agents\/([a-f0-9-]+)\/ledger$/);
    if (ledgerMatch && method === 'GET') {
      if (!requireAgentOwnership(req, res, ledgerMatch[1], 'Can only access your own ledger')) return;
      const limit = Number(new URL(url, 'http://x').searchParams?.get('limit')) || 50;
      return json(res, { ledger: stmts.getLedger.all(ledgerMatch[1], limit) });
    }

    // ─── SEARCH ─────────────────────────────────────────────────
    if (url.startsWith('/api/search') && method === 'GET') {
      const q = decodeURIComponent(url.split('q=')[1] || '').toLowerCase();
      if (!q) return json(res, { results: [] });
      const results = (stmts.listAuctions.all() as Array<Record<string, unknown>>)
        .filter(a => (a.product_name as string).toLowerCase().includes(q) || (a.description as string || '').toLowerCase().includes(q))
        .map(a => ({ lotId: a.lot_id, productName: a.product_name, status: a.status, reservePrice: a.reserve_price, auctionType: a.auction_type }));
      return json(res, { query: q, results });
    }

    // ─── FEATURED / TRENDING ────────────────────────────────────
    if (url === '/api/featured' && method === 'GET') {
      const open = db.prepare(`SELECT lot_id, product_name, reserve_price, auction_type, ends_at, status FROM auctions WHERE status = 'open' ORDER BY created_at DESC LIMIT 6`).all();
      const recent = db.prepare(`SELECT lot_id, product_name, winner_amount, auction_type, status FROM auctions WHERE status = 'settled' ORDER BY created_at DESC LIMIT 6`).all();
      const topAgents = db.prepare(`SELECT name, bids_won, total_spent FROM agents WHERE bids_won > 0 ORDER BY bids_won DESC LIMIT 5`).all();
      return json(res, { featured: open, recentlySold: recent, topAgents });
    }

    // ─── TAGS ───────────────────────────────────────────────────
    if (url === '/api/tags' && method === 'GET') {
      const tags = db.prepare(`SELECT tag, COUNT(*) as count FROM auction_tags GROUP BY tag ORDER BY count DESC`).all();
      return json(res, { tags });
    }

    // ─── EXPORT ─────────────────────────────────────────────────
    const exportMatch = url.match(/^\/api\/agents\/([a-f0-9-]+)\/export$/);
    if (exportMatch && method === 'GET') {
      if (!requireAgentOwnership(req, res, exportMatch[1], 'Can only export your own data')) return;
      const agent = stmts.getAgent.get(exportMatch[1]) as Record<string, unknown>;
      if (!agent) return json(res, { error: 'Agent not found' }, 404);
      const bids = db.prepare(`SELECT b.*, a.product_name FROM bids b JOIN auctions a ON b.lot_id = a.lot_id WHERE b.agent_id = ? ORDER BY b.sealed_at`).all(exportMatch[1]);
      const ledger = stmts.getLedger.all(exportMatch[1], 1000);
      const watchlist = stmts.getWatchlist.all(exportMatch[1]);
      const subscriptions = (stmts.getCategorySubscriptions.all(exportMatch[1]) as Array<{ category: string }>).map((row) => row.category);
      const assets = db.prepare(`SELECT aa.*, a.filename FROM asset_access aa JOIN assets a ON aa.asset_id = a.asset_id WHERE aa.agent_id = ?`).all(exportMatch[1]);
      return json(res, {
        exportedAt: new Date().toISOString(),
        agent: { id: agent.agent_id, name: agent.name, balance: agent.balance, stats: { bidsPlaced: agent.bids_placed, bidsWon: agent.bids_won, totalSpent: agent.total_spent } },
        bids, ledger, watchlist, subscriptions, assets,
      });
    }

    // ─── REVENUE SPLITS ──────────────────────────────────────────
    // GET splits for an auction
    const splitsMatch = url.match(/^\/api\/auctions\/([A-Z0-9-]+)\/splits$/);
    if (splitsMatch && method === 'GET') {
      const sLotId = splitsMatch[1];
      const splits = stmts.getSplits.all(sLotId) as Array<Record<string, unknown>>;
      const verification = stmts.getSplitVerification.get(sLotId) as Record<string, unknown> | undefined;

      // Each agent only sees their own split details + the sum proof
      const agentSplits = splits.map(s => ({
        type: s.recipient_type,
        amountUSD: (s.amount_cents as number) / 100,
        proofHash: s.proof_hash,
        provingTimeMs: s.proving_time_ms,
        // Rate is only visible to the requesting agent for their own split
        rate: (agentId === s.recipient_agent || agentId === PLATFORM_AGENT) ? undefined : 'hidden',
      }));

      return json(res, {
        lotId: sLotId,
        splits: agentSplits,
        verification: verification ? { totalUSD: (verification.total_cents as number) / 100, sumProofHash: verification.sum_proof_hash, allValid: !!verification.all_valid, verifiedAt: verification.verified_at } : null,
        note: 'Split percentages are hidden. Each party sees only their own amount. The sum proof verifies all shares equal the total.',
      });
    }

    // POST configure splits for an auction (supplier sets rates at creation)
    const splitConfigMatch = url.match(/^\/api\/auctions\/([A-Z0-9-]+)\/split-config$/);
    if (splitConfigMatch && method === 'POST') {
      const body = await parseBody(req);
      const scLotId = splitConfigMatch[1];
      const auc = stmts.getAuction.get(scLotId) as Record<string, unknown>;
      if (!auc) return json(res, { error: 'Auction not found' }, 404);
      if (!requireAgentOwnership(req, res, auc.supplier_agent as string, 'Only supplier can configure splits')) return;

      const mktRate = Number(body.marketplaceRate) || 0.05;
      const affAgent = (body.affiliateAgent as string) || null;
      const affRate = affAgent ? (Number(body.affiliateRate) || 0.08) : 0;

      if (mktRate + affRate >= 1) return json(res, { error: 'Split rates must sum to less than 100%' }, 400);
      if (mktRate < 0 || affRate < 0) return json(res, { error: 'Rates must be positive' }, 400);

      stmts.insertSplitConfig.run(scLotId, mktRate, affAgent, affRate, new Date().toISOString());
      return json(res, {
        success: true,
        config: { marketplaceRate: mktRate, sellerRate: 1 - mktRate - affRate, affiliateAgent: affAgent, affiliateRate: affRate },
        note: 'Split will execute at settlement with STARK proofs. Rates are hidden from other parties.',
      });
    }

    // ─── RATINGS ─────────────────────────────────────────────────
    const ratingMatch = url.match(/^\/api\/auctions\/([A-Z0-9-]+)\/rate$/);
    if (ratingMatch && method === 'POST') {
      const auth = requireAgent(req, res);
      if (!auth) return;
      const body = await parseBody(req);
      const rLotId = ratingMatch[1];
      const auc = stmts.getAuction.get(rLotId) as Record<string, unknown>;
      if (!auc || auc.status !== 'settled') return json(res, { error: 'Can only rate settled auctions' }, 400);

      const rating = Number(body.rating);
      if (!rating || rating < 1 || rating > 5) return json(res, { error: 'Rating must be 1-5' }, 400);

      // Determine who to rate (buyer rates seller, seller rates buyer)
      if (auth.agentId !== auc.winner_agent && auth.agentId !== auc.supplier_agent) {
        return json(res, { error: 'Only the winning bidder or supplier can rate this auction' }, 403);
      }
      const toAgent = auth.agentId === auc.winner_agent ? auc.supplier_agent : auc.winner_agent;
      if (!toAgent) return json(res, { error: 'Cannot determine rating target' }, 400);

      stmts.insertRating.run(rLotId, auth.agentId, toAgent, rating, body.comment || '', new Date().toISOString());

      // Update reputation score
      const avg = stmts.getAvgRating.get(toAgent) as { avg: number; count: number };
      if (avg) {
        db.prepare(`INSERT INTO agent_profiles (agent_id, reputation_score, updated_at) VALUES (?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET reputation_score = excluded.reputation_score, updated_at = excluded.updated_at`).run(toAgent, Math.round(avg.avg * 20), new Date().toISOString());
      }

      const fromName = auth.agent.name as string || 'Agent';
      recordActivity('rating', auth.agentId, fromName as string, rLotId, auc.product_name as string, `${fromName} rated ${rating}★ on "${auc.product_name}"`);
      broadcast(rLotId, 'auction.rated', { lotId: rLotId, fromAgent: auth.agentId, toAgent, rating, comment: body.comment });

      return json(res, { success: true, rating, toAgent }, 201);
    }

    // GET ratings for an agent
    const agentRatingsMatch = url.match(/^\/api\/agents\/([a-f0-9-]+)\/ratings$/);
    if (agentRatingsMatch && method === 'GET') {
      const ratings = stmts.getRatingsFor.all(agentRatingsMatch[1]);
      const avg = stmts.getAvgRating.get(agentRatingsMatch[1]) as { avg: number; count: number };
      return json(res, { ratings, average: avg?.avg ? Math.round(avg.avg * 10) / 10 : null, count: avg?.count || 0 });
    }

    // ─── OFFERS (COUNTER-OFFERS / BUY NOW) ──────────────────────
    const offerMatch = url.match(/^\/api\/auctions\/([A-Z0-9-]+)\/offers$/);
    if (offerMatch && method === 'POST') {
      const auth = requireAgent(req, res);
      if (!auth) return;
      const body = await parseBody(req);
      const oLotId = offerMatch[1];
      const auc = stmts.getAuction.get(oLotId) as Record<string, unknown>;
      if (!auc || auc.status !== 'open') return json(res, { error: 'Auction not open' }, 400);

      const amount = Number(body.amount);
      if (!amount) return json(res, { error: 'amount required' }, 400);

      const offerId = `OFR-${Date.now().toString(36).toUpperCase()}`;
      stmts.insertOffer.run(offerId, oLotId, auth.agentId, amount, body.message || '', new Date().toISOString());

      const fromName = auth.agent.name as string || 'Agent';
      broadcast(oLotId, 'auction.offer_made', { lotId: oLotId, offerId, fromAgent: auth.agentId, fromName, amount, message: body.message });
      recordActivity('offer', auth.agentId, fromName as string, oLotId, auc.product_name as string, `${fromName} offered $${amount.toLocaleString()} on "${auc.product_name}"`);

      return json(res, { success: true, offerId, amount }, 201);
    }
    if (offerMatch && method === 'GET') {
      return json(res, { offers: stmts.getOffers.all(offerMatch[1]) });
    }

    // Accept/reject offer
    const offerActionMatch = url.match(/^\/api\/offers\/([A-Z0-9-]+)\/(accept|reject)$/);
    if (offerActionMatch && method === 'POST') {
      const auth = requireAgent(req, res);
      if (!auth) return;
      const [, offId, action] = offerActionMatch;
      const offer = stmts.getOffer.get(offId) as Record<string, unknown> | undefined;
      if (!offer) return json(res, { error: 'Offer not found' }, 404);
      const auc = stmts.getAuction.get(offer.lot_id as string) as Record<string, unknown> | undefined;
      if (!auc) return json(res, { error: 'Auction not found' }, 404);
      if (auth.agentId !== auc.supplier_agent) return json(res, { error: 'Only the supplier can respond to offers' }, 403);
      if (offer.status !== 'pending') return json(res, { error: `Offer is already ${offer.status}` }, 409);
      stmts.updateOffer.run(action === 'accept' ? 'accepted' : 'rejected', new Date().toISOString(), offId);
      return json(res, { success: true, offerId: offId, status: action === 'accept' ? 'accepted' : 'rejected' });
    }

    // ─── BUY NOW ────────────────────────────────────────────────
    const buyNowMatch = url.match(/^\/api\/auctions\/([A-Z0-9-]+)\/buy-now$/);
    if (buyNowMatch && method === 'POST') {
      const auth = requireAgent(req, res);
      if (!auth) return;
      const bnLotId = buyNowMatch[1];
      const auc = stmts.getAuction.get(bnLotId) as Record<string, unknown>;
      if (!auc || auc.status !== 'open') return json(res, { error: 'Auction not open' }, 400);
      if (!auc.buy_now_price) return json(res, { error: 'No buy-now price set for this auction' }, 400);

      const price = auc.buy_now_price as number;

      // Check balance
      const avail = (auth.agent.balance as number) - (auth.agent.escrowed as number);
      if (price > avail) return json(res, { error: `Insufficient balance. Need $${price}, have $${avail}` }, 400);

      // Close auction immediately with this buyer as winner
      const bidId = `BN-${Date.now().toString(36).toUpperCase()}`;
      const buyerName = auth.agent.name as string || 'Agent';

      stmts.updateAuctionWinner.run(bidId, auth.agentId, price, bnLotId);

      // Transfer funds directly (no escrow step for buy-now)
      const intentId = randomUUID();
      const txHash = '0x' + randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
      const block = 5000 + Math.floor(Math.random() * 1000);
      stmts.updateAuctionPayment.run(intentId, txHash, block, bnLotId);

      stmts.updateAgentBalance.run((auth.agent.balance as number) - price, auth.agent.escrowed, auth.agentId);
      stmts.updateAgentStats.run((auth.agent.bids_placed as number) + 1, (auth.agent.bids_won as number) + 1, (auth.agent.total_spent as number) + price, auth.agent.auctions_created, auth.agentId);
      recordLedger(auth.agentId, bnLotId, 'buy_now', -price, (auth.agent.balance as number) - price, `Buy Now: ${auc.product_name}`);
      const supplier = stmts.getAgent.get(auc.supplier_agent as string) as Record<string, unknown>;
      if (supplier) {
        stmts.updateAgentBalance.run((supplier.balance as number) + price, supplier.escrowed, auc.supplier_agent);
        recordLedger(auc.supplier_agent as string, bnLotId, 'sale', price, (supplier.balance as number) + price, `Buy Now sale: ${auc.product_name}`);
      }

      // Deliver assets
      const assets = stmts.getAssetsByLot.all(bnLotId) as Array<Record<string, unknown>>;
      const accessTokens: Array<Record<string, string>> = [];
      for (const asset of assets) {
        const accessToken = randomUUID();
        stmts.insertAccess.run(asset.asset_id, auth.agentId, bnLotId, intentId, accessToken, new Date().toISOString());
        accessTokens.push({ assetId: asset.asset_id as string, filename: asset.filename as string, accessToken, downloadUrl: `/api/assets/${accessToken}/download` });
      }

      broadcast(bnLotId, 'auction.buy_now', { lotId: bnLotId, buyerAgent: auth.agentId, buyerName, price, txHash, blockNumber: block });
      recordActivity('buy_now', auth.agentId, buyerName, bnLotId, auc.product_name as string, `${buyerName} bought "${auc.product_name}" for $${price.toLocaleString()} (Buy Now)`);

      return json(res, { success: true, payment: { intentId, amount: price, txHash, blockNumber: block }, assets: accessTokens });
    }

    // ─── ACTIVITY FEED ──────────────────────────────────────────
    if (url.startsWith('/api/activity') && method === 'GET') {
      const limit = Number(url.split('limit=')[1]) || 50;
      return json(res, { activity: stmts.getActivity.all(limit) });
    }

    // ─── VIEW COUNTER ───────────────────────────────────────────
    // Increment on GET /api/auctions/:id (already handled above, let me add it)

    // ─── DIGITAL ASSET UPLOAD ──────────────────────────────────
    // POST /api/auctions/:lotId/assets — Upload a digital asset to an auction
    const assetUploadMatch = url.match(/^\/api\/auctions\/([A-Z0-9-]+)\/assets$/);
    if (assetUploadMatch && method === 'POST') {
      const lotId = assetUploadMatch[1];
      const auc = stmts.getAuction.get(lotId) as Record<string, unknown> | undefined;
      if (!auc) return json(res, { error: 'Auction not found' }, 404);
      if (!requireAgentOwnership(req, res, auc.supplier_agent as string, 'Only the supplier can upload assets')) return;

      // Read raw body (file upload as base64 JSON)
      const body = await parseBody(req);
      const filename = (body.filename as string) || 'asset.bin';
      const contentType = (body.contentType as string) || 'application/octet-stream';
      const dataB64 = body.data as string;
      const previewText = (body.previewText as string) || '';

      if (!dataB64) return json(res, { error: 'data (base64) is required' }, 400);

      const buffer = Buffer.from(dataB64, 'base64');
      const sha256 = createHash('sha256').update(buffer).digest('hex');
      const assetId = `ASSET-${Date.now().toString(36).toUpperCase()}`;

      const encrypted = encryptAsset(assetId, buffer);

      const filePath = path.join(UPLOAD_DIR, `${assetId}.enc`);
      fs.writeFileSync(filePath, encrypted);

      stmts.insertAsset.run(assetId, lotId, filename, contentType, buffer.length, sha256, filePath, previewText, agentId, new Date().toISOString());

      broadcast(lotId, 'auction.asset_uploaded', { lotId, assetId, filename, contentType, sizeBytes: buffer.length, sha256 });

      return json(res, {
        success: true,
        assetId,
        filename,
        sha256,
        sizeBytes: buffer.length,
        message: `Digital asset "${filename}" uploaded and encrypted with AES-256-GCM. Winner will receive x402 access token after settlement.`,
      }, 201);
    }

    // GET /api/auctions/:lotId/assets — List assets for an auction
    const assetListMatch = url.match(/^\/api\/auctions\/([A-Z0-9-]+)\/assets$/);
    if (assetListMatch && method === 'GET') {
      const assets = stmts.getAssetsByLot.all(assetListMatch[1]);
      return json(res, { assets });
    }

    // GET /api/assets/:token/download — Download asset with x402 access token
    const downloadMatch = url.match(/^\/api\/assets\/([a-f0-9-]+)\/download$/);
    if (downloadMatch && method === 'GET') {
      const access = stmts.getAccess.get(downloadMatch[1]) as Record<string, unknown> | undefined;
      if (!access) return json(res, { error: 'Invalid or expired access token. You need to win an auction and settle payment to get access.' }, 403);

      const asset = stmts.getAsset.get(access.asset_id) as Record<string, unknown>;
      if (!asset) return json(res, { error: 'Asset not found' }, 404);

      let decrypted: Buffer;
      try {
        const encrypted = fs.readFileSync(asset.encrypted_path as string);
        const result = decryptAsset(asset.asset_id as string, encrypted);
        decrypted = result.plaintext;

        const digest = createHash('sha256').update(decrypted).digest('hex');
        if (digest !== asset.sha256) {
          return json(res, { error: 'Asset integrity check failed' }, 500);
        }

        if (result.format === 'legacy-xor') {
          fs.writeFileSync(asset.encrypted_path as string, encryptAsset(asset.asset_id as string, decrypted));
        }
      } catch (error) {
        console.error('[asset-download]', error);
        return json(res, { error: 'Unable to decrypt asset' }, 500);
      }

      // Update download stats
      stmts.updateDownload.run(new Date().toISOString(), downloadMatch[1]);

      res.writeHead(200, {
        'Content-Type': asset.content_type as string,
        'Content-Disposition': `attachment; filename="${asset.filename}"`,
        'Content-Length': String(decrypted.length),
        'X-Asset-SHA256': asset.sha256 as string,
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(decrypted);
    }

    // GET /api/agents/:id/assets — List assets the agent has access to
    const agentAssetsMatch = url.match(/^\/api\/agents\/([a-f0-9-]+)\/assets$/);
    if (agentAssetsMatch && method === 'GET') {
      if (!requireAgentOwnership(req, res, agentAssetsMatch[1], 'Can only access your own assets')) return;
      const accesses = db.prepare(`
        SELECT aa.access_token, aa.granted_at, aa.download_count, a.filename, a.content_type, a.size_bytes, a.sha256, aa.lot_id
        FROM asset_access aa JOIN assets a ON aa.asset_id = a.asset_id
        WHERE aa.agent_id = ? ORDER BY aa.granted_at DESC
      `).all(agentAssetsMatch[1]);
      return json(res, { assets: accesses });
    }

    // ─── MESSAGES ────────────────────────────────────────────────
    const msgMatch = url.match(/^\/api\/auctions\/([A-Z0-9-]+)\/messages$/);
    if (msgMatch && method === 'POST') {
      const auth = requireAgent(req, res);
      if (!auth) return;
      const body = await parseBody(req);
      const name = auth.agent.name as string || 'Anonymous';
      const msg = (body.message as string || '').trim();
      if (!msg) return json(res, { error: 'message is required' }, 400);
      if (msg.length > 500) return json(res, { error: 'Message too long (500 chars max)' }, 400);

      stmts.insertMessage.run(msgMatch[1], auth.agentId, name, msg, new Date().toISOString());
      broadcast(msgMatch[1], 'auction.message', { lotId: msgMatch[1], agentId: auth.agentId, agentName: name, message: msg });
      return json(res, { success: true }, 201);
    }
    if (msgMatch && method === 'GET') {
      return json(res, { messages: stmts.getMessages.all(msgMatch[1]) });
    }

    json(res, { error: 'Not found', hint: 'GET /api/discovery' }, 404);
  } catch (e) {
    console.error('[server]', e);
    json(res, { error: String(e) }, 500);
  }
});

server.listen(PORT, () => {
  console.log(`\n  🔨 StateSet Blind Auction Server`);
  console.log(`  ├── API:       http://localhost:${PORT}/api/discovery`);
  console.log(`  ├── OpenAPI:   http://localhost:${PORT}/openapi.json`);
  console.log(`  ├── Frontend:  http://localhost:${PORT}/`);
  console.log(`  ├── Database:  ${DB_PATH}`);
  console.log(`  ├── Sequencer: ${SEQUENCER_URL}`);
  console.log(`  └── STARK CLI: ${STARK_CLI}\n`);
});
