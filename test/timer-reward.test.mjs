import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { makeEnv, register, one } from './helpers.mjs';
import { hmacHex } from '../src/lib/crypto.js';

const SECRET = 'shared-nexus-giftcard-secret-for-tests';
const ID_UID = 'usr_0123456789abcdef';
const EMAIL = 'timer.reward@example.com';

async function signedCall(env, path, body, { secret = SECRET, timestamp = env.__NOW } = {}) {
  const raw = JSON.stringify(body);
  const ts = String(timestamp);
  const signature = await hmacHex(secret, `${ts}.${raw}`);
  const res = await worker.fetch(new Request(`https://nexus.test${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-nx-timestamp': ts,
      'x-nx-signature': signature,
    },
    body: raw,
  }), env, {});
  return { status: res.status, data: await res.json() };
}

async function bankWithLinkedId() {
  const env = makeEnv({ GIFTCARD_API_SECRET: SECRET });
  const { me } = await register(env, EMAIL, 'timer_reward');
  await env.DB.prepare('UPDATE crystal_holdings SET qty=0,cost_basis=0 WHERE user_id=?').bind(me.user.id).run();
  await env.DB.prepare('INSERT INTO id_links(user_id,id_user_id,linked_at) VALUES(?,?,?)')
    .bind(me.user.id, ID_UID, env.__NOW).run();
  return { env, userId: me.user.id };
}

test('timer reward: FOREVYE ID finds existing Nexus bank account and reads live crystal balance', async () => {
  const { env, userId } = await bankWithLinkedId();
  await env.DB.prepare('UPDATE crystal_holdings SET qty=?,cost_basis=?,updated_at=? WHERE user_id=?')
    .bind(123456, 777, env.__NOW, userId).run();
  const r = await signedCall(env, '/api/ext/timer-reward/account', {
    id_user_id: ID_UID, email: EMAIL, email_verified: true,
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.crystals, 12.3456);
  assert.equal(r.data.qty, 123456);
});

test('timer reward: verified matching email auto-links legacy bank account without user action', async () => {
  const { env, userId } = await bankWithLinkedId();
  await env.DB.prepare('DELETE FROM id_links WHERE user_id=?').bind(userId).run();
  const r = await signedCall(env, '/api/ext/timer-reward/account', {
    id_user_id: ID_UID, email: EMAIL, email_verified: true,
  });
  assert.equal(r.status, 200);
  const link = await one(env, 'SELECT user_id,id_user_id FROM id_links WHERE id_user_id=?', ID_UID);
  assert.deepEqual(link, { user_id: userId, id_user_id: ID_UID });
});

test('timer reward: daily credit goes directly to bank crystal_holdings once; retries never double-credit', async () => {
  const { env, userId } = await bankWithLinkedId();
  const body = {
    id_user_id: ID_UID, email: EMAIL, email_verified: true,
    source: 'zamanlayici_daily', day: '2026-11-20', qty: 400000,
    ref: 'timer_0123456789abcdef0123456789abcdef0123_20261120',
  };
  const first = await signedCall(env, '/api/ext/timer-reward/credit', body);
  assert.equal(first.status, 200);
  assert.equal(first.data.credited, true);
  assert.equal(first.data.crystals, 40);
  const second = await signedCall(env, '/api/ext/timer-reward/credit', body);
  assert.equal(second.status, 200);
  assert.equal(second.data.replayed, true);
  const holding = await one(env, 'SELECT qty,cost_basis FROM crystal_holdings WHERE user_id=?', userId);
  assert.deepEqual(holding, { qty: 400000, cost_basis: 0 });
  const claims = await one(env, 'SELECT COUNT(*) AS n FROM crystal_reward_credits WHERE id_user_id=?', ID_UID);
  assert.equal(claims.n, 1);
});

test('timer reward: rejects bad signature, unverified identity, malformed amount and a second daily claim', async () => {
  const { env } = await bankWithLinkedId();
  const base = { id_user_id: ID_UID, email: EMAIL, email_verified: true };
  const badSig = await signedCall(env, '/api/ext/timer-reward/account', base, { secret: 'wrong-secret-value-with-enough-length' });
  assert.equal(badSig.status, 401);
  const unverified = await signedCall(env, '/api/ext/timer-reward/account', { ...base, email_verified: false });
  assert.equal(unverified.status, 400);
  const invalidQty = await signedCall(env, '/api/ext/timer-reward/credit', {
    ...base, source: 'zamanlayici_daily', day: '2026-11-20', qty: 400001,
    ref: 'timer_0123456789abcdef0123456789abcdef0123_20261120',
  });
  assert.equal(invalidQty.status, 400);
  const body = {
    ...base, source: 'zamanlayici_daily', day: '2026-11-20', qty: 100000,
    ref: 'timer_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_20261120',
  };
  assert.equal((await signedCall(env, '/api/ext/timer-reward/credit', body)).status, 200);
  const conflicting = await signedCall(env, '/api/ext/timer-reward/credit', {
    ...body, qty: 200000, ref: 'timer_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb_20261120',
  });
  assert.equal(conflicting.status, 409);
});

test('Mikro-Klima kristal transferi: HMAC doğrulanır, 10.000 birim = 1 kristal, aynı referans ikinci kez yatmaz', async () => {
  const { env, userId } = await bankWithLinkedId();
  const body = {
    id_user_id: ID_UID, email: EMAIL, email_verified: true,
    source: 'mikroklima_wallet', qty: 250000,
    ref: 'mkx_0123456789abcdef_transfer-1234567890',
  };
  const first = await signedCall(env, '/api/ext/crystal/deposit', body);
  assert.equal(first.status, 200);
  assert.equal(first.data.credited, true);
  assert.equal(first.data.crystals, 25);
  assert.equal(first.data.qty, 250000);

  const retry = await signedCall(env, '/api/ext/crystal/deposit', body);
  assert.equal(retry.status, 200);
  assert.equal(retry.data.replayed, true);
  assert.equal(retry.data.crystals, 25);

  const holding = await one(env, 'SELECT qty,cost_basis FROM crystal_holdings WHERE user_id=?', userId);
  assert.deepEqual(holding, { qty: 250000, cost_basis: 0 });
  const deposits = await one(env, 'SELECT COUNT(*) AS n FROM crystal_external_deposits WHERE id_user_id=?', ID_UID);
  assert.equal(deposits.n, 1);

  const conflict = await signedCall(env, '/api/ext/crystal/deposit', { ...body, qty: 260000 });
  assert.equal(conflict.status, 409);
  const badSignature = await signedCall(env, '/api/ext/crystal/deposit', body, { secret: 'wrong-secret-value-with-enough-length' });
  assert.equal(badSignature.status, 401);
});

test('Mikro-Klima kristal transferi: eşleşmeyen banka hesabına yatırma reddedilir', async () => {
  const { env } = await bankWithLinkedId();
  await env.DB.prepare('DELETE FROM id_links WHERE id_user_id=?').bind(ID_UID).run();
  await env.DB.prepare('UPDATE users SET email=? WHERE email=?').bind('different@example.com', EMAIL).run();
  const r = await signedCall(env, '/api/ext/crystal/deposit', {
    id_user_id: ID_UID, email: EMAIL, email_verified: true,
    source: 'mikroklima_wallet', qty: 10000,
    ref: 'mkx_0123456789abcdef_transfer-abcdefghijkl',
  });
  assert.equal(r.status, 409);
  assert.equal(r.data.error.code, 'bank_account_not_found');
});

test('Nexus Pass crystal spend: Bank ledger is charged once and retries cannot double-spend', async () => {
  const { env, userId } = await bankWithLinkedId();
  await env.DB.prepare('UPDATE crystal_holdings SET qty=?,cost_basis=?,updated_at=? WHERE user_id=?')
    .bind(500000, 250, env.__NOW, userId).run();
  const body = {
    id_user_id: ID_UID, email: EMAIL, email_verified: true,
    source: 'nexus_pass_subscription', qty: 125000,
    ref: 'nps_0123456789abcdef_sub_testidem123456',
  };
  const first = await signedCall(env, '/api/ext/crystal/spend', body);
  assert.equal(first.status, 200);
  assert.equal(first.data.ok, true);
  assert.equal(first.data.charged, true);
  assert.equal(first.data.crystals, 37.5);
  const again = await signedCall(env, '/api/ext/crystal/spend', body);
  assert.equal(again.status, 200);
  assert.equal(again.data.replayed, true);
  assert.equal(again.data.crystals, 37.5);
  const holding = await one(env, 'SELECT qty FROM crystal_holdings WHERE user_id=?', userId);
  assert.deepEqual(holding, { qty: 375000 });
  const spends = await one(env, 'SELECT COUNT(*) AS n FROM crystal_external_spends WHERE id_user_id=?', ID_UID);
  assert.equal(spends.n, 1);
});

test('Nexus Pass crystal spend: insufficient balance and reused/conflicting references are rejected', async () => {
  const { env, userId } = await bankWithLinkedId();
  await env.DB.prepare('UPDATE crystal_holdings SET qty=?,cost_basis=0,updated_at=? WHERE user_id=?')
    .bind(100000, env.__NOW, userId).run();
  const body = {
    id_user_id: ID_UID, email: EMAIL, email_verified: true,
    source: 'nexus_pass_pack', qty: 150000,
    ref: 'nps_0123456789abcdef_pack_testidem123456',
  };
  const poor = await signedCall(env, '/api/ext/crystal/spend', body);
  assert.equal(poor.status, 400);
  assert.equal(poor.data.error.code, 'insufficient_crystals');
  const holding = await one(env, 'SELECT qty FROM crystal_holdings WHERE user_id=?', userId);
  assert.deepEqual(holding, { qty: 100000 });
  const other = await signedCall(env, '/api/ext/crystal/spend', { ...body, qty: 50000 });
  assert.equal(other.status, 409);
  const badSignature = await signedCall(env, '/api/ext/crystal/spend', { ...body, ref: 'nps_0123456789abcdef_pack_bad_sig_12345' }, { secret: 'wrong-secret-value-with-enough-length' });
  assert.equal(badSignature.status, 401);
});

test('Mikro-Klima CRS günlük ve seri ödülleri Banka defterine idempotent yazılır', async () => {
  const { env, userId } = await bankWithLinkedId();
  const day = '2026-11-29';
  const daily = {
    id_user_id: ID_UID, email: EMAIL, email_verified: true,
    source: 'mikroklima_daily', day, qty: 300000,
    ref: 'mkd_0123456789abcdef_20261129',
  };
  const first = await signedCall(env, '/api/ext/crystal/reward', daily);
  assert.equal(first.status, 200);
  assert.equal(first.data.credited, true);
  assert.equal(first.data.crystals, 30);
  const retry = await signedCall(env, '/api/ext/crystal/reward', daily);
  assert.equal(retry.status, 200);
  assert.equal(retry.data.replayed, true);

  const streak = {
    ...daily, source: 'mikroklima_streak', qty: 600000,
    ref: 'mks_0123456789abcdef_7',
  };
  const bonus = await signedCall(env, '/api/ext/crystal/reward', streak);
  assert.equal(bonus.status, 200);
  assert.equal(bonus.data.crystals, 90);
  const holding = await one(env, 'SELECT qty,cost_basis FROM crystal_holdings WHERE user_id=?', userId);
  assert.deepEqual(holding, { qty: 900000, cost_basis: 0 });
  const claims = await one(env, 'SELECT COUNT(*) AS n FROM crystal_reward_credits WHERE id_user_id=?', ID_UID);
  assert.equal(claims.n, 2, 'günlük ve seri ödülü ayrı kayıtlarla birer kez işlendi');
  const tooMuch = await signedCall(env, '/api/ext/crystal/reward', {
    ...daily, qty: 300001, ref: 'mkd_1123456789abcdef_20261129',
  });
  assert.equal(tooMuch.status, 400);
});

test('Mikro-Klima hediye/admin yatırmaları ve paket harcaması aynı CRS defterini kullanır', async () => {
  const { env, userId } = await bankWithLinkedId();
  const base = { id_user_id: ID_UID, email: EMAIL, email_verified: true };
  for (const [source, ref, qty] of [
    ['mikroklima_gift', 'mkx_0123456789abcdef_gift_ABC23456789BCD', 120000],
    ['mikroklima_admin', 'mkx_0123456789abcdef_admin_abcdef123456', 80000],
  ]) {
    const r = await signedCall(env, '/api/ext/crystal/deposit', { ...base, source, ref, qty });
    assert.equal(r.status, 200, JSON.stringify(r.data));
  }
  const holding0 = await one(env, 'SELECT qty FROM crystal_holdings WHERE user_id=?', userId);
  assert.deepEqual(holding0, { qty: 200000 });

  const pack = {
    ...base, source: 'mikroklima_pack', qty: 150000,
    ref: 'mkp_0123456789abcdef_climate-pack-123456',
  };
  const charge = await signedCall(env, '/api/ext/crystal/spend', pack);
  assert.equal(charge.status, 200);
  assert.equal(charge.data.charged, true);
  assert.equal(charge.data.crystals, 5);
  const retry = await signedCall(env, '/api/ext/crystal/spend', pack);
  assert.equal(retry.status, 200);
  assert.equal(retry.data.replayed, true);
  const holding1 = await one(env, 'SELECT qty FROM crystal_holdings WHERE user_id=?', userId);
  assert.deepEqual(holding1, { qty: 50000 });
});
