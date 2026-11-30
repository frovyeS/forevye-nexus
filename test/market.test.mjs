import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, register, fund, sql, one, D } from './helpers.mjs';
import { refreshPrice } from '../src/lib/market.js';

const key = () => 'k' + crypto.randomUUID().replaceAll('-', '').slice(0, 20);
async function consistent(env) {
  const rows = await sql(env, `SELECT w.user_id, w.balance, COALESCE((SELECT SUM(amount) FROM ledger_entries e WHERE e.user_id = w.user_id), 0) AS s FROM wallets w`);
  for (const r of rows) assert.equal(r.balance, r.s, 'defter ile bakiye uyuşmuyor');
}
const setup = async (extra = {}) => {
  const env = makeEnv({ __GOLD: 4000, MARKET_INITIAL_PRICE_MICRO: '25000000', MARKET_VOLATILITY_BPS: '0', ...extra });
  const u = await register(env, 'm@example.com', 'miner_one');
  await fund(env, u.me.user.id, 500000); // 5.000 FN
  return { env, u };
};

test('fiyat: Kristal bağımsız oyun piyasasında 25 FN başlangıç fiyatıyla açılır', async () => {
  const { env, u } = await setup();
  const r = await u.cl.get('/api/market');
  assert.equal(r.status, 200);
  assert.equal(r.data.price_micro, 25000000);
  assert.equal(r.data.base_usd, undefined);
  assert.equal(r.data.gold_usd, undefined);
  assert.equal(r.data.buy_micro, 25125000);
  assert.equal(r.data.sell_micro, 24875000);
  assert.equal(r.data.tradable, true);
  assert.equal(r.data.source, 'Nexus piyasası: dış veri geçici olarak yok');
});

test('al/sat: atomik, defter tutarlı, spread uygulanır, ortalama maliyet', async () => {
  const { env, u } = await setup();
  const buy = await u.cl.post('/api/market/trade', { side: 'buy', qty: '100', idempotency_key: key() });
  assert.equal(buy.status, 201);
  assert.equal(buy.data.total, 251250);              // 100 * 25,125 = 2.512,50 FN
  assert.equal(buy.data.balance, 500000 - 251250);
  let m = (await u.cl.get('/api/market')).data;
  assert.equal(m.you.qty, 1000000);
  assert.equal(m.you.cost_minor, 251250);
  assert.equal(m.you.value_minor, 246875);            // net alış talebi makası 125 baz puana çıkarır
  assert.equal(m.you.pnl_minor, -4375);               // temel makas + alış baskısı

  const sell = await u.cl.post('/api/market/trade', { side: 'sell', qty: '40', idempotency_key: key() });
  assert.equal(sell.status, 201);
  assert.equal(sell.data.total, 98750); // alış baskısı sürerken dinamik satış kotasyonu
  m = (await u.cl.get('/api/market')).data;
  assert.equal(m.you.qty, 600000);
  assert.equal(m.you.cost_minor, 150750);             // maliyetin 40%'ı düştü
  await consistent(env);
  const types = (await sql(env, `SELECT type FROM ledger_entries WHERE type LIKE 'market_%' ORDER BY created_at`)).map((x) => x.type);
  assert.deepEqual(types, ['market_buy', 'market_sell']);
  assert.equal((await u.cl.get('/api/transactions?kind=market')).data.items.length, 2);
});

