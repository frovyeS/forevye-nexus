import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import worker from '../src/worker.js';
import { makeEnv, register, fund, sql, one, D } from './helpers.mjs';

const PASS = 'https://pass.example/nexus-pass/';
const ORIGIN = 'https://pass.example';
const NEXUS = 'https://nexus.test';
const ticketOf = (url) => new URL(url).hash.replace(/^#t=/, '');

// Pass sitesi gibi davranır: çerez yok, Origin başlığı var, Bearer jeton.
async function asPass(env, method, path, { body, token, origin = ORIGIN } = {}) {
  const headers = { 'content-type': 'application/json', origin, 'cf-connecting-ip': '7.7.7.7' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(NEXUS + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, {});
  let data = null; try { data = await res.clone().json(); } catch { /* json değil */ }
  return { status: res.status, data, res };
}

async function setup(extra = {}) {
  const env = makeEnv({ PASS_URL: PASS, ...extra });
  const u = await register(env, 'p@example.com', 'pass_one');
  const uid = (await one(env, 'SELECT id FROM users WHERE username = ?', 'pass_one')).id;
  const t = env.__NOW;
  await env.DB.prepare(`INSERT INTO nxp_products (id, app, name, description, features_json, price, duration_sec, status, sort, created_at, updated_at) VALUES ('weather-premium-30','Mikro-Klima Hava','Premium · 30 gün','Hava premium','["Reklamsız","Gelişmiş tahmin"]',5000,${30 * 86400},'on',0,${t},${t})`).run();
  return { env, u, uid };
}
async function login(env, u) {
  const tk = await u.cl.post('/api/pass/ticket');
  assert.equal(tk.status, 200);
  const ex = await asPass(env, 'POST', '/api/pass/exchange', { body: { ticket: ticketOf(tk.data.url) } });
  assert.equal(ex.status, 200);
  return ex.data.token;
}

test('pass: bilet → jeton; bilet tek kullanımlık, adres PASS_URL#t=…', async () => {
  const { env, u } = await setup();
  const tk = await u.cl.post('/api/pass/ticket');
  assert.ok(tk.data.url.startsWith(PASS + '#t='));
  const t = ticketOf(tk.data.url);
  const a = await asPass(env, 'POST', '/api/pass/exchange', { body: { ticket: t } });
  assert.equal(a.status, 200); assert.ok(a.data.token);
  assert.equal(a.res.headers.get('access-control-allow-origin'), ORIGIN);
  const b = await asPass(env, 'POST', '/api/pass/exchange', { body: { ticket: t } });
  assert.equal(b.status, 400);
  assert.equal((await asPass(env, 'POST', '/api/pass/exchange', { body: { ticket: 'x'.repeat(30) } })).status, 400);
});

test('pass: oturumsuz bilet alınamaz; PASS_URL yoksa 503', async () => {
  const { env, u } = await setup();
  const anon = await asPass(env, 'POST', '/api/pass/ticket', {});
  assert.equal(anon.status, 403);   // CSRF başlığı yok
  const { env: e2, u: u2 } = await setup({ PASS_URL: '' });
  assert.equal((await u2.cl.post('/api/pass/ticket')).status, 503);
  void env; void u;
});

test('pass: CORS yalnızca PASS_URL kaynağına açık; preflight çalışır', async () => {
  const { env } = await setup();
  const ok = await worker.fetch(new Request(NEXUS + '/api/pass/purchase', { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' } }), env, {});
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('access-control-allow-origin'), ORIGIN);
  const bad = await worker.fetch(new Request(NEXUS + '/api/pass/purchase', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } }), env, {});
  assert.equal(bad.status, 403);
  const r = await asPass(env, 'GET', '/api/pass/products', { origin: 'https://evil.example', token: 'a'.repeat(43) });
  assert.equal(r.res.headers.get('access-control-allow-origin'), null);
});

test('pass: jeton yalnızca /api/pass/* için geçerli (para, profil, kart açılmaz); jetonsuz 401', async () => {
  const { env, u } = await setup();
  const tok = await login(env, u);
  assert.equal((await asPass(env, 'GET', '/api/pass/products')).status, 401);
  assert.equal((await asPass(env, 'GET', '/api/pass/products', { token: 'b'.repeat(43) })).status, 401);
  for (const p of ['/api/wallet', '/api/profile', '/api/cards', '/api/me']) assert.equal((await asPass(env, 'GET', p, { token: tok })).status, 401, p);
  assert.equal((await asPass(env, 'POST', '/api/transfers', { token: tok, body: {} })).status, 401);
});

test('pass: katalog, satın alma → bakiye düşer, üyelik açılır, defter ve geçmiş doğru', async () => {
  const { env, u, uid } = await setup();
  await fund(env, uid, 20000);
  const tok = await login(env, u);
  const list = await asPass(env, 'GET', '/api/pass/products', { token: tok });
  assert.equal(list.data.products.length, 1);
  assert.deepEqual(list.data.products[0], { id: 'weather-premium-30', app: 'Mikro-Klima Hava', name: 'Premium · 30 gün', price: 5000, dur: 30 * 86400, desc: 'Hava premium', features: ['Reklamsız', 'Gelişmiş tahmin'], status: 'on' });
  assert.equal((await asPass(env, 'GET', '/api/pass/product?id=weather-premium-30', { token: tok })).data.product.id, 'weather-premium-30');
  assert.equal((await asPass(env, 'GET', '/api/pass/product?id=yok-boyle-paket', { token: tok })).data.product, null);

  const r = await asPass(env, 'POST', '/api/pass/purchase', { token: tok, body: { pid: 'weather-premium-30', idem: 'idem_abcdefgh1234' } });
  assert.equal(r.status, 201);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.balance, 15000);
  assert.equal(r.data.entitlement.expires - r.data.entitlement.starts, 30 * 86400 * 1000);
  const led = await sql(env, "SELECT type, amount, tx_ref FROM ledger_entries WHERE user_id = ? AND type = 'purchase'", uid);
  assert.equal(led.length, 1); assert.equal(led[0].amount, -5000); assert.equal(led[0].tx_ref, r.data.purchase.id);

  const me = await asPass(env, 'GET', '/api/pass/me', { token: tok });
  assert.equal(me.data.balance, 15000);
  assert.equal(me.data.entitlements.length, 1);
  assert.equal(me.data.entitlements[0].status, 'active');
  assert.equal(me.data.entitlements[0].pid, 'weather-premium-30');
  assert.equal(me.data.entitlements[0].snap.price, 5000);
  const h = await asPass(env, 'GET', '/api/pass/purchases?page=0&size=5', { token: tok });
  assert.equal(h.data.items.length, 1); assert.equal(h.data.items[0].status, 'success'); assert.equal(h.data.more, false);
});

test('pass: aynı idem anahtarı tekrar gönderilince ikinci kez düşmez; başka pakete anahtar yeniden kullanılamaz', async () => {
  const { env, u, uid } = await setup();
  await fund(env, uid, 20000);
  const tok = await login(env, u);
  const body = { pid: 'weather-premium-30', idem: 'idem_replay0001' };
  const a = await asPass(env, 'POST', '/api/pass/purchase', { token: tok, body });
  const b = await asPass(env, 'POST', '/api/pass/purchase', { token: tok, body });
  assert.equal(b.status, 200); assert.equal(b.data.ok, true); assert.equal(b.data.replayed, true);
  assert.equal(b.data.purchase.id, a.data.purchase.id);
  assert.equal((await sql(env, "SELECT COUNT(*) AS c FROM ledger_entries WHERE type = 'purchase'"))[0].c, 1);
  const t = env.__NOW;
  await env.DB.prepare(`INSERT INTO nxp_products (id, app, name, price, duration_sec, created_at, updated_at) VALUES ('other-pack','Diğer','Paket',100,86400,${t},${t})`).run();
  assert.equal((await asPass(env, 'POST', '/api/pass/purchase', { token: tok, body: { pid: 'other-pack', idem: 'idem_replay0001' } })).status, 409);
});

test('pass: çift üyelik engellenir (already_active); süre dolunca yeniden alınabilir', async () => {
  const { env, u, uid } = await setup();
  await fund(env, uid, 30000);
  const tok = await login(env, u);
  assert.equal((await asPass(env, 'POST', '/api/pass/purchase', { token: tok, body: { pid: 'weather-premium-30', idem: 'idem_first00001' } })).data.ok, true);
  const dup = await asPass(env, 'POST', '/api/pass/purchase', { token: tok, body: { pid: 'weather-premium-30', idem: 'idem_second0002' } });
  assert.equal(dup.status, 200); assert.equal(dup.data.ok, false); assert.equal(dup.data.code, 'already_active');
  assert.equal((await sql(env, "SELECT COUNT(*) AS c FROM ledger_entries WHERE type = 'purchase'"))[0].c, 1);
  env.__NOW += 31 * D;
  const tok2 = await login(env, u);
  const again = await asPass(env, 'POST', '/api/pass/purchase', { token: tok2, body: { pid: 'weather-premium-30', idem: 'idem_third00003' } });
  assert.equal(again.data.ok, true);
  const me = await asPass(env, 'GET', '/api/pass/me', { token: tok2 });
  assert.deepEqual(me.data.entitlements.map((e) => e.status).sort(), ['active', 'expired']);
});

test('pass: yetersiz bakiye → ok:false/insufficient, bakiye değişmez; kapalı paket → unavailable', async () => {
  const { env, u, uid } = await setup();
  await fund(env, uid, 1200);
  const tok = await login(env, u);
  const r = await asPass(env, 'POST', '/api/pass/purchase', { token: tok, body: { pid: 'weather-premium-30', idem: 'idem_poor00001' } });
  assert.equal(r.status, 200); assert.equal(r.data.ok, false); assert.equal(r.data.code, 'insufficient');
  assert.equal(r.data.balance, 1200); assert.equal(r.data.missing, 3800);
  assert.equal((await sql(env, 'SELECT COUNT(*) AS c FROM nxp_purchases'))[0].c, 0);
  await env.DB.prepare("UPDATE nxp_products SET status = 'off'").run();
  const off = await asPass(env, 'POST', '/api/pass/purchase', { token: tok, body: { pid: 'weather-premium-30', idem: 'idem_off000001' } });
  assert.equal(off.data.code, 'unavailable');
  assert.equal((await asPass(env, 'GET', '/api/pass/products', { token: tok })).data.products.length, 0);
});

test('pass: istemci fiyat/süre dayatamaz; geçersiz anahtar ve paket kimliği reddedilir', async () => {
  const { env, u, uid } = await setup();
  await fund(env, uid, 20000);
  const tok = await login(env, u);
  const r = await asPass(env, 'POST', '/api/pass/purchase', { token: tok, body: { pid: 'weather-premium-30', idem: 'idem_cheat0001', price: 1, dur: 99999999 } });
  assert.equal(r.data.balance, 15000);
  assert.equal(r.data.purchase.dur, 30 * 86400);
  assert.equal((await asPass(env, 'POST', '/api/pass/purchase', { token: tok, body: { pid: 'weather-premium-30', idem: 'kisa' } })).status, 400);
  assert.equal((await asPass(env, 'POST', '/api/pass/purchase', { token: tok, body: { pid: "x'; DROP TABLE users;--", idem: 'idem_inject001' } })).status, 400);
});

test('pass: askıdaki hesap satın alamaz', async () => {
  const { env, u, uid } = await setup();
  await fund(env, uid, 20000);
  const tok = await login(env, u);
  await env.DB.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").bind(uid).run();
  const r = await asPass(env, 'POST', '/api/pass/purchase', { token: tok, body: { pid: 'weather-premium-30', idem: 'idem_susp00001' } });
  assert.equal(r.status, 403);
  assert.equal((await sql(env, "SELECT COUNT(*) AS c FROM ledger_entries WHERE type = 'purchase'"))[0].c, 0);
});

test('pass: jeton süresi kayar ve 8 saatte kesin biter', async () => {
  const { env, u } = await setup();
  const tok = await login(env, u);
  env.__NOW += 20 * 60 * 1000;
  assert.equal((await asPass(env, 'GET', '/api/pass/me', { token: tok })).status, 200);
  env.__NOW += 20 * 60 * 1000;   // son kullanımdan 20 dk: kaydığı için hâlâ geçerli
  assert.equal((await asPass(env, 'GET', '/api/pass/me', { token: tok })).status, 200);
  env.__NOW += 9 * 3600 * 1000;
  assert.equal((await asPass(env, 'GET', '/api/pass/me', { token: tok })).status, 401);
});

test('pass: internal/entitlement — anahtar şart; user_id ve id_user_id ile sorgulanır; iade üyeliği kapatır', async () => {
  const { env, u, uid } = await setup();
  await fund(env, uid, 20000);
  const tok = await login(env, u);
  const buy = await asPass(env, 'POST', '/api/pass/purchase', { token: tok, body: { pid: 'weather-premium-30', idem: 'idem_ent000001' } });
  const call = (body, key = 'internal-test-key') => asPass(env, 'POST', '/api/internal/entitlement', { body, token: key });
  assert.equal((await call({ user_id: uid }, 'yanlis-anahtar-yanlis')).status, 401);
  const q = await call({ user_id: uid });
  assert.equal(q.data.active, true);
  assert.equal(q.data.entitlements[0].product_id, 'weather-premium-30');
  assert.equal((await call({ user_id: uid, app: 'Mikro-Klima Hava', product_id: 'weather-premium-30' })).data.active, true);
  assert.equal((await call({ user_id: uid, app: 'Başka Uygulama' })).data.active, false);
  await env.DB.prepare("INSERT INTO id_links (user_id, id_user_id, linked_at) VALUES (?, 'id-user-42', 1)").bind(uid).run();
  assert.equal((await call({ id_user_id: 'id-user-42' })).data.active, true);
  assert.equal((await call({ user_id: 'bilinmeyen-kullanici-id' })).data.active, false);
  assert.equal((await call({})).status, 400);

  // İade (yönetici ters kaydı / internal refund) üyeliği hemen kapatır.
  const rf = await asPass(env, 'POST', '/api/internal/refund', { body: { ref: buy.data.purchase.id }, token: 'internal-test-key' });
  assert.equal(rf.status, 201);
  assert.equal((await call({ user_id: uid })).data.active, false);
  const me = await asPass(env, 'GET', '/api/pass/me', { token: tok });
  assert.equal(me.data.entitlements[0].status, 'cancelled');
  assert.equal(me.data.balance, 20000);
  assert.equal((await asPass(env, 'GET', '/api/pass/purchases', { token: tok })).data.items[0].status, 'cancelled');
  // iadeden sonra yeniden alınabilir
  assert.equal((await asPass(env, 'POST', '/api/pass/purchase', { token: tok, body: { pid: 'weather-premium-30', idem: 'idem_ent000002' } })).data.ok, true);
});

test('pass yönetici: katalog yalnızca süper yönetici tarafından değiştirilir; denetim kaydı düşer', async () => {
  const { env, u, uid } = await setup();
  const body = { id: 'store-premium-7', app: 'Mağaza', name: 'Premium · 7 gün', price: '12.50', duration_days: 7, features: ['Öncelikli destek'], reason: 'yeni paket' };
  assert.equal((await u.cl.post('/api/admin/pass/products', body)).status, 403);
  await env.DB.prepare("UPDATE users SET role = 'superadmin' WHERE id = ?").bind(uid).run();
  const r = await u.cl.post('/api/admin/pass/products', body);
  assert.equal(r.status, 200);
  assert.equal(r.data.product.price, 1250); assert.equal(r.data.product.dur, 7 * 86400);
  assert.equal((await u.cl.post('/api/admin/pass/products', { ...body, price: '-1' })).status, 400);
  assert.equal((await u.cl.post('/api/admin/pass/products', { ...body, id: 'Kötü Kimlik' })).status, 400);
  assert.equal((await u.cl.get('/api/admin/pass/products')).data.products.length, 2);
  assert.equal((await sql(env, "SELECT COUNT(*) AS c FROM admin_audit WHERE action = 'pass.product.upsert'"))[0].c, 1);
});

test('pass: migration uygulanmamış D1\'de tablolar kendiliğinden kurulur (500 vermez)', async () => {
  const { env, u } = await setup();
  for (const t of ['nxp_tokens', 'nxp_tickets', 'nxp_purchases', 'nxp_products']) env.DB.raw.exec(`DROP TABLE ${t}`);
  const tk = await u.cl.post('/api/pass/ticket');
  assert.equal(tk.status, 200);
  const ex = await asPass(env, 'POST', '/api/pass/exchange', { body: { ticket: ticketOf(tk.data.url) } });
  assert.equal(ex.status, 200);
  assert.equal((await asPass(env, 'GET', '/api/pass/products', { token: ex.data.token })).status, 200);
});

test('pass: /api/pass/mine (banka içi Üyelikler ekranı) — oturumla çalışır, Pass jetonuyla veya oturumsuz açılmaz, iade "cancelled" görünür', async () => {
  const { env, u, uid } = await setup();
  await fund(env, uid, 20000);
  // Boş liste: 500 değil 200 ve boş dizi
  const empty = await u.cl.get('/api/pass/mine');
  assert.equal(empty.status, 200); assert.deepEqual(empty.data.entitlements, []);
  const tok = await login(env, u);
  const buy = await asPass(env, 'POST', '/api/pass/purchase', { token: tok, body: { pid: 'weather-premium-30', idem: 'idem_mine00001' } });
  assert.equal(buy.data.ok, true);
  const a = await u.cl.get('/api/pass/mine');
  assert.equal(a.status, 200); assert.equal(a.data.entitlements.length, 1);
  assert.equal(a.data.entitlements[0].status, 'active');
  assert.equal(a.data.entitlements[0].product.app, 'Mikro-Klima Hava');
  // Pass Bearer jetonu Nexus oturum ucunu açamaz; oturumsuz çağrı 401
  assert.equal((await asPass(env, 'GET', '/api/pass/mine', { token: tok })).status, 401);
  assert.equal((await worker.fetch(new Request(NEXUS + '/api/pass/mine', { headers: { 'x-nx-csrf': '1' } }), env, {})).status, 401);
  // İade sonrası aynı kaynaktan "cancelled"
  const rf = await asPass(env, 'POST', '/api/internal/refund', { body: { ref: buy.data.purchase.id }, token: 'internal-test-key' });
  assert.equal(rf.status, 201);
  assert.equal((await u.cl.get('/api/pass/mine')).data.entitlements[0].status, 'cancelled');
});


const hmac = (secret, ts, raw) => createHmac('sha256', secret).update(ts + '.' + raw).digest('hex');
async function asIdBridge(env, idUserId, email, path, payload = {}, { secret = env.GIFTCARD_API_SECRET, timestamp = String(env.__NOW), signature } = {}) {
  const raw = JSON.stringify({ ...payload, id_user_id: idUserId, email, email_verified: true });
  const ts = timestamp;
  const sig = signature || hmac(secret, ts, raw);
  const res = await worker.fetch(new Request(NEXUS + path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-nx-timestamp': ts, 'x-nx-signature': sig }, body: raw
  }), env, {});
  return { status: res.status, data: await res.json() };
}

