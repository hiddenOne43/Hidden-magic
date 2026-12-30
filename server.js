// Hidden Magic — marché MTG pour Rouyn-Noranda.
// Serveur Express unique : API + fichiers statiques (public/).
// Base de données : Turso (libsql) en production, fichier libsql local sinon.
// Aucun paiement en ligne : les échanges se concluent en personne.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { createClient } = require('@libsql/client');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT || 3000);
const SESSION_SECRET = process.env.SESSION_SECRET || 'dev-secret-change-me';
const IS_PROD = process.env.NODE_ENV === 'production';
const MAX_PHOTO_CHARS = 700_000; // ~500 Ko d'image encodée en base64
const SESSION_DAYS = 30;

// Valeur de marché (prix Scryfall) : taux de change approximatif USD -> CAD.
const USD_TO_CAD = 1.40; // À ajuster si le taux s'éloigne durablement de 1,40.
const PRICE_TTL_MS = 24 * 60 * 60 * 1000; // Un prix est frais pendant 24 h.
const PRICE_FETCH_DELAY_MS = 200; // ~5 appels/s, sous la limite demandée par Scryfall (~10/s).
// Base de l'API Scryfall. La variable SCRYFALL_API_BASE ne sert qu'aux tests
// locaux (pointer vers un faux serveur) ; en production, l'API réelle.
const SCRYFALL_API_BASE = (process.env.SCRYFALL_API_BASE || 'https://api.scryfall.com').replace(/\/$/, '');
const SCRYFALL_USER_AGENT = 'Hidden-Magic/1.0';
// Délai maximal de la résolution Scryfall par nom (ajout manuel) : au-delà,
// la carte est créée sans identifiant. Variable d'env pour les tests.
const SCRYFALL_RESOLVE_TIMEOUT_MS = Number(process.env.SCRYFALL_RESOLVE_TIMEOUT_MS || 4000);

const db = (() => {
  const url = (process.env.TURSO_DATABASE_URL || '').trim();
  if (url) {
    console.log('Base de données : Turso');
    return createClient({
      url,
      authToken: (process.env.TURSO_AUTH_TOKEN || '').trim() || undefined,
    });
  }
  const dataDir = path.join(__dirname, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  console.log('Base de données : fichier local ./data/hidden-magic.db');
  return createClient({ url: `file:${path.join(dataDir, 'hidden-magic.db')}` });
})();

// ---------------------------------------------------------------------------
// Schéma (créé au démarrage si absent)
// ---------------------------------------------------------------------------
async function initDb() {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0,
      is_blocked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS listings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      title TEXT NOT NULL,
      edition TEXT NOT NULL,
      condition TEXT NOT NULL,
      price_cents INTEGER NOT NULL,
      language TEXT NOT NULL DEFAULT 'FR',
      foil INTEGER NOT NULL DEFAULT 0,
      photo TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      listing_id INTEGER REFERENCES listings(id) ON DELETE CASCADE,
      trade_item_id INTEGER REFERENCES trade_items(id) ON DELETE SET NULL,
      context_label TEXT NOT NULL DEFAULT '',
      context_kind TEXT NOT NULL DEFAULT 'listing',
      buyer_id INTEGER NOT NULL REFERENCES users(id),
      seller_id INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      UNIQUE (listing_id, buyer_id)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      sender_id INTEGER NOT NULL REFERENCES users(id),
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reporter_id INTEGER NOT NULL REFERENCES users(id),
      target_type TEXT NOT NULL,
      target_id INTEGER NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      UNIQUE (reporter_id, target_type, target_id)
    );
    CREATE INDEX IF NOT EXISTS idx_listings_status ON listings(status);
    CREATE INDEX IF NOT EXISTS idx_listings_title ON listings(title);
    CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status);
    CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id);
    CREATE TABLE IF NOT EXISTS trade_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      set_code TEXT NOT NULL DEFAULT '',
      set_name TEXT NOT NULL DEFAULT '',
      collector_number TEXT NOT NULL DEFAULT '',
      foil INTEGER NOT NULL DEFAULT 0,
      condition TEXT NOT NULL DEFAULT '',
      language TEXT NOT NULL DEFAULT '',
      quantity INTEGER NOT NULL DEFAULT 1,
      scryfall_id TEXT NOT NULL DEFAULT '',
      binder_name TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'trade',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_trade_user ON trade_items(user_id);
    CREATE INDEX IF NOT EXISTS idx_trade_kind ON trade_items(kind);
    CREATE INDEX IF NOT EXISTS idx_trade_name ON trade_items(name);
    CREATE TABLE IF NOT EXISTS card_prices (
      scryfall_id TEXT PRIMARY KEY,
      usd REAL,
      usd_foil REAL,
      eur REAL,
      fetched_at INTEGER NOT NULL
    );
  `);

  // Migration : une conversation peut porter sur un article d'échange
  // (listing_id devient facultatif ; ajout de trade_item_id, context_label
  // et context_kind). Sans effet sur les conversations d'annonces et les
  // messages existants. Idempotente.
  // Attention : libsql applique les clés étrangères par défaut ; il faut
  // couper leur vérification pendant la reconstruction de la table, sinon
  // la suppression de l'ancienne table efface les messages en cascade
  // (ON DELETE CASCADE). Tout passe par un seul executeMultiple pour rester
  // sur la même connexion (PRAGMA foreign_keys est propre à la connexion).
  const convCols = await db.execute('PRAGMA table_info(conversations)');
  const convColNames = convCols.rows.map((r) => r.name);
  if (!convColNames.includes('trade_item_id')) {
    await db.executeMultiple(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE IF EXISTS conversations_new;
      CREATE TABLE conversations_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        listing_id INTEGER REFERENCES listings(id) ON DELETE CASCADE,
        trade_item_id INTEGER REFERENCES trade_items(id) ON DELETE SET NULL,
        context_label TEXT NOT NULL DEFAULT '',
        context_kind TEXT NOT NULL DEFAULT 'listing',
        buyer_id INTEGER NOT NULL REFERENCES users(id),
        seller_id INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        UNIQUE (listing_id, buyer_id)
      );
      INSERT INTO conversations_new (id, listing_id, trade_item_id, context_label, context_kind, buyer_id, seller_id, created_at)
        SELECT id, listing_id, NULL, '', 'listing', buyer_id, seller_id, created_at FROM conversations;
      DROP TABLE conversations;
      ALTER TABLE conversations_new RENAME TO conversations;
      PRAGMA foreign_keys = ON;
    `);
    const fkCheck = await db.execute('PRAGMA foreign_key_check');
    if (fkCheck.rows.length > 0) {
      console.error('Migration des conversations : violations de clés étrangères :', fkCheck.rows);
    }
  }

  // Migration : drapeau « offered » sur trade_items (carte proposée en
  // échange ou seulement dans la Collection du joueur). Additif uniquement :
  // les lignes existantes restent proposées (DEFAULT 1). Idempotente.
  const tradeCols = await db.execute('PRAGMA table_info(trade_items)');
  if (!tradeCols.rows.map((r) => r.name).includes('offered')) {
    await db.execute('ALTER TABLE trade_items ADD COLUMN offered INTEGER NOT NULL DEFAULT 1');
  }

  // Migration : région sur users, listings et trade_items. Additive
  // uniquement : les comptes, annonces et cartes existants deviennent
  // « Rouyn-Noranda » (DEFAULT). Idempotente.
  for (const table of ['users', 'listings', 'trade_items']) {
    const cols = await db.execute(`PRAGMA table_info(${table})`);
    if (!cols.rows.map((r) => r.name).includes('region')) {
      await db.execute(`ALTER TABLE ${table} ADD COLUMN region TEXT NOT NULL DEFAULT '${DEFAULT_REGION}'`);
    }
  }

  // Migration : type et rareté Scryfall dans card_prices (pour le tri et
  // les filtres de la Collection). Additif uniquement, idempotente : les
  // lignes existantes gardent leurs prix et sont enrichies au fil des
  // visites (voir enqueuePrices).
  const priceCols = await db.execute('PRAGMA table_info(card_prices)');
  const priceColNames = priceCols.rows.map((r) => r.name);
  for (const col of ['type_line', 'rarity']) {
    if (!priceColNames.includes(col)) {
      await db.execute(`ALTER TABLE card_prices ADD COLUMN ${col} TEXT`);
    }
  }
}

const nowIso = () => new Date().toISOString();
const CONDITIONS = ['Neuf', 'Comme neuf', 'Excellent', 'Bon', 'Usé'];

// Régions desservies par le site : un seul site, avec un filtre par région.
// La région est stockée sur le compte et estampillée sur les annonces et
// les cartes au moment de leur création (les éléments existants gardent
// leur région quand le joueur change de région).
const REGIONS = ['Rouyn-Noranda', "Val-d'Or"];
const DEFAULT_REGION = 'Rouyn-Noranda';
// Région valide telle quelle, sinon null (valeur invalide ou absente).
function parseRegion(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  return REGIONS.includes(s) ? s : null;
}

// ---------------------------------------------------------------------------
// Mots de passe (scrypt + sel aléatoire, sans dépendance native)
// ---------------------------------------------------------------------------
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(candidate, 'hex'));
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------
function newToken() {
  return crypto.randomBytes(32).toString('hex');
}
async function createSession(userId) {
  const token = newToken();
  const created = new Date();
  const expires = new Date(created.getTime() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  await db.execute({
    sql: 'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    args: [token, userId, created.toISOString(), expires.toISOString()],
  });
  return token;
}
function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: IS_PROD,
    path: '/',
    maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000,
  };
}

