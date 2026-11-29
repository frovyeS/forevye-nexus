// Nexus Pass (süreli üyelik) arka ucu. Arayüz ayrı sitedir (nexus-pass deposu); fiyat, süre, bakiye düşümü, idempotency ve çift üyelik denetimi BURADA yapılır.
//
//  1) POST /api/pass/ticket     (Nexus oturumu)      tek kullanımlık 5 dk'lık bilet üretir; adres PASS_URL#t=<bilet>
//  2) POST /api/pass/exchange   (CORS: Pass sitesi)  bileti jetona çevirir (30 dk kayan, en çok 8 saat)
//  3) GET  /api/pass/products | /product?id= | /me | /purchases?page=&size=   (Bearer jeton)
//  4) POST /api/pass/purchase   (Bearer jeton)       { pid, idem } → FN bakiyesinden düşer, üyelik açar
//  5) POST /api/internal/entitlement (INTERNAL_API_KEY) başka sistemler üyeliğin aktif olup olmadığını sorar
//
// Jeton yalnızca /api/pass/* uçlarında geçerlidir; transfer, profil, kart gibi hiçbir ucu açmaz. İş sonuçları (yetersiz bakiye vb.) 200 + { ok:false, code } döner.
import { HttpError, json, readJson, now, MIN, HOUR, clientIp, isConstraint, newRef, parseAmount, str } from '../lib/util.js';
import { randomToken, sha256hex, safeEqual, hmacHex } from '../lib/crypto.js';
import { rateLimit } from '../lib/rate.js';
import { siteOrigins } from '../lib/origins.js';
import { entryStmts, guardActiveStmt, fmtMinor } from '../lib/ledger.js';
import { notifyStmt } from '../lib/auth.js';
import { balanceOf } from './wallet.js';
import { grantAchievement } from './misc.js';
import { auditStmt } from './admin.js';

const TICKET_TTL = 5 * MIN, TOKEN_SLIDE = 30 * MIN, TOKEN_MAX = 8 * HOUR;

// 0007_nexus_pass.sql canlı D1'e uygulanmadıysa "no such table" → 500 olurdu. Tablolar eksikse (IF NOT EXISTS, migration'la aynı şema) kendiliğinden kurulur.
const SCHEMA_OK = new WeakSet();
export async function ensurePassSchema(env) {
  if (!env.DB || SCHEMA_OK.has(env.DB)) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS nxp_products (id TEXT PRIMARY KEY, app TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', features_json TEXT NOT NULL DEFAULT '[]', price INTEGER NOT NULL CHECK (price > 0), duration_sec INTEGER NOT NULL CHECK (duration_sec >= 3600), status TEXT NOT NULL DEFAULT 'on' CHECK (status IN ('on','off')), sort INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS nxp_purchases (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), product_id TEXT NOT NULL, app TEXT NOT NULL, name TEXT NOT NULL, price INTEGER NOT NULL, duration_sec INTEGER NOT NULL, idem TEXT NOT NULL, starts_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, CONSTRAINT nxp_idem UNIQUE (user_id, idem))`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_nxp_purch_user ON nxp_purchases(user_id, created_at DESC)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_nxp_purch_prod ON nxp_purchases(user_id, product_id, expires_at)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS nxp_tickets (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL, consumed_at INTEGER)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_nxp_tickets_exp ON nxp_tickets(expires_at)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS nxp_tokens (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_nxp_tokens_exp ON nxp_tokens(expires_at)'),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS nxp_share_codes (
      id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE,
      owner_user_id TEXT NOT NULL REFERENCES users(id), owner_id_user_id TEXT NOT NULL,
      purchase_id TEXT NOT NULL REFERENCES nxp_purchases(id), product_id TEXT NOT NULL,
      request_key TEXT NOT NULL, max_uses INTEGER NOT NULL CHECK(max_uses BETWEEN 1 AND 10),
      expires_in_hours INTEGER NOT NULL DEFAULT 24 CHECK(expires_in_hours BETWEEN 1 AND 168),
      uses INTEGER NOT NULL DEFAULT 0 CHECK(uses >= 0), expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL, revoked_at INTEGER,
      UNIQUE(owner_user_id, request_key)
    )`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_nxp_share_owner ON nxp_share_codes(owner_user_id, created_at DESC)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_nxp_share_purchase ON nxp_share_codes(purchase_id, expires_at)'),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS nxp_share_redemptions (
      id TEXT PRIMARY KEY, code_id TEXT NOT NULL REFERENCES nxp_share_codes(id),
      purchase_id TEXT NOT NULL REFERENCES nxp_purchases(id), owner_user_id TEXT NOT NULL REFERENCES users(id),
      recipient_user_id TEXT NOT NULL REFERENCES users(id), recipient_id_user_id TEXT NOT NULL,
      product_id TEXT NOT NULL, app TEXT NOT NULL, name TEXT NOT NULL,
      starts_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
      apply_token TEXT NOT NULL UNIQUE,
      UNIQUE(code_id, recipient_id_user_id), UNIQUE(purchase_id, recipient_id_user_id)
    )`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_nxp_share_redeem_recipient ON nxp_share_redemptions(recipient_user_id, created_at DESC)'),
  ]);
  SCHEMA_OK.add(env.DB);
}