async function linkId(env, userId, email, suffix) {
  const idUserId = 'usr_' + suffix.repeat(16).slice(0, 16);
  await env.DB.prepare('INSERT INTO id_links(user_id,id_user_id,linked_at) VALUES(?,?,?)').bind(userId, idUserId, env.__NOW).run();
  return idUserId;
}

test('FOREVYE ID -> Nexus Pass signed bridge: kimlik link üzerinden çözülür; katalog ve state sunucudan gelir', async () => {
  const secret = 'shared-id-nexus-pass-secret-32chars';
  const { env, u, uid } = await setup({ GIFTCARD_API_SECRET: secret });
  const idUserId = await linkId(env, uid, 'p@example.com', 'a');
  await fund(env, uid, 9000);
  const bad = await asIdBridge(env, idUserId, 'p@example.com', '/api/ext/pass/state', {}, { signature: '0'.repeat(64) });
  assert.equal(bad.status, 401, 'imza olmadan ID verisi okunamaz');
  const state = await asIdBridge(env, idUserId, 'p@example.com', '/api/ext/pass/state');
  assert.equal(state.status, 200); assert.equal(state.data.ok, true);
  assert.equal(state.data.balance, 9000); assert.equal(state.data.identity.id_user_id, idUserId);
  assert.deepEqual(state.data.entitlements, []);
  const catalog = await asIdBridge(env, idUserId, 'p@example.com', '/api/ext/pass/catalog');
  assert.equal(catalog.status, 200); assert.equal(catalog.data.products[0].price, 5000);
  const noLink = await asIdBridge(env, 'usr_' + 'b'.repeat(16), 'unlinked@example.com', '/api/ext/pass/state');
  assert.equal(noLink.status, 409, 'bilinmeyen ID banka hesabı olarak varsayılamaz');
  void u;
});