test('kristal alımı seçilen sanal karttan ödenebilir; cüzdan değişmez ve tekrar düşüm olmaz', async () => {
  const { env, u } = await setup();
  const card = (await u.cl.get('/api/cards')).data.cards[0];
  const topup = await u.cl.post(`/api/cards/${card.id}/fund`, { amount: '60.00', direction: 'load', idempotency_key: 'krs-card-topup-001' });
  assert.equal(topup.status, 201); assert.equal(topup.data.card_balance, 6000);
  const keyValue = key();
  const first = await u.cl.post('/api/market/trade', { side: 'buy', qty: '2', card_id: card.id, idempotency_key: keyValue });
  assert.equal(first.status, 201); assert.equal(first.data.total, 5025);
  assert.equal(first.data.payment_method, 'card'); assert.equal(first.data.card_balance, 975);
  assert.equal((await u.cl.get('/api/wallet')).data.balance, 494000, 'borsa alımı karttan düşünce cüzdan değişmemeli');
  const replay = await u.cl.post('/api/market/trade', { side: 'buy', qty: '2', card_id: card.id, idempotency_key: keyValue });
  assert.equal(replay.status, 200); assert.equal(replay.data.replayed, true);
  assert.equal((await u.cl.get(`/api/cards/${card.id}`)).data.balance, 975);
  const wrongSource = await u.cl.post('/api/market/trade', { side: 'buy', qty: '2', idempotency_key: keyValue });
  assert.equal(wrongSource.status, 409, 'aynı işlem anahtarı başka ödeme kaynağına taşınamaz');
  const entries = await sql(env, 'SELECT type, amount FROM card_ledger WHERE card_id = ? ORDER BY type', card.id);
  assert.deepEqual(entries.map((x) => [x.type, x.amount]), [['fund_in', 6000], ['payment', -5025]]);
  await consistent(env);
  await u.cl.post(`/api/cards/${card.id}/status`, { status: 'disabled' });
  const blocked = await u.cl.post('/api/market/trade', { side: 'buy', qty: '1', card_id: card.id, idempotency_key: key() });
  assert.equal(blocked.status, 400); assert.equal(blocked.data.error.code, 'card_disabled');
});

test('tutarla alım: harcanan FN, girilen tutarı aşmaz', async () => {
  const { env, u } = await setup();
  const r = await u.cl.post('/api/market/trade', { side: 'buy', amount: '50.00', idempotency_key: key() });
  assert.equal(r.status, 201);
  assert.ok(r.data.total <= 5000 && r.data.total >= 4999);
  await consistent(env);
});

test('yetersiz bakiye ve kristal', async () => {
  const { env, u } = await setup({ MARKET_MAX_TRADE_MINOR: '100000000' });
  const a = await u.cl.post('/api/market/trade', { side: 'buy', qty: '6000', idempotency_key: key() });
  assert.equal(a.status, 400); assert.equal(a.data.error.code, 'insufficient_funds');
  const s = await u.cl.post('/api/market/trade', { side: 'sell', qty: '1', idempotency_key: key() });
  assert.equal(s.status, 400); assert.equal(s.data.error.code, 'insufficient_crystal');
  await u.cl.post('/api/market/trade', { side: 'buy', qty: '10', idempotency_key: key() });
  const over = await u.cl.post('/api/market/trade', { side: 'sell', qty: '10.0001', idempotency_key: key() });
  assert.equal(over.data.error.code, 'insufficient_crystal');
  assert.equal((await u.cl.get('/api/wallet')).data.balance, 500000 - 25125, 'başarısız satış bakiyeyi değiştirmez');
  await consistent(env);
});

test('kristal dönüşümünde eski işlem limiti yok sayılır; tek işlem 89.000 FN üstüne çıkabilir', async () => {
  const { env, u } = await setup({ MARKET_MAX_TRADE_MINOR: '1' });
  await fund(env, u.me.user.id, 20000000); // 200.000 FN ek bakiye
  const meta = await u.cl.get('/api/market');
  assert.equal(meta.data.max_trade_minor, null, 'API sabit işlem limiti bildirmemeli');
  const r = await u.cl.post('/api/market/trade', { side: 'buy', qty: '6000', idempotency_key: key() });
  assert.equal(r.status, 201, '89.000 FN üzerindeki alış tek işlemde tamamlanmalı');
  assert.equal(r.data.total, 15075000);
  await consistent(env);
});