export const passUrl = (env) => String(env.PASS_URL || '').trim();
// İki GitHub hesabı koda gömülü (src/lib/origins.js); PASS_URL / PASS_ORIGINS ek adres ekler.
export const passOrigins = (env) => siteOrigins(passUrl(env), env.PASS_ORIGINS);

// Üyelik "aktif" = süresi dolmamış VE ters kayıtla (iade/düzeltme) kapatılmamış.
const NOT_REVERSED = 'NOT EXISTS (SELECT 1 FROM reversals r WHERE r.original_ref = p.id)';
const parseFeatures = (j) => { try { const a = JSON.parse(j); return Array.isArray(a) ? a.map(String) : []; } catch { return []; } };
const shapeProduct = (r) => ({ id: r.id, app: r.app, name: r.name, price: r.price, dur: r.duration_sec, desc: r.description, features: parseFeatures(r.features_json), status: r.status });
function shapeEnt(r, t) {
  const status = r.reversed ? 'cancelled' : r.expires_at > t ? 'active' : 'expired';
  return { id: r.id, pid: r.product_id, status, starts: r.starts_at, expires: r.expires_at,
    source: r.source || 'purchase', product: { app: r.app, name: r.name },
    snap: { id: r.purchase_id || r.id, price: Number(r.price || 0) } };
}
const ENT_COLS = `p.*, (NOT ${NOT_REVERSED}) AS reversed`;

// Kullanıcının aktif üyelikleri (başka sistemlerin sorgusu için de kullanılır).
export async function activeEntitlements(env, userId, { app, productId } = {}) {
  await ensurePassSchema(env);
  const t = now(env);
  const where = [];
  const binds = [userId, t, userId, t, t];
  if (app) { where.push('app = ?'); binds.push(app); }
  if (productId) { where.push('product_id = ?'); binds.push(productId); }
  const rows = (await env.DB.prepare(`SELECT * FROM (
      SELECT p.id AS entitlement_id, p.product_id, p.app, p.name, p.starts_at, p.expires_at,
        p.id AS purchase_id, 'purchase' AS source
      FROM nxp_purchases p
      WHERE p.user_id = ? AND p.expires_at > ? AND ${NOT_REVERSED}
      UNION ALL
      SELECT g.id AS entitlement_id, g.product_id, g.app, g.name, g.starts_at, g.expires_at,
        g.purchase_id AS purchase_id, 'shared' AS source
      FROM nxp_share_redemptions g JOIN nxp_purchases p ON p.id = g.purchase_id
      WHERE g.recipient_user_id = ? AND g.expires_at > ? AND p.expires_at > ?
        AND NOT EXISTS (SELECT 1 FROM reversals r WHERE r.original_ref = p.id)
    ) WHERE 1=1 ${where.map(x => `AND ${x}`).join(' ')} ORDER BY expires_at DESC`)
    .bind(...binds).all()).results;
  return rows.map((r) => ({ id: r.entitlement_id, product_id: r.product_id, app: r.app, name: r.name,
    starts_at: r.starts_at, expires_at: r.expires_at, purchase_id: r.purchase_id, source: r.source }));
}