test('ID köprüsünden satın alma: fiyat yalnızca sunucu kataloğundan, aynı anahtar tekrarında tek tahsilat', async () => {
  const secret = 'shared-id-nexus-pass-secret-32chars';
  const { env, uid } = await setup({ GIFTCARD_API_SECRET: secret });
  const idUserId = await linkId(env, uid, 'p@example.com', 'c');
  await fund(env, uid, 9000);
  const body = { pid: 'weather-premium-30', idem: 'id_purchase_123456', price: 1, duration_sec: 999999,
    user_id: 'attacker-controlled-user' };
  const first = await asIdBridge(env, idUserId, 'p@example.com', '/api/ext/pass/purchase', body);
  assert.equal(first.status, 201); assert.equal(first.data.ok, true); assert.equal(first.data.purchase.price, 5000);
  assert.equal(first.data.entitlement.expires - first.data.entitlement.starts, 30 * D);
  assert.equal((await one(env, 'SELECT balance FROM wallets WHERE user_id=?', uid)).balance, 4000);
  const repeat = await asIdBridge(env, idUserId, 'p@example.com', '/api/ext/pass/purchase', body);
  assert.equal(repeat.status, 200); assert.equal(repeat.data.replayed, true);
  assert.equal(repeat.data.purchase.id, first.data.purchase.id);
  assert.equal((await one(env, "SELECT COUNT(*) AS n FROM ledger_entries WHERE user_id=? AND type='purchase'", uid)).n, 1);
  const insufficient = await asIdBridge(env, idUserId, 'p@example.com', '/api/ext/pass/purchase', { pid: 'weather-premium-30', idem: 'id_purchase_654321' });
  assert.equal(insufficient.status, 200); assert.equal(insufficient.data.code, 'already_active');
});