test('tekrar isteği ve geçersiz girişler', async () => {
  const { env, u } = await setup();
  const k = key();
  const a = await u.cl.post('/api/market/trade', { side: 'buy', qty: '2', idempotency_key: k });
  const b = await u.cl.post('/api/market/trade', { side: 'buy', qty: '2', idempotency_key: k });
  assert.equal(a.status, 201); assert.equal(b.status, 200); assert.equal(b.data.replayed, true); assert.equal(b.data.ref, a.data.ref);
  assert.equal((await sql(env, 'SELECT * FROM crystal_trades')).length, 1);
  for (const body of [{ side: 'x', qty: '1' }, { side: 'buy' }, { side: 'buy', qty: '1', amount: '1' }, { side: 'buy', qty: '-1' }, { side: 'buy', qty: '1.00001' }, { side: 'buy', qty: '0' }]) {
    assert.equal((await u.cl.post('/api/market/trade', { ...body, idempotency_key: key() })).status, 400, JSON.stringify(body));
  }
  await consistent(env);
});

test('fiyat: dış veri yoksa rastgele dalgalanma üretmez, son fiyatı korur', async () => {
  const { env, u } = await setup();
  const first = (await u.cl.get('/api/market')).data.price_micro;
  env.__NOW += 2 * 60 * 1000;
  const next = (await u.cl.get('/api/market')).data;
  assert.equal(first, 25000000);
  assert.equal(next.price_micro, first);
  assert.equal(next.move_bps, 0);
  assert.match(next.source, /veri geçici olarak yok/i);
});