async function entitlementRows(env, userId) {
  await ensurePassSchema(env);
  return (await env.DB.prepare(`SELECT * FROM (
      SELECT p.id, p.product_id, p.app, p.name, p.price, p.duration_sec, p.starts_at, p.expires_at,
        p.created_at, p.id AS purchase_id,
        CASE WHEN EXISTS (SELECT 1 FROM reversals r WHERE r.original_ref = p.id) THEN 1 ELSE 0 END AS reversed,
        'purchase' AS source
      FROM nxp_purchases p WHERE p.user_id = ?
      UNION ALL
      SELECT g.id, g.product_id, g.app, g.name, 0 AS price,
        CAST((g.expires_at - g.starts_at) / 1000 AS INTEGER) AS duration_sec,
        g.starts_at, g.expires_at, g.created_at, g.purchase_id AS purchase_id,
        CASE WHEN EXISTS (SELECT 1 FROM reversals r WHERE r.original_ref = p.id) THEN 1 ELSE 0 END AS reversed,
        'shared' AS source
      FROM nxp_share_redemptions g JOIN nxp_purchases p ON p.id = g.purchase_id
      WHERE g.recipient_user_id = ?
    ) ORDER BY created_at DESC, id DESC LIMIT 100`).bind(userId, userId).all()).results;
}

function passStateShape(rows, t) {
  return rows.map((r) => ({ id: r.id, pid: r.product_id,
    status: r.reversed ? 'cancelled' : r.expires_at > t ? 'active' : 'expired',
    starts: r.starts_at, expires: r.expires_at,
    source: r.source,
    product: { app: r.app, name: r.name },
    snap: { id: r.purchase_id || r.id, price: Number(r.price || 0) } }));
}

export async function passStateForUser(env, user) {
  const t = now(env);
  return { balance: await balanceOf(env, user.id), username: user.username,
    entitlements: passStateShape(await entitlementRows(env, user.id), t) };
}


// Bearer jetonu doğrular, süresini kaydırır. Kullanıcı başına istek sınırı vardır (arayüzde "RATE" olarak görünür).
async function useToken(env, req) {
  const m = /^Bearer ([A-Za-z0-9_-]{20,80})$/.exec(req.headers.get('authorization') || '');
  const bad = () => new HttpError(401, 'pass_token', 'Pass oturumu geçersiz veya süresi dolmuş. Nexus’tan Nexus Pass’i yeniden açın.');
  if (!m) throw bad();
  await ensurePassSchema(env);
  const t = now(env), th = await sha256hex(m[1]);
  const tok = await env.DB.prepare('SELECT * FROM nxp_tokens WHERE token_hash = ? AND expires_at > ?').bind(th, t).first();
  if (!tok) throw bad();
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(tok.user_id).first();
  if (!user) throw bad();
  const exp = Math.min(t + TOKEN_SLIDE, tok.created_at + TOKEN_MAX);
  if (exp > tok.expires_at + MIN) await env.DB.prepare('UPDATE nxp_tokens SET expires_at = ? WHERE token_hash = ?').bind(exp, th).run();
  await rateLimit(env, `passapi:${user.id}`, 300, 10 * MIN);
  return { user };
}

const replayResult = (prior, balance) => ({
  ok: true, replayed: true, balance,
  purchase: { id: prior.id, app: prior.app, name: prior.name, dur: prior.duration_sec, price: prior.price },
  entitlement: { starts: prior.starts_at, expires: prior.expires_at },
});