// ---------------------------------------------------------------------------
// Application Express
// ---------------------------------------------------------------------------
const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false }));

// Petit durcissement des en-têtes (sans dépendance helmet).
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// Résout l'utilisateur courant à partir du cookie de session.
async function loadUser(req) {
  const token = req.cookies?.hm_session;
  if (!token) return null;
  const row = await db.execute({
    sql: `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token = ? AND s.expires_at > ?`,
    args: [token, nowIso()],
  });
  return row.rows[0] || null;
}

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    email: u.email,
    region: u.region || DEFAULT_REGION,
    is_admin: !!u.is_admin,
    is_blocked: !!u.is_blocked,
    created_at: u.created_at,
  };
}

function parseCookies(req, res, next) {
  const header = req.headers.cookie || '';
  req.cookies = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) req.cookies[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  next();
}
app.use(parseCookies);

async function requireAuth(req, res, next) {
  try {
    const user = await loadUser(req);
    if (!user) return res.status(401).json({ error: 'Connexion requise.' });
    req.user = user;
    next();
  } catch (e) {
    next(e);
  }
}

function requireAdmin(req, res, next) {
  if (!req.user.is_admin) {
    return res.status(403).json({ error: 'Espace réservé à l’administrateur.' });
  }
  next();
}

// Garde-fou : un compte bloqué ne peut pas publier, contacter ni écrire.
function requireNotBlocked(req, res, next) {
  if (req.user.is_blocked) {
    return res.status(403).json({
      error: 'Votre compte est bloqué par l’administrateur. Vous ne pouvez plus publier d’annonces ni envoyer de messages.',
    });
  }
  next();
}

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

// Identifiant numérique d'URL valide, ou null.
function paramId(req) {
  const n = Number(req.params.id);
  return Number.isInteger(n) ? n : null;
}

// Suppression d'une annonce et de tout ce qui s'y rattache
// (conversations et messages liés — la base locale comme Turso
// n'activent pas forcément les cascades de clés étrangères).
async function deleteListingCascade(listingId) {
  const convs = await db.execute({ sql: 'SELECT id FROM conversations WHERE listing_id = ?', args: [listingId] });
  for (const c of convs.rows) {
    await db.execute({ sql: 'DELETE FROM messages WHERE conversation_id = ?', args: [c.id] });
  }
  await db.execute({ sql: 'DELETE FROM conversations WHERE listing_id = ?', args: [listingId] });
  await db.execute({ sql: 'DELETE FROM listings WHERE id = ?', args: [listingId] });
}

const api = express.Router();
app.use('/api', api);

// ---------------------------------------------------------------------------
// Authentification
// ---------------------------------------------------------------------------
api.post('/auth/register', asyncHandler(async (req, res) => {
  const username = String(req.body?.username || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (username.length < 3 || username.length > 30 || !/^[A-Za-z0-9 _\-.àâäéèêëîïôöùûüç]+$/.test(username)) {
    return res.status(400).json({ error: 'Le nom d’utilisateur doit contenir de 3 à 30 caractères (lettres, chiffres, espaces, tirets).' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Adresse courriel invalide.' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'Le mot de passe doit contenir au moins 8 caractères.' });
  }
  const region = parseRegion(req.body?.region) || DEFAULT_REGION;
  const count = await db.execute('SELECT COUNT(*) AS n FROM users');
  const isFirst = Number(count.rows[0].n) === 0;
  try {
    const r = await db.execute({
      sql: 'INSERT INTO users (username, email, password_hash, is_admin, region, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      args: [username, email, hashPassword(password), isFirst ? 1 : 0, region, nowIso()],
    });
    const token = await createSession(Number(r.lastInsertRowid));
    res.cookie('hm_session', token, sessionCookieOptions());
    const user = await db.execute({ sql: 'SELECT * FROM users WHERE id = ?', args: [Number(r.lastInsertRowid)] });
    res.status(201).json({ user: publicUser(user.rows[0]), is_admin: isFirst });
  } catch (e) {
    if (String(e.message || '').includes('UNIQUE')) {
      return res.status(409).json({ error: 'Ce nom d’utilisateur ou ce courriel est déjà utilisé.' });
    }
    throw e;
  }
}));

api.post('/auth/login', asyncHandler(async (req, res) => {
  const login = String(req.body?.login || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!login || !password) return res.status(400).json({ error: 'Identifiant et mot de passe requis.' });
  const row = await db.execute({
    sql: 'SELECT * FROM users WHERE lower(username) = ? OR lower(email) = ?',
    args: [login, login],
  });
  const user = row.rows[0];
  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: 'Identifiant ou mot de passe incorrect.' });
  }
  const token = await createSession(user.id);
  res.cookie('hm_session', token, sessionCookieOptions());
  res.json({ user: publicUser(user) });
}));

api.post('/auth/logout', asyncHandler(async (req, res) => {
  const token = req.cookies?.hm_session;
  if (token) await db.execute({ sql: 'DELETE FROM sessions WHERE token = ?', args: [token] });
  res.clearCookie('hm_session', { path: '/' });
  res.json({ ok: true });
}));

api.get('/auth/me', asyncHandler(async (req, res) => {
  const user = await loadUser(req);
  res.json({ user: publicUser(user) });
}));

// Changer sa région. Elle s'applique aux futures publications et imports ;
// les annonces et les cartes déjà publiées gardent leur région.
api.post('/account/region', requireAuth, asyncHandler(async (req, res) => {
  const region = parseRegion(req.body?.region);
  if (!region) {
    return res.status(400).json({ error: 'Région invalide. Choisissez Rouyn-Noranda ou Val-d’Or.' });
  }
  await db.execute({ sql: 'UPDATE users SET region = ? WHERE id = ?', args: [region, req.user.id] });
  const rows = await db.execute({ sql: 'SELECT * FROM users WHERE id = ?', args: [req.user.id] });
  res.json({ user: publicUser(rows.rows[0]) });
}));

// ---------------------------------------------------------------------------
// Annonces
// ---------------------------------------------------------------------------
function listingView(r) {
  return {
    id: r.id,
    user_id: r.user_id,
    seller: r.seller,
    title: r.title,
    edition: r.edition,
    condition: r.condition,
    price_cents: r.price_cents,
    price: (r.price_cents / 100).toFixed(2),
    language: r.language,
    foil: !!r.foil,
    photo: r.photo || null,
    region: r.region || DEFAULT_REGION,
    status: r.status,
    created_at: r.created_at,
    report_count: r.report_count != null ? Number(r.report_count) : undefined,
  };
}

const LISTING_SELECT = `
  SELECT l.*, u.username AS seller
  FROM listings l JOIN users u ON u.id = l.user_id`;

api.get('/listings', asyncHandler(async (req, res) => {
  const q = String(req.query.q || '').trim();
  const condition = String(req.query.condition || '').trim();
  const mine = req.query.mine === '1';
  const regionParam = String(req.query.region || 'all').trim();
  const region = regionParam === 'all' ? null : parseRegion(regionParam);
  const where = ["l.status = 'active'"];
  const args = [];
  if (q) {
    where.push('(l.title LIKE ? OR l.edition LIKE ? OR u.username LIKE ?)');
    const like = `%${q}%`;
    args.push(like, like, like);
  }
  if (condition && CONDITIONS.includes(condition)) {
    where.push('l.condition = ?');
    args.push(condition);
  }
  // Filtre par région du marché public. « Mes annonces » (mine=1) n'est pas
  // filtré : c'est la vue de gestion de ses propres annonces. Une région
  // invalide vaut « all » (comme un état invalide est ignoré).
  if (region && !mine) {
    where.push('l.region = ?');
    args.push(region);
  }
  if (mine) {
    const user = await loadUser(req);
    if (!user) return res.status(401).json({ error: 'Connexion requise.' });
    where.push('l.user_id = ?');
    args.push(user.id);
  }
  const rows = await db.execute({
    sql: `${LISTING_SELECT} WHERE ${where.join(' AND ')} ORDER BY l.created_at DESC LIMIT 200`,
    args,
  });
  res.json({ listings: rows.rows.map(listingView) });
}));

api.get('/listings/:id', asyncHandler(async (req, res) => {
  const id = paramId(req);
  if (id === null) return res.status(400).json({ error: 'Annonce invalide.' });
  const rows = await db.execute({ sql: `${LISTING_SELECT} WHERE l.id = ?`, args: [id] });
  if (!rows.rows[0]) return res.status(404).json({ error: 'Annonce introuvable.' });
  res.json({ listing: listingView(rows.rows[0]) });
}));

// URL d'image Scryfall acceptée comme photo d'annonce : l'image officielle
// de la carte, mise automatiquement quand on publie depuis la Collection.
// Seules les URL Scryfall sont acceptées (jamais une URL quelconque).
function isScryfallImageUrl(u) {
  return /^https:\/\/api\.scryfall\.com\/cards\/[0-9a-f-]+\?format=image&version=(small|normal|large|png|art_crop|border_crop)$/.test(u)
    || /^https:\/\/cards\.scryfall\.io\/(small|normal|large|png|art_crop|border_crop)\/front\/[0-9a-f]\/[0-9a-f]\/[0-9a-f-]+\.(jpg|jpeg|png)$/.test(u);
}

