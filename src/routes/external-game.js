/* Asfalt Rüzgârı -> NEXUS Banka: FN -> ALTIN (tek yönlü).
   Yalnızca YENİ uçlar: /api/ext/game/account ve /api/ext/game/convert. Mevcut hiçbir uç değişmez.
   İmza: mevcut servis anahtarı (GIFTCARD_API_SECRET) ile aynı doğrulama (verifyService).
   Altın -> FN yönünde HİÇBİR uç yoktur; altın bankaya geri dönüştürülemez. */
import { HttpError, json, now } from '../lib/util.js';
import { purchase } from '../lib/ledger.js';
import { verifyService, resolveBankUser } from './external-crystal.js';

const FN_MINOR = 100;      // 1 FN = 100 minor birim (bakiye minor tutulur)
const GOLD_PER_FN = 1;     // 200 FN = 200 altın
const MAX_FN = 10000;      // tek işlemde üst sınır

async function account(env, body) {
  const u = await resolveBankUser(env, body.id_user_id, body.email);
  if (!u) throw new HttpError(409, 'bank_account_not_found', 'Bu FOREVYE ID ile eşleşen banka hesabı bulunamadı.');
  const t = now(env);
  if (u.status === 'suspended' && !(u.suspended_until && t >= u.suspended_until)) {
    throw new HttpError(403, 'bank_account_suspended', 'Banka hesabı geçici olarak askıda.');
  }
  return u;
}
async function balanceMinor(env, userId) {
  const w = await env.DB.prepare('SELECT balance FROM wallets WHERE user_id=?').bind(userId).first();
  return Number(w?.balance || 0);
}

export const externalGameRoutes = {
  async handle(req, env, url) {
    if (req.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
    const raw = await req.text();
    if (raw.length > 2000) return json({ ok: false, error: 'too_large' }, 413);
    await verifyService(req, env, raw);
    let body;
    try { body = JSON.parse(raw || '{}'); } catch { throw new HttpError(400, 'bad_json', 'Geçersiz istek.'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'bad_json', 'Geçersiz istek.');
    const idUserId = String(body.id_user_id || '');
    const email = String(body.email || '').trim().toLowerCase();
    if (!/^usr_[a-f0-9]{16}$/.test(idUserId) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || body.email_verified !== true) {
      throw new HttpError(400, 'invalid_identity', 'Doğrulanmış FOREVYE ID bilgisi gerekli.');
    }
    const user = await account(env, { id_user_id: idUserId, email });

    if (url.pathname === '/api/ext/game/account') {
      const bal = await balanceMinor(env, user.id);
      return json({ ok: true, linked: true, fn: Math.floor(bal / FN_MINOR), rate: GOLD_PER_FN });
    }
    if (url.pathname === '/api/ext/game/convert') {
      const fn = Number(body.fn), ref = String(body.ref || '');
      if (!Number.isSafeInteger(fn) || fn < 1 || fn > MAX_FN) throw new HttpError(400, 'invalid_fn', `Tek seferde 1–${MAX_FN} FN dönüştürülebilir.`);
      if (!/^gld_[a-f0-9]{40}$/.test(ref)) throw new HttpError(400, 'invalid_ref', 'İşlem referansı geçersiz.');
      const prior = await env.DB.prepare('SELECT user_id FROM external_ops WHERE external_ref=?').bind(ref).first();
      if (prior && prior.user_id !== user.id) throw new HttpError(409, 'convert_replay_conflict', 'Bu işlem referansı başka bir hesapta kullanılmış.');
      const r = await purchase(env, { userId: user.id, amount: fn * FN_MINOR, externalRef: ref, desc: `Asfalt Rüzgârı: ${fn} FN -> ${fn * GOLD_PER_FN} altın` });
      const bal = await balanceMinor(env, user.id);
      return json({ ok: true, gold: fn * GOLD_PER_FN, fn, replayed: !!r.replayed, txRef: r.ref, fnBalance: Math.floor(bal / FN_MINOR) });
    }
    return json({ ok: false, error: 'not_found' }, 404);
  },
};