export async function purchaseForBankUser(env, user, b) {
  await ensurePassSchema(env);
    await rateLimit(env, `passbuy:${user.id}`, 20, 10 * MIN);
    if (typeof b.idem !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(b.idem)) throw new HttpError(400, 'invalid_key', 'İşlem anahtarı eksik veya geçersiz.');
    if (typeof b.pid !== 'string' || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(b.pid)) throw new HttpError(400, 'invalid_product', 'Geçersiz paket.');
    const t = now(env);
    const fail = async (code, extra = {}) => json({ ok: false, code, balance: await balanceOf(env, user.id), ...extra });

    // Tekrar isteği: aynı anahtar aynı sonucu döner, ikinci kez düşmez.
    const prior = await env.DB.prepare('SELECT * FROM nxp_purchases WHERE user_id = ? AND idem = ?').bind(user.id, b.idem).first();
    if (prior) {
      if (prior.product_id !== b.pid) throw new HttpError(409, 'key_reuse', 'Bu işlem anahtarı farklı bir istek için kullanılmış.');
      return json(replayResult(prior, await balanceOf(env, user.id)));
    }

    const p = await env.DB.prepare('SELECT * FROM nxp_products WHERE id = ?').bind(b.pid).first();
    if (!p || p.status !== 'on') return fail('unavailable');
    if (user.status === 'suspended' && !(user.suspended_until && t >= user.suspended_until)) throw new HttpError(403, 'account_suspended', 'Hesabınız askıda; satın alma yapılamaz.');
    const owned = async () => env.DB.prepare(`SELECT 1 AS x FROM nxp_purchases p WHERE p.user_id = ? AND p.product_id = ? AND p.expires_at > ? AND ${NOT_REVERSED} LIMIT 1`).bind(user.id, p.id, t).first();
    if (await owned()) return fail('already_active');
    const balance = await balanceOf(env, user.id);
    if (balance < p.price) return fail('insufficient', { missing: p.price - balance });

    const ref = newRef('NXP'), starts = t, expires = t + p.duration_sec * 1000;
    // Son savunma: hesap aktif, paket hâlâ aynı fiyat/süreyle satışta, aktif üyelik yok. Biri bozulursa tüm işlem geri alınır ("malformed JSON").
    const guard = env.DB.prepare(`SELECT json_extract(CASE WHEN EXISTS (SELECT 1 FROM nxp_products WHERE id = ? AND status = 'on' AND price = ? AND duration_sec = ?)
      AND NOT EXISTS (SELECT 1 FROM nxp_purchases p WHERE p.user_id = ? AND p.product_id = ? AND p.expires_at > ? AND ${NOT_REVERSED}) THEN '{}' ELSE 'x' END, '$')`)
      .bind(p.id, p.price, p.duration_sec, user.id, p.id, t);
    try {
      await env.DB.batch([
        guardActiveStmt(env, user.id),
        guard,
        env.DB.prepare('INSERT INTO nxp_purchases (id, user_id, product_id, app, name, price, duration_sec, idem, starts_at, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
          .bind(ref, user.id, p.id, p.app, p.name, p.price, p.duration_sec, b.idem, starts, expires, t),
        ...entryStmts(env, { ref, userId: user.id, type: 'purchase', amount: -p.price, desc: `Nexus Pass · ${p.app} · ${p.name}`.slice(0, 80) }),
        notifyStmt(env, user.id, 'purchase', 'Nexus Pass etkinleştirildi', `${p.app} · ${p.name} (${fmtMinor(p.price)} FN). Ref: ${ref}`),
      ]);
    } catch (err) {
      if (isConstraint(err, 'wallet_nonneg')) { const bal = await balanceOf(env, user.id); return fail('insufficient', { missing: Math.max(0, p.price - bal) }); }
      if (isConstraint(err, 'nxp_purchases.idem')) {
        const again = await env.DB.prepare('SELECT * FROM nxp_purchases WHERE user_id = ? AND idem = ?').bind(user.id, b.idem).first();
        if (again && again.product_id === p.id) return json(replayResult(again, await balanceOf(env, user.id)));
      }
      if (String(err.message || err).includes('malformed JSON')) {
        const fresh = await env.DB.prepare('SELECT status, suspended_until FROM users WHERE id = ?').bind(user.id).first();
        if (fresh && fresh.status === 'suspended' && !(fresh.suspended_until && now(env) >= fresh.suspended_until)) throw new HttpError(403, 'account_suspended', 'Hesabınız askıda; satın alma yapılamaz.');
        const pp = await env.DB.prepare('SELECT status, price, duration_sec FROM nxp_products WHERE id = ?').bind(p.id).first();
        if (!pp || pp.status !== 'on' || pp.price !== p.price || pp.duration_sec !== p.duration_sec) return fail('unavailable');
        return fail('already_active');
      }
      throw err;
    }
    await grantAchievement(env, user.id, 'first_purchase');
    return json({
      ok: true, replayed: false, balance: await balanceOf(env, user.id),
      purchase: { id: ref, app: p.app, name: p.name, dur: p.duration_sec, price: p.price },
      entitlement: { starts, expires },
    }, 201);
}

export const passRoutes = {
  async ticket(req, env, ctx, { user }) {
    const url = passUrl(env);
    if (!url) throw new HttpError(503, 'pass_unavailable', 'Nexus Pass bu sunucuda ayarlı değil.');
    await readJson(req);
    await ensurePassSchema(env);
    await rateLimit(env, `passticket:${user.id}`, 30, 10 * MIN);
    const t = now(env), ticket = randomToken(32);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM nxp_tickets WHERE expires_at < ?').bind(t - HOUR),
      env.DB.prepare('DELETE FROM nxp_tokens WHERE expires_at < ?').bind(t - HOUR),
      env.DB.prepare('INSERT INTO nxp_tickets (token_hash, user_id, expires_at) VALUES (?,?,?)').bind(await sha256hex(ticket), user.id, t + TICKET_TTL),
    ]);
    return json({ url: `${url}${url.includes('#') ? '' : '#'}t=${ticket}`, expires_in: TICKET_TTL / 1000 });
  },

  async exchange(req, env) {
    const b = await readJson(req);
    await ensurePassSchema(env);
    await rateLimit(env, `passex:ip:${clientIp(req)}`, 40, 10 * MIN);
    const bad = () => new HttpError(400, 'invalid_ticket', 'Bilet geçersiz veya süresi dolmuş. Nexus’tan Nexus Pass’i yeniden açın.');
    if (typeof b.ticket !== 'string' || !/^[A-Za-z0-9_-]{20,80}$/.test(b.ticket)) throw bad();
    const t = now(env), th = await sha256hex(b.ticket);
    const row = await env.DB.prepare('UPDATE nxp_tickets SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL AND expires_at > ? RETURNING user_id').bind(t, th, t).first();
    if (!row) throw bad();
    const user = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(row.user_id).first();
    if (!user) throw bad();
    const token = randomToken(32);
    await env.DB.prepare('INSERT INTO nxp_tokens (token_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)').bind(await sha256hex(token), user.id, t, t + TOKEN_SLIDE).run();
    return json({ token, expires_at: t + TOKEN_SLIDE });
  },

  // Nexus (banka) içindeki Üyelikler ekranı: Nexus OTURUMU ile okunur (Pass jetonu gerekmez). Durum yalnızca sunucuda üretilir.
  async mine(req, env, ctx, { user }) {
    await ensurePassSchema(env);
    const t = now(env);
    const rows = await entitlementRows(env, user.id);
    return json({ entitlements: passStateShape(rows, t) });
  },

  async products(req, env) {
    await useToken(env, req);
    const rows = (await env.DB.prepare("SELECT * FROM nxp_products WHERE status = 'on' ORDER BY app, sort, price, id").all()).results;
    return json({ products: rows.map(shapeProduct) });
  },

  // Bilinmeyen paket 404 değil { product: null } döner (arayüz "artık satışta değil" gösterir).
  async product(req, env, url) {
    await useToken(env, req);
    const id = url.searchParams.get('id') || '';
    const row = /^[a-z0-9][a-z0-9-]{1,63}$/.test(id) ? await env.DB.prepare('SELECT * FROM nxp_products WHERE id = ?').bind(id).first() : null;
    return json({ product: row ? shapeProduct(row) : null });
  },

  async me(req, env) {
    const { user } = await useToken(env, req);
    return json(await passStateForUser(env, user));
  },

  async purchases(req, env, url) {
    const { user } = await useToken(env, req);
    const page = Math.min(Math.max(parseInt(url.searchParams.get('page') || '0', 10) || 0, 0), 1000);
    const size = Math.min(Math.max(parseInt(url.searchParams.get('size') || '5', 10) || 5, 1), 20);
    const rows = (await env.DB.prepare(`SELECT ${ENT_COLS} FROM nxp_purchases p WHERE p.user_id = ? ORDER BY p.created_at DESC, p.id DESC LIMIT ? OFFSET ?`).bind(user.id, size + 1, page * size).all()).results;
    return json({
      items: rows.slice(0, size).map((r) => ({ id: r.id, app: r.app, name: r.name, status: r.reversed ? 'cancelled' : 'success', at: r.created_at, price: r.price, dur: r.duration_sec })),
      more: rows.length > size,
    });
  },

  async purchase(req, env) {
    const { user } = await useToken(env, req);
    const b = await readJson(req);
    return purchaseForBankUser(env, user, b);
  },
};