api.post('/listings', requireAuth, requireNotBlocked, asyncHandler(async (req, res) => {
  const title = String(req.body?.title || '').trim();
  const edition = String(req.body?.edition || '').trim();
  const condition = String(req.body?.condition || '').trim();
  const language = String(req.body?.language || 'FR').toUpperCase() === 'EN' ? 'EN' : 'FR';
  const foil = req.body?.foil ? 1 : 0;
  const photo = typeof req.body?.photo === 'string' ? req.body.photo : null;
  const priceRaw = String(req.body?.price || '').trim().replace(',', '.');
  const price = Number(priceRaw);
  if (title.length < 2 || title.length > 120) return res.status(400).json({ error: 'Le nom de la carte est requis (2 à 120 caractères).' });
  if (edition.length < 1 || edition.length > 120) return res.status(400).json({ error: 'L’édition est requise.' });
  if (!CONDITIONS.includes(condition)) return res.status(400).json({ error: 'État invalide.' });
  if (!Number.isFinite(price) || price < 0 || price > 100000) return res.status(400).json({ error: 'Prix invalide (en dollars canadiens).' });
  if (photo) {
    const isData = /^data:image\/(jpeg|png|webp);base64,/.test(photo);
    const isScryfall = isScryfallImageUrl(photo);
    if (!isData && !isScryfall) {
      return res.status(400).json({ error: 'La photo doit être une image JPEG, PNG ou WebP, ou une image officielle Scryfall.' });
    }
    if (isData && photo.length > MAX_PHOTO_CHARS) {
      return res.status(400).json({ error: 'La photo est trop lourde. Choisissez une image plus petite.' });
    }
  }
  const r = await db.execute({
    sql: `INSERT INTO listings (user_id, title, edition, condition, price_cents, language, foil, photo, region, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [req.user.id, title, edition, condition, Math.round(price * 100), language, foil, photo, req.user.region || DEFAULT_REGION, nowIso()],
  });
  const rows = await db.execute({ sql: `${LISTING_SELECT} WHERE l.id = ?`, args: [Number(r.lastInsertRowid)] });
  res.status(201).json({ listing: listingView(rows.rows[0]) });
}));

api.patch('/listings/:id/sold', requireAuth, asyncHandler(async (req, res) => {
  const id = paramId(req);
  if (id === null) return res.status(400).json({ error: 'Annonce invalide.' });
  const rows = await db.execute({ sql: 'SELECT * FROM listings WHERE id = ?', args: [id] });
  const listing = rows.rows[0];
  if (!listing) return res.status(404).json({ error: 'Annonce introuvable.' });
  if (listing.user_id !== req.user.id && !req.user.is_admin) {
    return res.status(403).json({ error: 'Vous ne pouvez modifier que vos propres annonces.' });
  }
  const status = req.body?.status === 'active' ? 'active' : 'sold';
  await db.execute({ sql: 'UPDATE listings SET status = ? WHERE id = ?', args: [status, listing.id] });
  const updated = await db.execute({ sql: `${LISTING_SELECT} WHERE l.id = ?`, args: [listing.id] });
  res.json({ listing: listingView(updated.rows[0]) });
}));

api.delete('/listings/:id', requireAuth, asyncHandler(async (req, res) => {
  const id = paramId(req);
  if (id === null) return res.status(400).json({ error: 'Annonce invalide.' });
  const rows = await db.execute({ sql: 'SELECT * FROM listings WHERE id = ?', args: [id] });
  const listing = rows.rows[0];
  if (!listing) return res.status(404).json({ error: 'Annonce introuvable.' });
  if (listing.user_id !== req.user.id && !req.user.is_admin) {
    return res.status(403).json({ error: 'Vous ne pouvez supprimer que vos propres annonces.' });
  }
  await deleteListingCascade(listing.id);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Messagerie privée
// ---------------------------------------------------------------------------
async function getConversationForUser(convId, userId) {
  const rows = await db.execute({
    sql: `SELECT c.*, l.title AS listing_title, l.price_cents, l.status AS listing_status,
                 COALESCE(t.name, c.context_label) AS trade_name,
                 t.kind AS trade_kind,
                 b.username AS buyer_name, s.username AS seller_name
          FROM conversations c
          LEFT JOIN listings l ON l.id = c.listing_id
          LEFT JOIN trade_items t ON t.id = c.trade_item_id
          JOIN users b ON b.id = c.buyer_id
          JOIN users s ON s.id = c.seller_id
          WHERE c.id = ? AND (c.buyer_id = ? OR c.seller_id = ?)`,
    args: [convId, userId, userId],
  });
  return rows.rows[0] || null;
}

// Forme d'une conversation pour le client : annonce OU échange.
// Le type est figé à la création (context_kind) : il survit à la
// suppression de l'article d'échange (trade_item_id mis à NULL).
function conversationView(c, meId) {
  const isTrade = c.context_kind === 'trade';
  return {
    id: c.id,
    kind: isTrade ? 'trade' : 'listing',
    listing_id: c.listing_id || null,
    listing_title: c.listing_title || null,
    listing_price: c.price_cents != null ? (c.price_cents / 100).toFixed(2) : null,
    listing_status: c.listing_status || null,
    listing_photo: c.listing_photo || null,
    trade_item_id: c.trade_item_id || null,
    trade_name: c.trade_name || null,
    trade_kind: c.trade_kind || null,
    buyer_id: c.buyer_id,
    buyer_name: c.buyer_name,
    seller_id: c.seller_id,
    seller_name: c.seller_name,
    other_name: c.buyer_id === meId ? c.seller_name : c.buyer_name,
    other_id: c.buyer_id === meId ? c.seller_id : c.buyer_id,
    last_body: c.last_body || null,
    last_at: c.last_at || c.created_at,
    created_at: c.created_at,
  };
}

api.get('/conversations', requireAuth, asyncHandler(async (req, res) => {
  const rows = await db.execute({
    sql: `SELECT c.*, l.title AS listing_title, l.price_cents, l.status AS listing_status,
                 l.photo AS listing_photo,
                 COALESCE(t.name, c.context_label) AS trade_name,
                 t.kind AS trade_kind,
                 b.username AS buyer_name, s.username AS seller_name,
                 (SELECT body FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_body,
                 (SELECT created_at FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_at
          FROM conversations c
          LEFT JOIN listings l ON l.id = c.listing_id
          LEFT JOIN trade_items t ON t.id = c.trade_item_id
          JOIN users b ON b.id = c.buyer_id
          JOIN users s ON s.id = c.seller_id
          WHERE c.buyer_id = ? OR c.seller_id = ?
          ORDER BY COALESCE(last_at, c.created_at) DESC`,
    args: [req.user.id, req.user.id],
  });
  res.json({ conversations: rows.rows.map((c) => conversationView(c, req.user.id)) });
}));

api.post('/conversations', requireAuth, requireNotBlocked, asyncHandler(async (req, res) => {
  const listingId = Number(req.body?.listing_id);
  if (!Number.isInteger(listingId)) return res.status(400).json({ error: 'Annonce invalide.' });
  const rows = await db.execute({ sql: 'SELECT * FROM listings WHERE id = ?', args: [listingId] });
  const listing = rows.rows[0];
  if (!listing || listing.status !== 'active') {
    return res.status(404).json({ error: 'Annonce introuvable ou vendue.' });
  }
  if (listing.user_id === req.user.id) {
    return res.status(400).json({ error: 'Vous ne pouvez pas vous écrire à vous-même.' });
  }
  const existing = await db.execute({
    sql: 'SELECT id FROM conversations WHERE listing_id = ? AND buyer_id = ?',
    args: [listingId, req.user.id],
  });
  if (existing.rows[0]) return res.json({ conversation_id: existing.rows[0].id, existing: true });
  const r = await db.execute({
    sql: 'INSERT INTO conversations (listing_id, trade_item_id, context_label, context_kind, buyer_id, seller_id, created_at) VALUES (?, NULL, \'\', \'listing\', ?, ?, ?)',
    args: [listingId, req.user.id, listing.user_id, nowIso()],
  });
  res.status(201).json({ conversation_id: Number(r.lastInsertRowid), existing: false });
}));

api.get('/conversations/:id/messages', requireAuth, asyncHandler(async (req, res) => {
  const id = paramId(req);
  if (id === null) return res.status(400).json({ error: 'Conversation invalide.' });
  const conv = await getConversationForUser(id, req.user.id);
  if (!conv) return res.status(404).json({ error: 'Conversation introuvable.' });
  const rows = await db.execute({
    sql: `SELECT m.*, u.username AS sender_name FROM messages m
          JOIN users u ON u.id = m.sender_id
          WHERE m.conversation_id = ? ORDER BY m.created_at ASC, m.id ASC`,
    args: [conv.id],
  });
  const otherId = conv.buyer_id === req.user.id ? conv.seller_id : conv.buyer_id;
  res.json({
    conversation: {
      id: conv.id,
      kind: conv.context_kind === 'trade' ? 'trade' : 'listing',
      listing_id: conv.listing_id || null,
      listing_title: conv.listing_title || null,
      listing_price: conv.price_cents != null ? (conv.price_cents / 100).toFixed(2) : null,
      listing_status: conv.listing_status || null,
      trade_item_id: conv.trade_item_id || null,
      trade_name: conv.trade_name || null,
      trade_kind: conv.trade_kind || null,
      buyer_name: conv.buyer_name,
      seller_name: conv.seller_name,
      other_id: otherId,
      other_name: conv.buyer_id === req.user.id ? conv.seller_name : conv.buyer_name,
    },
    messages: rows.rows.map((m) => ({
      id: m.id,
      sender_id: m.sender_id,
      sender_name: m.sender_name,
      body: m.body,
      created_at: m.created_at,
    })),
  });
}));

api.post('/conversations/:id/messages', requireAuth, requireNotBlocked, asyncHandler(async (req, res) => {
  const id = paramId(req);
  if (id === null) return res.status(400).json({ error: 'Conversation invalide.' });
  const conv = await getConversationForUser(id, req.user.id);
  if (!conv) return res.status(404).json({ error: 'Conversation introuvable.' });
  const body = String(req.body?.body || '').trim();
  if (!body || body.length > 2000) {
    return res.status(400).json({ error: 'Le message doit contenir de 1 à 2000 caractères.' });
  }
  const r = await db.execute({
    sql: 'INSERT INTO messages (conversation_id, sender_id, body, created_at) VALUES (?, ?, ?, ?)',
    args: [conv.id, req.user.id, body, nowIso()],
  });
  res.status(201).json({ id: Number(r.lastInsertRowid), sender_id: req.user.id, sender_name: req.user.username, body, created_at: nowIso() });
}));

// ---------------------------------------------------------------------------
// Échange (collection à échanger + cartes recherchées, import ManaBox)
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Valeurs de marché (prix Scryfall, cache local de 24 h)
// ---------------------------------------------------------------------------
// Les prix viennent de l'API Scryfall (gratuite, sans clé ; prix TCGplayer /
// Cardmarket). Pour respecter ses limites (~10 appels/s, 50-100 ms entre
// requêtes), les prix sont récupérés en arrière-plan, une carte à la fois
// (~200 ms entre appels), et mis en cache 24 h dans card_prices.
// Les réponses API ne sont jamais bloquées sur Scryfall : elles renvoient
// les prix déjà en cache (null sinon). La file est dérivée des données :
// chaque lecture de la liste d'échange ré-enfile les cartes sans prix frais,
// donc le système se répare seul après un redémarrage (le service gratuit
// Render s'endort après 15 min d'inactivité). Les minuteurs sont en unref()
// pour ne pas retenir le processus (tests).
async function fetchJson(url, timeoutMs = 0) {
  if (typeof globalThis.fetch === 'function') {
    const ctrl = timeoutMs > 0 ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await globalThis.fetch(url, {
        headers: { 'User-Agent': SCRYFALL_USER_AGENT, Accept: 'application/json' },
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
      if (!res.ok) throw new Error(`Scryfall ${res.status}`);
      return res.json();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  // Repli Node < 18 (sans fetch global) : module https.
  const https = require('node:https');
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': SCRYFALL_USER_AGENT, Accept: 'application/json' } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`Scryfall ${res.statusCode}`));
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    if (timeoutMs > 0) req.setTimeout(timeoutMs, () => req.destroy(new Error('Scryfall timeout')));
  });
}

// Résout l'identifiant Scryfall d'une carte d'après son nom et son édition
// (ajout manuel). Le paramètre `set` de /cards/named accepte un code
// d'édition (ex. CMM) ou un nom d'édition (ex. « Commander Masters ») ;
// sans édition, Scryfall renvoie une impression de la carte (la plus
// récente en général). Si plusieurs impressions correspondent dans la même
// édition (ex. art alternatif), Scryfall en renvoie une seule — la carte
// reste la bonne, seule l'image peut différer légèrement. Ne lève jamais
// d'exception : échec, absence de résultat ou dépassement du délai → null.
async function resolveScryfallId(name, setCode, setName) {
  try {
    const params = new URLSearchParams({ exact: name });
    const set = (setCode || setName || '').trim();
    if (set) params.set('set', set);
    const card = await fetchJson(`${SCRYFALL_API_BASE}/cards/named?${params.toString()}`, SCRYFALL_RESOLVE_TIMEOUT_MS);
    const id = typeof card?.id === 'string' ? card.id.trim() : '';
    return /^[0-9a-f-]{36}$/i.test(id) ? id : null;
  } catch (_) {
    return null;
  }
}

// Données d'une carte Scryfall (les prix sont des chaînes ou null côté
// Scryfall ; type_line et rarity servent au tri et aux filtres).
async function fetchCardPrice(scryfallId) {
  const card = await fetchJson(`${SCRYFALL_API_BASE}/cards/${encodeURIComponent(scryfallId)}`);
  const p = card?.prices || {};
  const num = (v) => {
    const n = typeof v === 'string' ? parseFloat(v) : v;
    return typeof n === 'number' && Number.isFinite(n) ? n : null;
  };
  return {
    usd: num(p.usd),
    usd_foil: num(p.usd_foil),
    eur: num(p.eur),
    type_line: typeof card?.type_line === 'string' ? card.type_line.slice(0, 120) : null,
    rarity: typeof card?.rarity === 'string' ? card.rarity.slice(0, 20) : null,
  };
}

async function loadCachedPrices(ids) {
  const map = new Map();
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return map;
  const placeholders = list.map(() => '?').join(',');
  const rows = await db.execute({
    sql: `SELECT * FROM card_prices WHERE scryfall_id IN (${placeholders})`,
    args: list,
  });
  for (const r of rows.rows) map.set(r.scryfall_id, r);
  return map;
}

function isPriceFresh(row) {
  return !!row && typeof row.fetched_at === 'number' && (Date.now() - row.fetched_at) < PRICE_TTL_MS;
}

const priceQueue = new Set();
const priceInFlight = new Set(); // récupérations en cours (évite les doublons)
let priceWorkerActive = false;

function enqueuePrices(ids, cache) {
  let added = false;
  for (const id of new Set(ids.filter(Boolean))) {
    const row = cache.get(id);
    // Une ligne au prix frais mais sans type n'a jamais été enrichie
    // (elle date d'avant les colonnes type_line/rarity) : on la
    // ré-enfile une fois pour récupérer type et rareté. Pour une carte
    // dont le fetch échoue toujours (identifiant inconnu), cela coûte
    // au plus un appel par visite, sans jamais bloquer.
    const needsType = !!row && row.type_line == null;
    if ((!isPriceFresh(row) || needsType) && !priceQueue.has(id) && !priceInFlight.has(id)) {
      priceQueue.add(id);
      added = true;
    }
  }
  if (added) kickPriceWorker();
}

// Récupère les données d'une carte et les enregistre. En cas d'échec, on
// enregistre quand même fetched_at = maintenant avec des valeurs nulles :
// la carte ne sera pas réessayée à chaque chargement, seulement après 24 h
// (sauf pour le type, voir enqueuePrices).
async function processPrice(id) {
  let prices = { usd: null, usd_foil: null, eur: null, type_line: null, rarity: null };
  try {
    prices = await fetchCardPrice(id);
  } catch (e) {
    console.error(`Prix Scryfall introuvable pour ${id} :`, e.message);
  }
  try {
    await db.execute({
      sql: `INSERT OR REPLACE INTO card_prices (scryfall_id, usd, usd_foil, eur, type_line, rarity, fetched_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [id, prices.usd, prices.usd_foil, prices.eur, prices.type_line, prices.rarity, Date.now()],
    });
  } catch (e) {
    console.error(`Impossible d'enregistrer le prix de ${id} :`, e.message);
  }
}

function kickPriceWorker() {
  if (priceWorkerActive) return;
  priceWorkerActive = true;
  const step = () => {
    const next = priceQueue.values().next();
    if (next.done) { priceWorkerActive = false; return; }
    const id = next.value;
    priceQueue.delete(id);
    priceInFlight.add(id);
    processPrice(id).finally(() => {
      priceInFlight.delete(id);
      const t = setTimeout(step, PRICE_FETCH_DELAY_MS);
      if (typeof t.unref === 'function') t.unref();
    });
  };
  const t = setTimeout(step, 0);
  if (typeof t.unref === 'function') t.unref();
}

// Enfile les prix manquants ou périmés (sans bloquer l'appelant).
function ensurePrices(ids) {
  loadCachedPrices(ids)
    .then((cache) => enqueuePrices(ids, cache))
    .catch((e) => console.error('ensurePrices :', e.message));
}

// Valeur de marché d'une carte : prix foil si foil (repli sur le prix
// normal), sinon prix normal. Conversion CAD approximative.
function marketValue(foil, priceRow) {
  if (!priceRow) return { market_usd: null, market_cad_approx: null };
  const usd = foil ? (priceRow.usd_foil ?? priceRow.usd) : priceRow.usd;
  if (typeof usd !== 'number' || !Number.isFinite(usd)) return { market_usd: null, market_cad_approx: null };
  return { market_usd: usd, market_cad_approx: Math.round(usd * USD_TO_CAD * 100) / 100 };
}

// Type principal d'une carte, en français, à partir de son type_line
// Scryfall (« Legendary Creature — Human » → Créature,
// « Artifact Creature — Golem » → Créature, « Basic Land — Forest » →
// Terrain). On prend le dernier mot de type avant le tiret « — », en
// ignorant les super-types ; tout autre mot → « Autre ». null si inconnu.
const CARD_TYPE_LABELS = {
  Creature: 'Créature',
  Instant: 'Éphémère',
  Sorcery: 'Rituel',
  Artifact: 'Artefact',
  Enchantment: 'Enchantement',
  Land: 'Terrain',
  Planeswalker: 'Planeswalker',
  Battle: 'Bataille',
  Kindred: 'Parenté',
};
const SUPER_TYPES = new Set(['Legendary', 'Basic', 'Snow', 'World']);
function mainCardType(typeLine) {
  if (typeof typeLine !== 'string' || !typeLine.trim()) return null;
  const words = typeLine.split('—')[0].trim().split(/\s+/).filter((w) => !SUPER_TYPES.has(w));
  const last = words[words.length - 1];
  if (!last) return null;
  return CARD_TYPE_LABELS[last] || 'Autre';
}

// Rareté en français, à partir de la rareté Scryfall. null si inconnue.
const RARITY_LABELS = {
  common: 'Commune',
  uncommon: 'Peu commune',
  rare: 'Rare',
  mythic: 'Mythique',
  special: 'Spéciale',
  bonus: 'Spéciale',
};
function rarityLabel(r) {
  if (typeof r !== 'string') return null;
  return RARITY_LABELS[r.trim().toLowerCase()] || null;
}

function tradeItemView(r, priceRow) {
  return {
    id: r.id,
    user_id: r.user_id,
    seller: r.seller,
    name: r.name,
    set_code: r.set_code,
    set_name: r.set_name,
    collector_number: r.collector_number,
    foil: !!r.foil,
    condition: r.condition,
    language: r.language,
    quantity: Number(r.quantity),
    scryfall_id: r.scryfall_id,
    binder_name: r.binder_name,
    kind: r.kind,
    offered: !!r.offered,
    region: r.region || DEFAULT_REGION,
    created_at: r.created_at,
    card_type: mainCardType(priceRow?.type_line),
    rarity: rarityLabel(priceRow?.rarity),
    ...marketValue(!!r.foil, priceRow),
  };
}

// Vues d'articles d'échange avec leurs valeurs de marché (cache uniquement).
// Ré-enfile les cartes sans prix frais pour que la file se répare seule.
async function tradeViews(rows) {
  const ids = rows.map((r) => r.scryfall_id);
  const cache = await loadCachedPrices(ids);
  enqueuePrices(ids, cache);
  return rows.map((r) => tradeItemView(r, cache.get(r.scryfall_id)));
}

const TRADE_SELECT = `
  SELECT t.*, u.username AS seller
  FROM trade_items t JOIN users u ON u.id = t.user_id`;

// Une carte n'est visible publiquement que si elle est recherchée ou
// explicitement proposée en échange ; les cartes de Collection non
// proposées restent privées.
const PUBLIC_TRADE_WHERE = `(t.kind = 'want' OR (t.kind = 'trade' AND t.offered = 1))`;

// Analyseur CSV écrit à la main (champs entre guillemets, virgules et
// guillemets doublés "" gérés ; fins de ligne LF, CRLF ou CR).
function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // BOM éventuel
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

const MAX_IMPORT_ROWS = 5000;

// Clé d'identité d'une carte proposée en échange (pour retrouver les
// choix au réimport) : l'édition + le numéro distinguent les impressions,
// le foil distingue les versions.
const offerKey = (scryfallId, setCode, collectorNumber, foil) =>
  `${scryfallId || ''}|${setCode || ''}|${collectorNumber || ''}|${foil ? 1 : 0}`;

api.get('/trade', asyncHandler(async (req, res) => {
  const q = String(req.query.q || '').trim();
  const kind = String(req.query.kind || '').trim();
  const regionParam = String(req.query.region || 'all').trim();
  const region = regionParam === 'all' ? null : parseRegion(regionParam);
  const where = [PUBLIC_TRADE_WHERE];
  const args = [];
  if (q) {
    where.push('(t.name LIKE ? OR t.set_name LIKE ? OR u.username LIKE ?)');
    const like = `%${q}%`;
    args.push(like, like, like);
  }
  if (kind === 'trade' || kind === 'want') {
    where.push('t.kind = ?');
    args.push(kind);
  }
  if (region) {
    where.push('t.region = ?');
    args.push(region);
  }
  // Limite 5000 comme la Collection privée : le client affiche toute la
  // liste d'un coup (sans pagination), donc une limite basse tronquait
  // l'Échange public (100 cartes max, alors que le site en compte 1300+).
  const rows = await db.execute({
    sql: `${TRADE_SELECT}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY t.created_at DESC LIMIT 5000`,
    args,
  });
  res.json({ items: await tradeViews(rows.rows) });
}));

api.get('/trade/binders', asyncHandler(async (req, res) => {
  const regionParam = String(req.query.region || 'all').trim();
  const region = regionParam === 'all' ? null : parseRegion(regionParam);
  const where = [PUBLIC_TRADE_WHERE];
  const args = [];
  if (region) {
    where.push('t.region = ?');
    args.push(region);
  }
  const rows = await db.execute({
    sql: `SELECT u.id AS user_id, u.username, u.region AS region,
                 SUM(CASE WHEN t.kind = 'trade' THEN 1 ELSE 0 END) AS trade_count,
                 SUM(CASE WHEN t.kind = 'want' THEN 1 ELSE 0 END) AS want_count,
                 COUNT(*) AS total
          FROM trade_items t JOIN users u ON u.id = t.user_id
          WHERE ${where.join(' AND ')}
          GROUP BY u.id, u.username ORDER BY total DESC`,
    args,
  });
  res.json({
    binders: rows.rows.map((b) => ({
      user_id: b.user_id,
      username: b.username,
      region: b.region || DEFAULT_REGION,
      trade_count: Number(b.trade_count),
      want_count: Number(b.want_count),
      total: Number(b.total),
    })),
  });
}));

api.get('/trade/user/:userId', asyncHandler(async (req, res) => {
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId)) return res.status(400).json({ error: 'Utilisateur invalide.' });
  const user = await db.execute({ sql: 'SELECT id, username, region FROM users WHERE id = ?', args: [userId] });
  if (!user.rows[0]) return res.status(404).json({ error: 'Utilisateur introuvable.' });
  // Limite 5000 comme la Collection privée : le client affiche tout le
  // classeur d'un coup (sans pagination), donc une limite de 500 cartes
  // cachait le reste du classeur aux visiteurs.
  const rows = await db.execute({
    sql: `${TRADE_SELECT} WHERE t.user_id = ? AND ${PUBLIC_TRADE_WHERE} ORDER BY t.kind ASC, t.created_at DESC LIMIT 5000`,
    args: [userId],
  });
  // Non filtré par région (contrairement à /api/trade) : le client applique
  // le filtre choisi à l'affichage du classeur.
  res.json({ user: { id: user.rows[0].id, username: user.rows[0].username, region: user.rows[0].region || DEFAULT_REGION }, items: await tradeViews(rows.rows) });
}));

// Collection privée du joueur connecté : toutes ses cartes « À échanger »
// (proposées ou non), avec leur drapeau offered, leurs images et leurs
// valeurs de marché. Jamais les articles d'un autre joueur.
api.get('/collection', requireAuth, asyncHandler(async (req, res) => {
  const q = String(req.query.q || '').trim();
  const where = ['t.user_id = ?', "t.kind = 'trade'"];
  const args = [req.user.id];
  if (q) {
    where.push('(t.name LIKE ? OR t.set_name LIKE ?)');
    const like = `%${q}%`;
    args.push(like, like);
  }
  const rows = await db.execute({
    sql: `${TRADE_SELECT} WHERE ${where.join(' AND ')} ORDER BY t.created_at DESC LIMIT 5000`,
    args,
  });
  // Compteurs exacts de toute la collection (échange + recherchées),
  // indépendants du filtre de recherche éventuel : ils servent au panneau
  // de confirmation de la suppression totale.
  const countRows = await db.execute({
    sql: `SELECT kind, COUNT(*) AS n FROM trade_items WHERE user_id = ? GROUP BY kind`,
    args: [req.user.id],
  });
  const counts = { trade: 0, want: 0 };
  for (const r of countRows.rows) {
    if (r.kind === 'trade') counts.trade = Number(r.n);
    else if (r.kind === 'want') counts.want = Number(r.n);
  }
  res.json({ items: await tradeViews(rows.rows), counts });
}));

// Supprimer toute la collection (cartes à échanger + cartes recherchées).
// Irréversible : les choix d'échange sont perdus (au réimport, tout
// arrive non proposé). Les annonces, conversations et messages ne sont
// pas touchés ; les conversations liées gardent leur contexte, l'article
// référencé devient NULL (comme pour la suppression d'une seule carte).
api.delete('/collection', requireAuth, requireNotBlocked, asyncHandler(async (req, res) => {
  const countRows = await db.execute({
    sql: `SELECT kind, COUNT(*) AS n FROM trade_items WHERE user_id = ? GROUP BY kind`,
    args: [req.user.id],
  });
  const counts = { trade: 0, want: 0 };
  for (const r of countRows.rows) {
    if (r.kind === 'trade') counts.trade = Number(r.n);
    else if (r.kind === 'want') counts.want = Number(r.n);
  }
  await db.execute({
    sql: 'UPDATE conversations SET trade_item_id = NULL WHERE trade_item_id IN (SELECT id FROM trade_items WHERE user_id = ?)',
    args: [req.user.id],
  });
  await db.execute({ sql: 'DELETE FROM trade_items WHERE user_id = ?', args: [req.user.id] });
  res.json({ deleted: counts.trade + counts.want, trade: counts.trade, want: counts.want });
}));

api.post('/trade/import', requireAuth, requireNotBlocked, asyncHandler(async (req, res) => {
  const csv = typeof req.body?.csv === 'string' ? req.body.csv : '';
  if (!csv.trim()) return res.status(400).json({ error: 'Fichier CSV vide.' });
  if (csv.length > 2_000_000) return res.status(400).json({ error: 'Fichier CSV trop volumineux.' });
  const rows = parseCsv(csv);
  if (!rows.length) return res.status(400).json({ error: 'Fichier CSV vide.' });
  const headers = rows[0].map((h) => String(h || '').trim().toLowerCase());
  const col = (name) => headers.indexOf(name.toLowerCase());
  const idx = {
    binderName: col('Binder Name'),
    binderType: col('Binder Type'),
    name: col('Name'),
    setCode: col('Set code'),
    setName: col('Set name'),
    collectorNumber: col('Collector number'),
    foil: col('Foil'),
    quantity: col('Quantity'),
    scryfallId: col('Scryfall ID'),
    condition: col('Condition'),
    language: col('Language'),
  };
  if (idx.name < 0) {
    return res.status(400).json({ error: 'Colonne « Name » introuvable dans le CSV. Vérifiez qu’il s’agit bien d’un export ManaBox.' });
  }
  const cell = (r, i) => (i >= 0 && i < r.length ? String(r[i] ?? '').trim() : '');
  let imported = 0;
  let trade = 0;
  let want = 0;
  let skipped = 0;
  let offered = 0;
  const items = [];
  for (let n = 1; n < rows.length; n++) {
    const r = rows[n];
    if (n > MAX_IMPORT_ROWS) { skipped++; continue; }
    if (r.every((c) => String(c ?? '').trim() === '')) continue; // ligne vide
    const name = cell(r, idx.name);
    if (!name) { skipped++; continue; }
    const binderType = cell(r, idx.binderType).toLowerCase();
    let kind;
    if (binderType.includes('list')) kind = 'want';
    else if (binderType.includes('binder')) kind = 'trade';
    else { skipped++; continue; }
    const foilRaw = cell(r, idx.foil).toLowerCase();
    const foil = ['yes', 'true', '1', 'oui'].includes(foilRaw) ? 1 : 0;
    let quantity = parseInt(cell(r, idx.quantity) || '1', 10);
    if (!Number.isFinite(quantity) || quantity < 1) quantity = 1;
    if (quantity > 999) quantity = 999;
    items.push({
      name: name.slice(0, 120),
      set_code: cell(r, idx.setCode).slice(0, 20),
      set_name: cell(r, idx.setName).slice(0, 120),
      collector_number: cell(r, idx.collectorNumber).slice(0, 20),
      foil,
      condition: cell(r, idx.condition).slice(0, 40),
      language: cell(r, idx.language).slice(0, 30),
      quantity,
      scryfall_id: cell(r, idx.scryfallId).slice(0, 50),
      binder_name: cell(r, idx.binderName).slice(0, 80),
      kind,
    });
    if (kind === 'trade') trade++;
    else want++;
    imported++;
  }
  // Préserver les choix d'échange au réimport : les cartes déjà proposées
  // le restent (les classeurs vont dans la Collection, non proposés).
  const offeredBefore = await db.execute({
    sql: `SELECT scryfall_id, set_code, collector_number, foil FROM trade_items
          WHERE user_id = ? AND kind = 'trade' AND offered = 1`,
    args: [req.user.id],
  });
  const offeredKeys = new Set(offeredBefore.rows.map((r) =>
    offerKey(r.scryfall_id, r.set_code, r.collector_number, r.foil)));
  for (const it of items) {
    it.offered = it.kind === 'want' ? 1
      : (offeredKeys.has(offerKey(it.scryfall_id, it.set_code, it.collector_number, it.foil)) ? 1 : 0);
    if (it.kind === 'trade' && it.offered === 1) offered++;
  }
  // L'import remplace la collection actuelle (réimport = mise à jour).
  // Les lignes importées prennent la région du compte.
  const importRegion = req.user.region || DEFAULT_REGION;
  await db.execute({ sql: 'DELETE FROM trade_items WHERE user_id = ?', args: [req.user.id] });
  for (const it of items) {
    await db.execute({
      sql: `INSERT INTO trade_items (user_id, name, set_code, set_name, collector_number, foil, condition, language, quantity, scryfall_id, binder_name, kind, offered, region, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [req.user.id, it.name, it.set_code, it.set_name, it.collector_number, it.foil, it.condition, it.language, it.quantity, it.scryfall_id, it.binder_name, it.kind, it.offered, importRegion, nowIso()],
    });
  }
  // Valeurs de marché : résolution en arrière-plan, sans bloquer la réponse.
  ensurePrices(items.map((it) => it.scryfall_id));
  res.json({ imported, trade, want, skipped, offered });
}));

api.post('/trade', requireAuth, requireNotBlocked, asyncHandler(async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const kind = req.body?.kind === 'want' ? 'want' : 'trade';
  const setCode = String(req.body?.set_code || '').trim().slice(0, 20);
  const setName = String(req.body?.set_name || '').trim().slice(0, 120);
  const collectorNumber = String(req.body?.collector_number || '').trim().slice(0, 20);
  const foil = req.body?.foil ? 1 : 0;
  const condition = String(req.body?.condition || '').trim().slice(0, 40);
  const language = String(req.body?.language || '').trim().slice(0, 30);
  const binderName = String(req.body?.binder_name || '').trim().slice(0, 80);
  let quantity = parseInt(String(req.body?.quantity ?? '1'), 10);
  if (!Number.isFinite(quantity) || quantity < 1) quantity = 1;
  if (quantity > 999) quantity = 999;
  if (name.length < 2 || name.length > 120) return res.status(400).json({ error: 'Le nom de la carte est requis (2 à 120 caractères).' });
  // « offered » : 0 ou 1 (défaut 1). Les cartes « Recherché » sont toujours
  // proposées ; l'ajout manuel depuis la Collection envoie 0 (la carte
  // arrive dans la Collection, non proposée en échange).
  const rawOffered = req.body?.offered;
  let offered = 1;
  if (rawOffered !== undefined && rawOffered !== null) {
    if (rawOffered === 1 || rawOffered === true || rawOffered === '1') offered = 1;
    else if (rawOffered === 0 || rawOffered === false || rawOffered === '0') offered = 0;
    else return res.status(400).json({ error: 'Valeur « offered » invalide.' });
  }
  if (kind === 'want') offered = 1;
  // Résolution Scryfall (ajout manuel sans identifiant) : l'image, le
  // type/rareté et la valeur de marché suivent ensuite, comme pour un
  // import. Ne bloque jamais la création (voir resolveScryfallId).
  const scryfallId = await resolveScryfallId(name, setCode, setName);
  const r = await db.execute({
    sql: `INSERT INTO trade_items (user_id, name, set_code, set_name, collector_number, foil, condition, language, quantity, scryfall_id, binder_name, kind, offered, region, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [req.user.id, name, setCode, setName, collectorNumber, foil, condition, language, quantity, scryfallId || '', binderName, kind, offered, req.user.region || DEFAULT_REGION, nowIso()],
  });
  if (scryfallId) ensurePrices([scryfallId]);
  const rows = await db.execute({ sql: `${TRADE_SELECT} WHERE t.id = ?`, args: [Number(r.lastInsertRowid)] });
  res.status(201).json({ item: tradeItemView(rows.rows[0]) });
}));

// Proposer ou retirer une carte de l'échange (propriétaire ou admin).
api.post('/trade/:id/offer', requireAuth, requireNotBlocked, asyncHandler(async (req, res) => {
  const id = paramId(req);
  if (id === null) return res.status(400).json({ error: 'Article invalide.' });
  const rows = await db.execute({ sql: 'SELECT * FROM trade_items WHERE id = ?', args: [id] });
  const item = rows.rows[0];
  if (!item) return res.status(404).json({ error: 'Article introuvable.' });
  if (item.user_id !== req.user.id && !req.user.is_admin) {
    return res.status(403).json({ error: 'Vous ne pouvez modifier que vos propres articles d’échange.' });
  }
  if (item.kind !== 'trade') {
    return res.status(400).json({ error: 'Seules les cartes « À échanger » peuvent être proposées ou retirées.' });
  }
  const raw = req.body?.offered;
  const offered = raw === 1 || raw === true || raw === '1' ? 1
    : raw === 0 || raw === false || raw === '0' ? 0 : null;
  if (offered === null) return res.status(400).json({ error: 'Valeur « offered » invalide.' });
  await db.execute({ sql: 'UPDATE trade_items SET offered = ? WHERE id = ?', args: [offered, id] });
  const updated = await db.execute({ sql: `${TRADE_SELECT} WHERE t.id = ?`, args: [id] });
  res.json({ item: (await tradeViews(updated.rows))[0] });
}));

api.delete('/trade/:id', requireAuth, asyncHandler(async (req, res) => {
  const id = paramId(req);
  if (id === null) return res.status(400).json({ error: 'Article invalide.' });
  const rows = await db.execute({ sql: 'SELECT * FROM trade_items WHERE id = ?', args: [id] });
  const item = rows.rows[0];
  if (!item) return res.status(404).json({ error: 'Article introuvable.' });
  if (item.user_id !== req.user.id && !req.user.is_admin) {
    return res.status(403).json({ error: 'Vous ne pouvez supprimer que vos propres articles d’échange.' });
  }
  // Les conversations liées gardent leur contexte (nom de la carte) sans l'article.
  await db.execute({ sql: 'UPDATE conversations SET trade_item_id = NULL WHERE trade_item_id = ?', args: [id] });
  await db.execute({ sql: 'DELETE FROM trade_items WHERE id = ?', args: [id] });
  res.json({ ok: true });
}));

api.post('/trade/:id/contact', requireAuth, requireNotBlocked, asyncHandler(async (req, res) => {
  const id = paramId(req);
  if (id === null) return res.status(400).json({ error: 'Article invalide.' });
  const rows = await db.execute({
    sql: `${TRADE_SELECT} WHERE t.id = ?`,
    args: [id],
  });
  const item = rows.rows[0];
  if (!item) return res.status(404).json({ error: 'Article introuvable.' });
  if (item.user_id === req.user.id) {
    return res.status(400).json({ error: 'Vous ne pouvez pas vous écrire à vous-même.' });
  }
  const seller = await db.execute({ sql: 'SELECT * FROM users WHERE id = ?', args: [item.user_id] });
  if (seller.rows[0]?.is_blocked) {
    return res.status(403).json({ error: 'Cet utilisateur est bloqué et ne peut pas être contacté.' });
  }
  if (item.kind === 'trade' && !item.offered) {
    return res.status(403).json({ error: 'Cette carte n’est plus proposée en échange.' });
  }
  const existing = await db.execute({
    sql: 'SELECT id FROM conversations WHERE trade_item_id = ? AND buyer_id = ?',
    args: [id, req.user.id],
  });
  if (existing.rows[0]) return res.json({ conversation_id: existing.rows[0].id, existing: true });
  const label = item.set_name ? `${item.name} (${item.set_name})` : item.name;
  const r = await db.execute({
    sql: 'INSERT INTO conversations (listing_id, trade_item_id, context_label, context_kind, buyer_id, seller_id, created_at) VALUES (NULL, ?, ?, \'trade\', ?, ?, ?)',
    args: [id, label, req.user.id, item.user_id, nowIso()],
  });
  res.status(201).json({ conversation_id: Number(r.lastInsertRowid), existing: false });
}));

// ---------------------------------------------------------------------------
// Signalements
// ---------------------------------------------------------------------------
const REPORT_TARGETS = ['listing', 'message', 'user'];

async function reportTargetOwner(targetType, targetId) {
  if (targetType === 'listing') {
    const r = await db.execute({ sql: 'SELECT user_id FROM listings WHERE id = ?', args: [targetId] });
    return r.rows[0] ? Number(r.rows[0].user_id) : null;
  }
  if (targetType === 'message') {
    const r = await db.execute({ sql: 'SELECT sender_id FROM messages WHERE id = ?', args: [targetId] });
    return r.rows[0] ? Number(r.rows[0].sender_id) : null;
  }
  const r = await db.execute({ sql: 'SELECT id FROM users WHERE id = ?', args: [targetId] });
  return r.rows[0] ? Number(r.rows[0].id) : null;
}

api.post('/reports', requireAuth, asyncHandler(async (req, res) => {
  const targetType = String(req.body?.target_type || '');
  const targetId = Number(req.body?.target_id);
  const reason = String(req.body?.reason || '').trim().slice(0, 500);
  if (!REPORT_TARGETS.includes(targetType) || !Number.isInteger(targetId)) {
    return res.status(400).json({ error: 'Signalement invalide.' });
  }
  const ownerId = await reportTargetOwner(targetType, targetId);
  if (ownerId === null) return res.status(404).json({ error: 'Élément introuvable.' });
  if (ownerId === req.user.id) {
    return res.status(400).json({ error: 'Vous ne pouvez pas signaler votre propre annonce, message ou compte.' });
  }
  try {
    const r = await db.execute({
      sql: 'INSERT INTO reports (reporter_id, target_type, target_id, reason, created_at) VALUES (?, ?, ?, ?, ?)',
      args: [req.user.id, targetType, targetId, reason, nowIso()],
    });
    res.status(201).json({ id: Number(r.lastInsertRowid), message: 'Merci, votre signalement a été transmis à l’administrateur.' });
  } catch (e) {
    if (String(e.message || '').includes('UNIQUE')) {
      return res.status(409).json({ error: 'Vous avez déjà signalé cet élément.' });
    }
    throw e;
  }
}));

// ---------------------------------------------------------------------------
// Administration (modération)
// ---------------------------------------------------------------------------
api.get('/admin/reports', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  const rows = await db.execute({
    sql: `SELECT r.*, u.username AS reporter_name,
                 CASE r.target_type
                   WHEN 'listing' THEN (SELECT title FROM listings WHERE id = r.target_id)
                   WHEN 'message' THEN (SELECT body FROM messages WHERE id = r.target_id)
                   WHEN 'user' THEN (SELECT username FROM users WHERE id = r.target_id)
                 END AS target_label,
                 CASE r.target_type
                   WHEN 'listing' THEN (SELECT user_id FROM listings WHERE id = r.target_id)
                   WHEN 'message' THEN (SELECT sender_id FROM messages WHERE id = r.target_id)
                   WHEN 'user' THEN r.target_id
                 END AS target_owner_id,
                 CASE r.target_type
                   WHEN 'listing' THEN (SELECT username FROM users WHERE id = (SELECT user_id FROM listings WHERE id = r.target_id))
                   WHEN 'message' THEN (SELECT username FROM users WHERE id = (SELECT sender_id FROM messages WHERE id = r.target_id))
                   WHEN 'user' THEN (SELECT username FROM users WHERE id = r.target_id)
                 END AS target_owner_name,
                 CASE r.target_type
                   WHEN 'listing' THEN (SELECT COUNT(*) FROM reports WHERE target_type = 'listing' AND target_id = r.target_id AND status = 'pending')
                   ELSE 0
                 END AS listing_report_count
          FROM reports r JOIN users u ON u.id = r.reporter_id
          WHERE r.status = 'pending'
          ORDER BY listing_report_count DESC, r.created_at ASC`,
    args: [],
  });
  res.json({
    reports: rows.rows.map((r) => ({
      id: r.id,
      reporter_id: r.reporter_id,
      reporter_name: r.reporter_name,
      target_type: r.target_type,
      target_id: r.target_id,
      target_label: r.target_label || '(élément supprimé)',
      target_owner_id: r.target_owner_id,
      target_owner_name: r.target_owner_name,
      listing_report_count: Number(r.listing_report_count || 0),
      reason: r.reason,
      created_at: r.created_at,
    })),
  });
}));

api.get('/admin/listings', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  // Toutes les annonces, signalées en tête (badge = nombre de signalements en attente).
  const rows = await db.execute({
    sql: `SELECT l.*, u.username AS seller,
                 (SELECT COUNT(*) FROM reports WHERE target_type = 'listing' AND target_id = l.id AND status = 'pending') AS report_count
          FROM listings l JOIN users u ON u.id = l.user_id
          ORDER BY report_count DESC, l.created_at DESC`,
    args: [],
  });
  res.json({ listings: rows.rows.map(listingView) });
}));