test('paylaşım kodu: tek kullanımlıktan 10 hak sınırına kadar, tekrar güvenli; iade tüm paylaşımları kapatır', async () => {
  const secret = 'shared-id-nexus-pass-secret-32chars';
  const { env, u, uid } = await setup({ GIFTCARD_API_SECRET: secret });
  const ownerId = await linkId(env, uid, 'p@example.com', 'd');
  await fund(env, uid, 9000);
  const token = await login(env, u);
  const buy = await asPass(env, 'POST', '/api/pass/purchase', { token, body: { pid: 'weather-premium-30', idem: 'share_source_1234' } });
  assert.equal(buy.data.ok, true);
  const createPayload = { purchase_id: buy.data.purchase.id, request_key: 'share_request_123456', max_uses: 2, expires_in_hours: 12 };
  const create = await asIdBridge(env, ownerId, 'p@example.com', '/api/ext/pass/share/create', createPayload);
  assert.equal(create.status, 200); assert.equal(create.data.ok, true); assert.match(create.data.code, /^NXP-[A-F0-9]{32}$/);
  assert.equal(create.data.max_uses, 2); assert.equal(create.data.uses, 0);
  env.__NOW += 60 * 1000; // aynı idempotency anahtarı zaman ilerleyince de aynı kodu/son tarihi döndürmeli
  const repeatCreate = await asIdBridge(env, ownerId, 'p@example.com', '/api/ext/pass/share/create', createPayload);
  assert.equal(repeatCreate.data.code, create.data.code, 'istek tekrarı aynı kodu döndürür');
  assert.equal(repeatCreate.data.replayed, true);
  const recipient = await register(env, 'recipient@example.com', 'recipient_user');
  const recipientUid = (await one(env, 'SELECT id FROM users WHERE username=?', 'recipient_user')).id;
  const recipientId = await linkId(env, recipientUid, 'recipient@example.com', 'e');
  const redeemBody = { code: create.data.code };
  const redeem = await asIdBridge(env, recipientId, 'recipient@example.com', '/api/ext/pass/share/redeem', redeemBody);
  assert.equal(redeem.status, 200); assert.equal(redeem.data.ok, true); assert.equal(redeem.data.replayed, false);
  const redeemRepeat = await asIdBridge(env, recipientId, 'recipient@example.com', '/api/ext/pass/share/redeem', redeemBody);
  assert.equal(redeemRepeat.status, 200); assert.equal(redeemRepeat.data.replayed, true);
  assert.equal((await one(env, 'SELECT uses FROM nxp_share_codes WHERE id=?', create.data.share_id)).uses, 1);
  const recipient2 = await register(env, 'recipient2@example.com', 'recipient_two');
  const recipient2Uid = (await one(env, 'SELECT id FROM users WHERE username=?', 'recipient_two')).id;
  const recipient2Id = await linkId(env, recipient2Uid, 'recipient2@example.com', 'f');
  const second = await asIdBridge(env, recipient2Id, 'recipient2@example.com', '/api/ext/pass/share/redeem', redeemBody);
  assert.equal(second.status, 200); assert.equal(second.data.ok, true);
  const third = await register(env, 'recipient3@example.com', 'recipient_three');
  const recipient3Uid = (await one(env, 'SELECT id FROM users WHERE username=?', 'recipient_three')).id;
  const recipient3Id = await linkId(env, recipient3Uid, 'recipient3@example.com', '1');
  const exhausted = await asIdBridge(env, recipient3Id, 'recipient3@example.com', '/api/ext/pass/share/redeem', redeemBody);
  assert.equal(exhausted.status, 409); assert.equal(exhausted.data.error.code, 'share_exhausted');
  const active = await asIdBridge(env, recipientId, 'recipient@example.com', '/api/ext/pass/state');
  assert.equal(active.data.entitlements.some(e => e.source === 'shared' && e.pid === 'weather-premium-30'), true);
  const refund = await asPass(env, 'POST', '/api/internal/refund', { token: 'internal-test-key', body: { ref: buy.data.purchase.id } });
  assert.equal(refund.status, 201);
  const closed = await asIdBridge(env, recipientId, 'recipient@example.com', '/api/ext/pass/state');
  assert.equal(closed.data.entitlements.some(e => e.source === 'shared' && e.status === 'active'), false, 'kaynak satın alma iade edilince paylaşılan hak iptal durumuna geçer');
  void recipient; void recipient2; void third;
});