// ---------- Yönetici: katalog ----------
export const passAdminRoutes = {
  async list(req, env) {
    await ensurePassSchema(env);
    const rows = (await env.DB.prepare('SELECT * FROM nxp_products ORDER BY app, sort, price, id').all()).results;
    return json({ products: rows.map(shapeProduct) });
  },

  // Süper yönetici: paket ekler/günceller. Fiyat "50.00" (FN) biçiminde; süre gün (duration_days) veya saat (duration_hours) olarak verilir.
  async upsert(req, env, ctx, { user }) {
    await ensurePassSchema(env);
    const b = await readJson(req);
    const id = typeof b.id === 'string' ? b.id.trim() : '';
    if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(id)) throw new HttpError(400, 'invalid', 'Paket kimliği küçük harf, rakam ve - içermeli (2-64 karakter).');
    const app = str(b.app, { min: 2, max: 60, name: 'Uygulama' });
    const name = str(b.name, { min: 2, max: 80, name: 'Ad' });
    const description = b.description == null ? '' : str(b.description, { max: 300, name: 'Açıklama' });
    const features = Array.isArray(b.features) ? b.features.map((f) => str(f, { min: 1, max: 120, name: 'Özellik' })).slice(0, 12) : [];
    const price = parseAmount(b.price);
    const hours = b.duration_days != null ? Number(b.duration_days) * 24 : Number(b.duration_hours);
    if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 366) throw new HttpError(400, 'invalid', 'Süre 1 saat ile 366 gün arasında olmalı.');
    const status = b.status === 'off' ? 'off' : 'on';
    const sort = Number.isInteger(b.sort) ? b.sort : 0;
    const reason = str(b.reason, { min: 3, max: 300, name: 'Gerekçe' });
    const t = now(env);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO nxp_products (id, app, name, description, features_json, price, duration_sec, status, sort, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET app = excluded.app, name = excluded.name, description = excluded.description, features_json = excluded.features_json,
          price = excluded.price, duration_sec = excluded.duration_sec, status = excluded.status, sort = excluded.sort, updated_at = excluded.updated_at`)
        .bind(id, app, name, description, JSON.stringify(features), price, hours * 3600, status, sort, t, t),
      auditStmt(env, user.id, 'pass.product.upsert', id, reason, 'success', `price=${price};dur_h=${hours};status=${status}`),
    ]);
    const row = await env.DB.prepare('SELECT * FROM nxp_products WHERE id = ?').bind(id).first();
    return json({ ok: true, product: shapeProduct(row) });
  },
};

// worker.js yönetici ucu `save` adıyla bağlar; işleyici `upsert`.
passAdminRoutes.save = passAdminRoutes.upsert;


const shareCodePattern = /^NXP-[A-F0-9]{32}$/;

export async function createPassShareCode(env, user, idUserId, b) {
  await ensurePassSchema(env);
  const purchaseId = typeof b.purchase_id === 'string' ? b.purchase_id.trim() : '';
  const requestKey = typeof b.request_key === 'string' ? b.request_key : '';
  const maxUses = b.max_uses == null ? 1 : Number(b.max_uses);
  const hours = b.expires_in_hours == null ? 24 : Number(b.expires_in_hours);
  if (!purchaseId || purchaseId.length > 80 || !/^[A-Za-z0-9_-]{16,80}$/.test(requestKey) ||
      !Number.isInteger(maxUses) || maxUses < 1 || maxUses > 10 || !Number.isInteger(hours) || hours < 1 || hours > 168) {
    throw new HttpError(400, 'invalid_share', 'Paylaşım süresi, kullanım sınırı veya istek anahtarı geçersiz.');
  }
  const t = now(env);
  const purchase = await env.DB.prepare(`SELECT * FROM nxp_purchases p WHERE p.id=? AND p.user_id=? AND p.expires_at>? AND ${NOT_REVERSED}`).bind(purchaseId, user.id, t).first();
  if (!purchase) throw new HttpError(404, 'share_source_inactive', 'Paylaşılacak aktif bir satın alma bulunamadı.');
  const derived = 'NXP-' + (await hmacHex(env.GIFTCARD_API_SECRET, `nexus-pass-share-v1|${user.id}|${purchase.id}|${requestKey}`)).slice(0, 32).toUpperCase();
  const codeHash = await sha256hex(derived);
  const prior = await env.DB.prepare('SELECT * FROM nxp_share_codes WHERE owner_user_id=? AND request_key=?').bind(user.id, requestKey).first();
  if (prior && (prior.purchase_id !== purchase.id || prior.max_uses !== maxUses || prior.expires_in_hours !== hours)) {
    throw new HttpError(409, 'share_key_reuse', 'Bu istek anahtarı farklı bir paylaşım için kullanılmış.');
  }
  if (!prior) {
    const id = newRef('NXS'), expires = Math.min(purchase.expires_at, t + hours * HOUR);
    // Limit kontrolü INSERT'in içinde yapılır; aynı anda gelen farklı anahtarlar 3 etkin kod sınırını aşamaz.
    await env.DB.prepare(`INSERT OR IGNORE INTO nxp_share_codes
      (id,code_hash,owner_user_id,owner_id_user_id,purchase_id,product_id,request_key,max_uses,expires_in_hours,uses,expires_at,created_at)
      SELECT ?,?,?,?,?,?,?,?,?,0,?,? WHERE
        (SELECT COUNT(*) FROM nxp_share_codes WHERE purchase_id=? AND revoked_at IS NULL AND expires_at>? AND uses<max_uses) < 3`)
      .bind(id, codeHash, user.id, idUserId, purchase.id, purchase.product_id, requestKey, maxUses, hours, expires, t, purchase.id, t).run();
  }
  const saved = await env.DB.prepare('SELECT * FROM nxp_share_codes WHERE owner_user_id=? AND request_key=?').bind(user.id, requestKey).first();
  if (!saved) {
    const active = await env.DB.prepare('SELECT COUNT(*) AS n FROM nxp_share_codes WHERE purchase_id=? AND revoked_at IS NULL AND expires_at>? AND uses<max_uses').bind(purchase.id, t).first();
    if (Number(active?.n || 0) >= 3) throw new HttpError(429, 'share_limit', 'Bu abonelik için en fazla 3 etkin paylaşım kodu oluşturulabilir.');
    throw new HttpError(409, 'share_key_reuse', 'Paylaşım kodu oluşturulamadı; farklı bir istek anahtarı kullanın.');
  }
  if (saved.code_hash !== codeHash || saved.purchase_id !== purchase.id || saved.max_uses !== maxUses || saved.expires_in_hours !== hours) throw new HttpError(409, 'share_key_reuse', 'Paylaşım kodu oluşturulamadı; farklı bir istek anahtarı kullanın.');
  return json({ ok: true, code: derived, share_id: saved.id, purchase_id: saved.purchase_id,
    product_id: saved.product_id, uses: saved.uses, max_uses: saved.max_uses, expires_at: saved.expires_at,
    replayed: !!prior });
}

export async function redeemPassShareCode(env, recipient, recipientIdUserId, b) {
  await ensurePassSchema(env);
  const code = typeof b.code === 'string' ? b.code.trim().toUpperCase() : '';
  if (!shareCodePattern.test(code)) throw new HttpError(400, 'invalid_share_code', 'Paylaşım kodu geçersiz.');
  const codeHash = await sha256hex(code), t = now(env);
  const prior = await env.DB.prepare(`SELECT g.*,p.id AS source_purchase_id,
      CASE WHEN EXISTS(SELECT 1 FROM reversals r WHERE r.original_ref=p.id) THEN 1 ELSE 0 END AS reversed
    FROM nxp_share_redemptions g JOIN nxp_share_codes c ON c.id=g.code_id
    JOIN nxp_purchases p ON p.id=g.purchase_id
    WHERE c.code_hash=? AND g.recipient_id_user_id=?`).bind(codeHash, recipientIdUserId).first();
  if (prior) {
    if (prior.reversed || prior.expires_at <= t) throw new HttpError(410, 'share_no_longer_active', 'Paylaşılan abonelik artık etkin değil.');
    return json({ ok: true, replayed: true, entitlement: { id: prior.id, product_id: prior.product_id, app: prior.app,
      name: prior.name, starts_at: prior.starts_at, expires_at: prior.expires_at } });
  }
  const codeRow = await env.DB.prepare('SELECT * FROM nxp_share_codes WHERE code_hash=?').bind(codeHash).first();
  if (!codeRow) throw new HttpError(404, 'share_code_not_found', 'Paylaşım kodu bulunamadı.');
  if (codeRow.owner_id_user_id === recipientIdUserId || codeRow.owner_user_id === recipient.id) throw new HttpError(403, 'share_self_redeem', 'Kendi paylaşım kodunuzu kullanamazsınız.');
  const redId = newRef('NXR'), applyToken = randomToken(20);
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO nxp_share_redemptions
      (id,code_id,purchase_id,owner_user_id,recipient_user_id,recipient_id_user_id,product_id,app,name,starts_at,expires_at,created_at,apply_token)
      SELECT ?,c.id,c.purchase_id,c.owner_user_id,?,?,p.product_id,p.app,p.name,?,c.expires_at,?,?
      FROM nxp_share_codes c JOIN nxp_purchases p ON p.id=c.purchase_id
      WHERE c.code_hash=? AND c.revoked_at IS NULL AND c.expires_at>? AND c.uses<c.max_uses
        AND p.expires_at>? AND NOT EXISTS(SELECT 1 FROM reversals r WHERE r.original_ref=p.id)
        AND c.owner_id_user_id<>?`)
      .bind(redId, recipient.id, recipientIdUserId, t, t, applyToken, codeHash, t, t, recipientIdUserId),
    env.DB.prepare(`UPDATE nxp_share_codes SET uses=uses+1
      WHERE id=(SELECT code_id FROM nxp_share_redemptions WHERE apply_token=?) AND changes()=1 AND uses<max_uses`)
      .bind(applyToken),
  ]);
  const saved = await env.DB.prepare(`SELECT g.*,
      CASE WHEN EXISTS(SELECT 1 FROM reversals r WHERE r.original_ref=p.id) THEN 1 ELSE 0 END AS reversed
    FROM nxp_share_redemptions g JOIN nxp_purchases p ON p.id=g.purchase_id
    WHERE g.code_id=? AND g.recipient_id_user_id=?`).bind(codeRow.id, recipientIdUserId).first();
  if (saved) {
    if (saved.reversed || saved.expires_at <= t) throw new HttpError(410, 'share_no_longer_active', 'Paylaşılan abonelik artık etkin değil.');
    return json({ ok: true, replayed: saved.apply_token !== applyToken, entitlement: { id: saved.id,
      product_id: saved.product_id, app: saved.app, name: saved.name, starts_at: saved.starts_at, expires_at: saved.expires_at } });
  }
  const fresh = await env.DB.prepare('SELECT * FROM nxp_share_codes WHERE id=?').bind(codeRow.id).first();
  if (fresh.revoked_at) throw new HttpError(410, 'share_revoked', 'Paylaşım kodu iptal edilmiş.');
  if (fresh.expires_at <= t) throw new HttpError(410, 'share_expired', 'Paylaşım kodunun süresi dolmuş.');
  if (fresh.uses >= fresh.max_uses) throw new HttpError(409, 'share_exhausted', 'Paylaşım kodunun kullanım hakkı bitmiş.');
  throw new HttpError(409, 'share_not_redeemed', 'Paylaşım kodu kullanılamadı; abonelik durumunu kontrol edin.');
}