test('altın referansı: ilk canlı fiyat 25 FN baz alınır; sonraki hareketler dinamik fiyat keşfiyle uygulanır', async () => {
  const { env } = await setup({ MARKET_GOLD_API_URL: 'https://mock.gold/prices', MARKET_MAX_STEP_BPS: '12' });
  const originalFetch = globalThis.fetch;
  let quarter = 10000, gram = 6000;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({
      meta: { yayin_sahibi: 'MockGold' },
      kurlar: { ALTIN: { satis: gram }, USD: { satis: 35 }, GUMUS: { satis: 75 } },
      ziynet_ve_diger: { 'Çeyrek (Yeni)': { satis: quarter } },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    const first = await refreshPrice(env);
    assert.equal(first.price_micro, 25000000, 'ilk veri 25 FN bazına sabitlenir');
    assert.match(first.source, /Çeyrek altın/i);
    quarter = 12000; gram = 7200; // referans altın %20 artıyor
    env.__NOW += 5 * 60 * 1000;
    const second = await refreshPrice(env);
    assert.ok(second.price_micro > first.price_micro, 'altın yükselişi fiyatı yukarı taşımalı');
    assert.ok(second.move_bps <= 3000, 'tek güncellemede %30 güvenlik adım sınırını aşmamalı');
    const baselineRows = await sql(env, `SELECT value FROM market_state WHERE key='gold_baseline'`);
    const baseline = JSON.parse(baselineRows[0]?.value || '{}');
    assert.equal(baseline.quarter, 10000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('BIST verileri fiyatı deterministik etkiler ve piyasa şokunda adım limiti genişler', async () => {
  const { env } = await setup({ MARKET_GOLD_API_URL: 'https://mock.gold/prices', MARKET_MAX_STEP_BPS: '100', MARKET_SHOCK_STEP_BPS: '500' });
  const originalFetch = globalThis.fetch;
  let spike = false;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('mock.gold')) return new Response(JSON.stringify({
        meta: { yayin_sahibi: 'MockGold' }, kurlar: { ALTIN: { satis: 6000 }, USD: { satis: 35 }, GUMUS: { satis: 75 } },
        ziynet_ve_diger: { 'Çeyrek (Yeni)': { satis: 10000 } },
      }), { status: 200 });
      const symbol = decodeURIComponent(String(url).split('/').pop().split('?')[0]);
      const move = spike ? (symbol === 'XU100.IS' ? 0.06 : symbol === 'XBANK.IS' ? 0.05 : 0.02) : 0.001;
      const close = [100, 100 * (1 + move)];
      const volume = [1000, spike ? 4000 : 1100];
      return new Response(JSON.stringify({ chart: { result: [{ indicators: { quote: [{ close, volume }] } }] } }), { status: 200 });
    };
    await refreshPrice(env); // ilk referans noktası 25 FN
    spike = true;
    env.__NOW += 5 * 60 * 1000;
    const moved = await refreshPrice(env);
    assert.ok(moved.move_bps > 100, 'BIST sert hareketi dinamik adım limitini aşan normal piyasa hareketi oluşturmalı');
    assert.ok(moved.move_bps <= 3000, 'şok hareketi %30 sınırını aşmamalı');
    assert.match(moved.source, /BIST100\/30/);
  } finally { globalThis.fetch = originalFetch; }
});

test('askıdaki hesap işlem yapamaz; borsa işlemleri ters kayıtla düzeltilemez', async () => {
  const { env, u } = await setup();
  const r = await u.cl.post('/api/market/trade', { side: 'buy', qty: '3', idempotency_key: key() });
  const { reverseRef } = await import('../src/lib/ledger.js');
  await assert.rejects(() => reverseRef(env, { originalRef: r.data.ref, actor: 'x' }), (e) => e.code === 'not_reversible');
  await env.DB.prepare(`UPDATE users SET status = 'suspended', suspended_until = NULL WHERE id = ?`).bind(u.me.user.id).run();
  const s = await u.cl.post('/api/market/trade', { side: 'buy', qty: '1', idempotency_key: key() });
  assert.ok([403, 409].includes(s.status), `askıda alım: ${s.status}`);
  await consistent(env);
});

test('son alıcılar ve günlük limit bilgisi', async () => {
  const { env, u } = await setup();
  const b = await register(env, 'b@example.com', 'bob_one');
  await u.cl.post('/api/transfers', { recipient: 'bob_one', amount: '10.00', idempotency_key: key() });
  const r = await u.cl.get('/api/transfers/recent');
  assert.deepEqual(r.data.recipients, ['bob_one']);
  assert.equal(r.data.daily_used, 1000);
  assert.equal(r.data.daily_left, r.data.daily_limit - 1000);
});


test('piyasa akışı: FN→KRS talebi fiyatı ve makası artırır; hacim ve endeks görünür', async () => {
  const { env, u } = await setup();
  const initial = (await u.cl.get('/api/market')).data;
  assert.equal(initial.spread_bps, 50);
  const bought = await u.cl.post('/api/market/trade', { side: 'buy', qty: '10', idempotency_key: key() });
  assert.equal(bought.status, 201);
  env.__NOW += 2 * 60 * 1000;
  const moved = (await u.cl.get('/api/market')).data;
  assert.ok(moved.price_micro > initial.price_micro, 'alış yönlü net talep fiyatı yukarı taşımalı');
  assert.ok(moved.spread_bps > moved.base_spread_bps, 'tek yönlü talep alış-satış makasını genişletmeli');
  assert.equal(moved.flow_stats.hour.trade_count, 1);
  assert.equal(moved.flow_stats.day.trade_count, 1);
  assert.equal(moved.flow_stats.hour.volume_minor, bought.data.total);
  assert.equal(moved.admin_index.last7_average, 50);
  assert.equal(moved.admin_index.long_term_average, 50);
});


test('KRS→FN satışı arz baskısı oluşturur ve fiyatı aşağı taşır', async () => {
  const { env, u } = await setup();
  await env.DB.prepare('UPDATE crystal_holdings SET qty = ?, cost_basis = ? WHERE user_id = ?')
    .bind(100000, 25125, u.me.user.id).run();
  const initial = (await u.cl.get('/api/market')).data;
  const sold = await u.cl.post('/api/market/trade', { side: 'sell', qty: '10', idempotency_key: key() });
  assert.equal(sold.status, 201);
  env.__NOW += 2 * 60 * 1000;
  const moved = (await u.cl.get('/api/market')).data;
  assert.ok(moved.price_micro < initial.price_micro, 'satış yönlü net arz fiyatı aşağı taşımalı');
  assert.ok(moved.spread_bps > moved.base_spread_bps, 'tek yönlü satış baskısı makası genişletmeli');
  assert.equal(moved.flow_stats.hour.trade_count, 1);
  assert.equal(moved.flow_stats.hour.sell_qty, 100000);
});

test('yönetici günlük puanı API: bir günde tek ortak kayıt ve endeks özeti', async () => {
  const { env } = await setup();
  const admin = await register(env, 'market-admin@example.com', 'market_admin');
  await env.DB.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(admin.me.user.id).run();
  const before = await admin.cl.get('/api/admin/market-sentiment');
  assert.equal(before.status, 200);
  assert.equal(before.data.submitted, false);
  assert.equal(before.data.last7_average, 50);
  const submitted = await admin.cl.post('/api/admin/market-sentiment', { score: 100 });
  assert.equal(submitted.status, 200);
  const after = await admin.cl.get('/api/admin/market-sentiment');
  assert.equal(after.data.today.score, 100);
  assert.equal(after.data.last7_average, 100);
  assert.equal(after.data.long_term_average, 100);
  assert.equal(after.data.effective_average, 100);
  assert.equal((await admin.cl.post('/api/admin/market-sentiment', { score: 50 })).status, 409);
});

test('yönetici endeksi: son 7 gün kısa vade, tüm kayıtlar uzun vade dengesini belirler', async () => {
  const { env, u } = await setup();
  const adminId = u.me.user.id;
  const baseDay = new Date(env.__NOW + 3 * 60 * 60 * 1000);
  for (let i = 10; i >= 1; i -= 1) {
    const day = new Date(baseDay.getTime() - i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await env.DB.prepare('INSERT INTO market_admin_sentiment (day, score, admin_id, created_at) VALUES (?,?,?,?)')
      .bind(day, i <= 6 ? 100 : 0, adminId, env.__NOW - i * 24 * 60 * 60 * 1000).run();
  }
  env.__NOW += 2 * 60 * 1000;
  const market = (await u.cl.get('/api/market')).data;
  assert.equal(market.admin_index.last7_average, 100);
  assert.equal(market.admin_index.long_term_average, 60);
  assert.equal(market.admin_index.effective_average, 88);
});

test('ilk kristal rozeti ve borsa geçmişi', async () => {
  const { env, u } = await setup();
  await u.cl.post('/api/market/trade', { side: 'buy', qty: '1', idempotency_key: key() });
  const v = await u.cl.get('/api/vault');
  assert.ok(v.data.badges.find((x) => x.key === 'first_crystal').earned_at);
  assert.equal((await u.cl.get('/api/market/trades')).data.items.length, 1);
  const h = await u.cl.get('/api/market/history?range=1d');
  assert.equal(h.status, 200); assert.ok(h.data.points.length >= 1);
  assert.equal((await u.cl.get('/api/market/history?range=zz')).status, 400);
});


test('kart QR çözümleme: yalnızca aktif sanal kart kodu oturumlu kullanıcıya döner', async () => {
  const { env, u } = await setup();
  const created = await u.cl.post('/api/cards', { display_name: 'QR Test Kartı' });
  assert.equal(created.status, 201);
  const token = created.data.card_token;
  const resolved = await u.cl.get(`/api/cards/resolve?token=${encodeURIComponent(token)}`);
  assert.equal(resolved.status, 200);
  assert.equal(resolved.data.card_token, token);
  assert.equal(resolved.data.display_name, 'QR Test Kartı');
  assert.equal(resolved.data.username, 'miner_one');
  const bad = await u.cl.get('/api/cards/resolve?token=NXC-INVALID');
  assert.equal(bad.status, 400);
  await u.cl.post(`/api/cards/${created.data.id}/status`, { status: 'disabled' });
  const disabled = await u.cl.get(`/api/cards/resolve?token=${encodeURIComponent(token)}`);
  assert.equal(disabled.status, 404);
});

test('kart sözleşmesi: zeminle kontrastı düşük ad rengi reddedilir (marka okunabilirliği)', async () => {
  const { validateDesign, defaultDesign } = await import('../shared/card-contract.js');
  assert.equal(validateDesign(defaultDesign()).ok, true);
  const bad = validateDesign({ ...defaultDesign(), nameStyle: { color: '#ECEEF5' } });   // açık zemin üstünde açık ad
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(' '), /kontrast/);
  // Sunucu da aynı kuralı uygular
  const { u } = await setup();
  const r = await u.cl.post('/api/cards', { display_name: 'Kontrast', design: { ...defaultDesign(), nameStyle: { color: '#ECEEF5' } } });
  assert.equal(r.status, 400); assert.equal(r.data.error.code, 'invalid_design');
});