test('paylaşım kodu süre ve iptal sınırı: süresi dolan / iptal edilen kod yeni hak vermez', async () => {
  const secret = 'shared-id-nexus-pass-secret-32chars';
  const { env, u, uid } = await setup({ GIFTCARD_API_SECRET: secret });
  const ownerId = await linkId(env, uid, 'p@example.com', '2');
  await fund(env, uid, 9000);
  const token = await login(env, u);
  const buy = await asPass(env, 'POST', '/api/pass/purchase', { token, body: { pid: 'weather-premium-30', idem: 'share_expire_12345' } });
  const create = await asIdBridge(env, ownerId, 'p@example.com', '/api/ext/pass/share/create', {
    purchase_id: buy.data.purchase.id, request_key: 'share_expire_key_123456', max_uses: 1, expires_in_hours: 1
  });
  assert.equal(create.status, 200);
  const revoke = await asIdBridge(env, ownerId, 'p@example.com', '/api/ext/pass/share/revoke', { share_id: create.data.share_id });
  assert.equal(revoke.status, 200); assert.equal(revoke.data.revoked, true);
  const other = await register(env, 'expired-recipient@example.com', 'expired_recipient');
  const otherUid = (await one(env, 'SELECT id FROM users WHERE username=?', 'expired_recipient')).id;
  const otherId = await linkId(env, otherUid, 'expired-recipient@example.com', '3');
  const denied = await asIdBridge(env, otherId, 'expired-recipient@example.com', '/api/ext/pass/share/redeem', { code: create.data.code });
  assert.equal(denied.status, 410); assert.equal(denied.data.error.code, 'share_revoked');
  env.__NOW += 2 * 3600 * 1000;
  const expiredCreate = await asIdBridge(env, ownerId, 'p@example.com', '/api/ext/pass/share/create', {
    purchase_id: buy.data.purchase.id, request_key: 'share_expire_key_654321', max_uses: 1, expires_in_hours: 1
  });
  assert.equal(expiredCreate.status, 200);
  env.__NOW += 2 * 3600 * 1000;
  const expired = await asIdBridge(env, otherId, 'expired-recipient@example.com', '/api/ext/pass/share/redeem', { code: expiredCreate.data.code });
  assert.equal(expired.status, 410); assert.equal(expired.data.error.code, 'share_expired');
  void other;
});