api.get('/admin/users', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  const rows = await db.execute({
    sql: `SELECT u.*, (SELECT COUNT(*) FROM listings WHERE user_id = u.id) AS listings_count,
                 (SELECT COUNT(*) FROM reports WHERE target_type = 'user' AND target_id = u.id AND status = 'pending') AS report_count
          FROM users u ORDER BY u.created_at ASC`,
    args: [],
  });
  res.json({
    users: rows.rows.map((u) => ({
      ...publicUser(u),
      listings_count: Number(u.listings_count),
      report_count: Number(u.report_count),
    })),
  });
}));

api.post('/admin/reports/:id/dismiss', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  const id = paramId(req);
  if (id === null) return res.status(400).json({ error: 'Signalement invalide.' });
  const r = await db.execute({ sql: 'UPDATE reports SET status = ?, resolved_at = ? WHERE id = ? AND status = ?', args: ['dismissed', nowIso(), id, 'pending'] });
  if (r.rowsAffected === 0) return res.status(404).json({ error: 'Signalement introuvable ou déjà traité.' });
  res.json({ ok: true });
}));

api.post('/admin/reports/:id/delete-target', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  const id = paramId(req);
  if (id === null) return res.status(400).json({ error: 'Signalement invalide.' });
  const rows = await db.execute({ sql: 'SELECT * FROM reports WHERE id = ?', args: [id] });
  const report = rows.rows[0];
  if (!report || report.status !== 'pending') {
    return res.status(404).json({ error: 'Signalement introuvable ou déjà traité.' });
  }
  if (report.target_type === 'listing') {
    await deleteListingCascade(report.target_id);
  } else if (report.target_type === 'message') {
    await db.execute({ sql: 'DELETE FROM messages WHERE id = ?', args: [report.target_id] });
  } else {
    return res.status(400).json({ error: 'Ce signalement vise un utilisateur : utilisez le blocage.' });
  }
  await db.execute({ sql: "UPDATE reports SET status = 'resolved', resolved_at = ? WHERE id = ?", args: [nowIso(), report.id] });
  res.json({ ok: true });
}));