export async function revokePassShareCode(env, user, b) {
  await ensurePassSchema(env);
  const id = typeof b.share_id === 'string' ? b.share_id.trim() : '';
  if (!id) throw new HttpError(400, 'invalid_share', 'Paylaşım kimliği gerekli.');
  const t = now(env);
  const res = await env.DB.prepare('UPDATE nxp_share_codes SET revoked_at=? WHERE id=? AND owner_user_id=? AND revoked_at IS NULL')
    .bind(t, id, user.id).run();
  if (!res.meta?.changes) throw new HttpError(404, 'share_not_found', 'Etkin paylaşım kodu bulunamadı.');
  return json({ ok: true, revoked: true, share_id: id });
}

// ---------- Sunucudan sunucuya: üyelik sorgusu (INTERNAL_API_KEY şart) ----------
// POST /api/internal/entitlement { user_id | id_user_id, app?, product_id? } -> { active, entitlements }
export const passInternalRoutes = {
  async entitlement(req, env) {
    const h = req.headers.get('authorization') || '';
    if (!env.INTERNAL_API_KEY || !h.startsWith('Bearer ') || !safeEqual(h.slice(7), env.INTERNAL_API_KEY)) throw new HttpError(401, 'unauthorized', 'Yetkisiz.');
    await ensurePassSchema(env);
    const b = await readJson(req);
    let userId = typeof b.user_id === 'string' ? b.user_id.trim().slice(0, 100) : '';
    if (!userId && typeof b.id_user_id === 'string' && b.id_user_id.trim()) {
      const link = await env.DB.prepare('SELECT user_id FROM id_links WHERE id_user_id = ?').bind(b.id_user_id.trim().slice(0, 100)).first();
      userId = link ? link.user_id : '\u0000';
    }
    if (!userId) throw new HttpError(400, 'invalid', 'user_id veya id_user_id gerekli.');
    const opts = {};
    if (typeof b.app === 'string' && b.app) opts.app = b.app;
    if (typeof b.product_id === 'string' && b.product_id) opts.productId = b.product_id;
    const entitlements = await activeEntitlements(env, userId, opts);
    return json({ active: entitlements.length > 0, entitlements });
  },
};