test('paylaşım kodu: eşzamanlı bozdurma azami kullanım hakkını aşamaz', async () => {
  const secret = 'shared-id-nexus-pass-secret-32chars';
  const { env, u, uid } = await setup({ GIFTCARD_API_SECRET: secret });
  const ownerId = await linkId(env, uid, 'p@example.com', '9');
  await fund(env, uid, 9000);
  const token = await login(env, u);
  const buy = await asPass(env, 'POST', '/api/pass/purchase', { token, body: { pid: 'weather-premium-30', idem: 'share_race_purchase_123' } });
  const created = await asIdBridge(env, ownerId, 'p@example.com', '/api/ext/pass/share/create', {
    purchase_id: buy.data.purchase.id, request_key: 'share_race_key_123456', max_uses: 1, expires_in_hours: 24
  });
  assert.equal(created.status, 200);
  const recipients = [];
  for (let i = 1; i <= 2; i++) {
    const username = 'race_recipient_' + i;
    const email = `race${i}@example.com`;
    await register(env, email, username);
    const userId = (await one(env, 'SELECT id FROM users WHERE username=?', username)).id;
    recipients.push({ id: await linkId(env, userId, email, String(i)) , email });
  }
  const results = await Promise.all(recipients.map(r => asIdBridge(env, r.id, r.email, '/api/ext/pass/share/redeem', { code: created.data.code })));
  assert.equal(results.filter(r => r.status === 200 && r.data.ok).length, 1);
  assert.equal(results.filter(r => r.status === 409 && r.data.error.code === 'share_exhausted').length, 1);
  assert.equal((await one(env, 'SELECT uses FROM nxp_share_codes WHERE id=?', created.data.share_id)).uses, 1);
  assert.equal((await one(env, 'SELECT COUNT(*) AS n FROM nxp_share_redemptions WHERE code_id=?', created.data.share_id)).n, 1);
});