api.post('/admin/reports/:id/block-user', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  const id = paramId(req);
  if (id === null) return res.status(400).json({ error: 'Signalement invalide.' });
  const rows = await db.execute({ sql: 'SELECT * FROM reports WHERE id = ?', args: [id] });
  const report = rows.rows[0];
  if (!report || report.status !== 'pending') {
    return res.status(404).json({ error: 'Signalement introuvable ou déjà traité.' });
  }
  const ownerId = await reportTargetOwner(report.target_type, report.target_id);
  if (ownerId === null) return res.status(404).json({ error: 'Utilisateur visé introuvable.' });
  const target = await db.execute({ sql: 'SELECT * FROM users WHERE id = ?', args: [ownerId] });
  if (target.rows[0]?.is_admin) {
    return res.status(400).json({ error: 'Impossible de bloquer un administrateur.' });
  }
  await db.execute({ sql: 'UPDATE users SET is_blocked = 1 WHERE id = ?', args: [ownerId] });
  await db.execute({ sql: "UPDATE reports SET status = 'resolved', resolved_at = ? WHERE id = ?", args: [nowIso(), report.id] });
  res.json({ ok: true, blocked_user_id: ownerId });
}));

api.post('/admin/users/:id/block', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  const id = paramId(req);
  if (id === null) return res.status(400).json({ error: 'Utilisateur invalide.' });
  const target = await db.execute({ sql: 'SELECT * FROM users WHERE id = ?', args: [id] });
  if (!target.rows[0]) return res.status(404).json({ error: 'Utilisateur introuvable.' });
  if (target.rows[0].is_admin) return res.status(400).json({ error: 'Impossible de bloquer un administrateur.' });
  if (id === req.user.id) return res.status(400).json({ error: 'Vous ne pouvez pas vous bloquer vous-même.' });
  await db.execute({ sql: 'UPDATE users SET is_blocked = 1 WHERE id = ?', args: [id] });
  res.json({ ok: true });
}));

api.post('/admin/users/:id/unblock', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  const id = paramId(req);
  if (id === null) return res.status(400).json({ error: 'Utilisateur invalide.' });
  await db.execute({ sql: 'UPDATE users SET is_blocked = 0 WHERE id = ?', args: [id] });
  res.json({ ok: true });
}));




// « Tout mettre en vente » : publie toutes les cartes de la collection à
// 95 % de leur valeur de marché (cache Scryfall). Les cartes sans prix connu
// et celles déjà en vente (même titre + édition + foil) sont sautées.
api.post('/collection/sell-all', requireAuth, requireNotBlocked, asyncHandler(async (req, res) => {
  const rows = await db.execute({
    sql: `${TRADE_SELECT} WHERE t.user_id = ? AND t.kind = 'trade' ORDER BY t.created_at DESC LIMIT 5000`,
    args: [req.user.id],
  });
  const items = await tradeViews(rows.rows);
  const existing = await db.execute({
    sql: "SELECT title, edition, foil FROM listings WHERE user_id = ? AND status = 'active'",
    args: [req.user.id],
  });
  const seen = new Set(existing.rows.map((l) => `${String(l.title).toLowerCase()}|${String(l.edition).toLowerCase()}|${l.foil ? 1 : 0}`));
  let published = 0;
  let skippedNoPrice = 0;
  let skippedExisting = 0;
  let totalCents = 0;
  for (const t of items) {
    if (t.market_cad_approx == null || !(t.market_cad_approx > 0)) { skippedNoPrice += 1; continue; }
    const edition = t.set_name || t.set_code || '';
    const key = `${String(t.name).toLowerCase()}|${String(edition).toLowerCase()}|${t.foil ? 1 : 0}`;
    if (seen.has(key)) { skippedExisting += 1; continue; }
    const priceCents = Math.max(1, Math.round(t.market_cad_approx * 0.95 * 100));
    const condition = CONDITIONS.includes(t.condition) ? t.condition : 'Excellent';
    const language = (t.language === 'EN' || t.language === 'English') ? 'EN' : 'FR';
    const photo = t.scryfall_id
      ? `https://api.scryfall.com/cards/${t.scryfall_id}?format=image&version=normal`
      : null;
    await db.execute({
      sql: `INSERT INTO listings (user_id, title, edition, condition, price_cents, language, foil, photo, region, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [req.user.id, t.name, edition, condition, priceCents, language, t.foil ? 1 : 0, photo, req.user.region || DEFAULT_REGION, nowIso()],
    });
    seen.add(key);
    published += 1;
    totalCents += priceCents;
  }
  res.json({
    published,
    skipped_no_price: skippedNoPrice,
    skipped_existing: skippedExisting,
    total_cad: Math.round(totalCents) / 100,
  });
}));

// ---------------------------------------------------------------------------
// Profils publics : liste des joueurs et page profil (collection, trade,
// cartes à vendre). La gestion reste privée dans « Ma collection ».
// ---------------------------------------------------------------------------
api.get('/profiles', asyncHandler(async (req, res) => {
  const rows = await db.execute({
    sql: `SELECT u.id, u.username, u.region,
                 (SELECT COUNT(*) FROM trade_items t WHERE t.user_id = u.id AND t.kind = 'trade') AS collection_count,
                 (SELECT COUNT(*) FROM trade_items t WHERE t.user_id = u.id AND t.kind = 'trade' AND t.offered = 1) AS trade_count,
                 (SELECT COUNT(*) FROM trade_items t WHERE t.user_id = u.id AND t.kind = 'want') AS want_count,
                 (SELECT COUNT(*) FROM listings l WHERE l.user_id = u.id AND l.status = 'active') AS listing_count
          FROM users u WHERE u.is_blocked = 0
          ORDER BY collection_count DESC, u.username ASC LIMIT 500`,
    args: [],
  });
  res.json({
    profiles: rows.rows.map((r) => ({
      id: r.id, username: r.username, region: r.region || DEFAULT_REGION,
      collection_count: Number(r.collection_count), trade_count: Number(r.trade_count),
      want_count: Number(r.want_count), listing_count: Number(r.listing_count),
    })),
  });
}));

api.get('/profiles/:id', asyncHandler(async (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isInteger(userId)) return res.status(400).json({ error: 'Utilisateur invalide.' });
  const user = await db.execute({ sql: 'SELECT id, username, region FROM users WHERE id = ? AND is_blocked = 0', args: [userId] });
  if (!user.rows[0]) return res.status(404).json({ error: 'Utilisateur introuvable.' });
  const collection = await db.execute({
    sql: `${TRADE_SELECT} WHERE t.user_id = ? AND t.kind = 'trade' ORDER BY t.created_at DESC LIMIT 5000`,
    args: [userId],
  });
  const trade = await db.execute({
    sql: `${TRADE_SELECT} WHERE t.user_id = ? AND ${PUBLIC_TRADE_WHERE} ORDER BY t.kind ASC, t.created_at DESC LIMIT 5000`,
    args: [userId],
  });
  const listings = await db.execute({
    sql: `${LISTING_SELECT} WHERE l.user_id = ? AND l.status = 'active' ORDER BY l.created_at DESC LIMIT 500`,
    args: [userId],
  });
  res.json({
    user: { id: user.rows[0].id, username: user.rows[0].username, region: user.rows[0].region || DEFAULT_REGION },
    collection: await tradeViews(collection.rows),
    trade: await tradeViews(trade.rows),
    listings: listings.rows.map(listingView),
  });
}));

// ---------------------------------------------------------------------------
// Hub : dernières annonces Magic (prochains sets Scryfall + nouvelles RSS).
// Cache mémoire 1 h ; en cas d'échec d'une source, on sert ce qu'on a.
// ---------------------------------------------------------------------------
let hubCache = { at: 0, data: null };
const HUB_FEEDS = [
  { source: 'MTG Rocks', url: 'https://mtgrocks.com/feed/' },
  { source: 'Draftsim', url: 'https://www.draftsim.com/feed/' },
];
function decodeEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/<[^>]+>/g, '').trim();
}
async function fetchText(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await globalThis.fetch(url, {
      headers: { 'User-Agent': SCRYFALL_USER_AGENT, Accept: 'application/rss+xml, application/xml, text/xml' },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`RSS ${res.status}`);
    return await res.text();
  } finally { clearTimeout(timer); }
}
async function loadHub() {
  const now = Date.now();
  if (hubCache.data && now - hubCache.at < 60 * 60 * 1000) return hubCache.data;
  const sets = [];
  try {
    const all = await fetchJson(`${SCRYFALL_API_BASE}/sets`, 8000);
    const cutoff = new Date(now - 75 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    for (const s of all.data || []) {
      if (!s.released_at || s.released_at < cutoff) continue;
      if (s.set_type === 'token' || s.set_type === 'memorabilia') continue;
      sets.push({
        name: s.name, code: String(s.code || '').toUpperCase(),
        released_at: s.released_at, icon: s.icon_svg_uri || null,
        card_count: s.card_count || null, set_type: s.set_type || null,
        url: s.scryfall_uri || null,
        upcoming: s.released_at > new Date(now).toISOString().slice(0, 10),
      });
    }
    sets.sort((a, b) => a.released_at.localeCompare(b.released_at));
  } catch (_) { /* source indisponible : on sert le reste */ }
  const news = [];
  await Promise.all(HUB_FEEDS.map(async (feed) => {
    try {
      const xml = await fetchText(feed.url);
      const items = xml.split(/<item[\s>]/).slice(1, 9);
      for (const item of items) {
        const title = decodeEntities((item.match(/<title>([\s\S]*?)<\/title>/) || [])[1]);
        const link = decodeEntities((item.match(/<link>([\s\S]*?)<\/link>/) || [])[1]);
        const dateRaw = decodeEntities((item.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1]);
        const ts = Date.parse(dateRaw);
        if (title && /^https?:\/\//.test(link)) {
          news.push({ title, link, source: feed.source, date: Number.isNaN(ts) ? null : new Date(ts).toISOString() });
        }
      }
    } catch (_) { /* flux indisponible */ }
  }));
  news.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  const data = { sets: sets.slice(0, 12), news: news.slice(0, 14), updated_at: new Date(now).toISOString() };
  if (data.sets.length || data.news.length) hubCache = { at: now, data };
  return data;
}
api.get('/hub', asyncHandler(async (req, res) => {
  res.json(await loadHub());
}));

// ---------------------------------------------------------------------------
// Fichiers statiques + gestion des erreurs
// ---------------------------------------------------------------------------
app.use(express.static(path.join(__dirname, 'public')));

app.use((req, res) => {
  res.status(404).json({ error: 'Introuvable.' });
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Erreur interne du serveur.' });
});

initDb()
  .then(() => {
    app.listen(PORT, () => console.log(`Hidden Magic écoute sur le port ${PORT}`));
  })
  .catch((err) => {
    console.error('Impossible d’initialiser la base de données :', err);
    process.exit(1);
  });
