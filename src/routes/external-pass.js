/* FOREVYE ID -> Nexus Pass server-to-server bridge.
   Requests are accepted only from the ID Worker with the existing shared HMAC secret.
   The browser never supplies a Nexus user_id; id_user_id is resolved through id_links. */
import { HttpError, json, now } from '../lib/util.js';
import { sha256hex } from '../lib/crypto.js';
import { rateLimit } from '../lib/rate.js';
import { verifyService, resolveBankUser } from './external-crystal.js';
import {
  ensurePassSchema, passStateForUser, purchaseForBankUser,
  createPassShareCode, redeemPassShareCode, revokePassShareCode,
} from './pass.js';

const ID_RE = /^usr_[a-f0-9]{16}$/;

async function linkedUser(env, body) {
  const id = typeof body.id_user_id === 'string' ? body.id_user_id : '';
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!ID_RE.test(id) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || body.email_verified !== true) {
    throw new HttpError(400, 'invalid_identity', 'Doğrulanmış FOREVYE ID kimliği gerekli.');
  }
  const user = await resolveBankUser(env, id, email);
  if (!user) throw new HttpError(409, 'bank_account_not_found', 'Bu FOREVYE ID için Nexus hesabı bağlı değil. Nexus’a FOREVYE ID ile bir kez giriş yapıp hesap bağlantısını tamamlayın.');
  const t = now(env);
  if (user.status === 'suspended' && !(user.suspended_until && t >= user.suspended_until)) {
    throw new HttpError(403, 'bank_account_suspended', 'Nexus hesabı geçici olarak askıda.');
  }
  return { user, idUserId: id };
}

export const externalPassRoutes = {
  async handle(req, env, url) {
    if (req.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
    const raw = await req.text();
    if (raw.length > 12000) return json({ ok: false, error: 'too_large' }, 413);
    await verifyService(req, env, raw);
    let body;
    try { body = JSON.parse(raw || '{}'); } catch { throw new HttpError(400, 'bad_json', 'Geçersiz istek.'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'bad_json', 'Geçersiz istek.');
    const { user, idUserId } = await linkedUser(env, body);
    await ensurePassSchema(env);

    switch (url.pathname) {
      case '/api/ext/pass/state':
        return json({ ok: true, ...(await passStateForUser(env, user)), identity: { id_user_id: idUserId, linked: true } });

      case '/api/ext/pass/catalog': {
        const rows = (await env.DB.prepare("SELECT id,app,name,price,duration_sec,description,features_json,status FROM nxp_products WHERE status='on' ORDER BY app,sort,price,id").all()).results;
        return json({ ok: true, products: rows.map(r => ({ id: r.id, app: r.app, name: r.name, price: r.price, dur: r.duration_sec,
          desc: r.description, features: (() => { try { const a = JSON.parse(r.features_json || '[]'); return Array.isArray(a) ? a.map(String) : []; } catch { return []; } })(), status: r.status })) });
      }

      case '/api/ext/pass/purchases': {
        const page = Math.min(Math.max(Number.isInteger(body.page) ? body.page : 0, 0), 1000);
        const size = Math.min(Math.max(Number.isInteger(body.size) ? body.size : 5, 1), 20);
        const rows = (await env.DB.prepare(`SELECT p.id,p.app,p.name,p.price,p.duration_sec,p.created_at,
            CASE WHEN EXISTS(SELECT 1 FROM reversals r WHERE r.original_ref=p.id) THEN 'cancelled' ELSE 'success' END AS status
          FROM nxp_purchases p WHERE p.user_id=? ORDER BY p.created_at DESC,p.id DESC LIMIT ? OFFSET ?`)
          .bind(user.id, size + 1, page * size).all()).results;
        return json({ ok: true, items: rows.slice(0, size).map(r => ({ id: r.id, app: r.app, name: r.name, price: r.price,
          dur: r.duration_sec, at: r.created_at, status: r.status })), more: rows.length > size });
      }

      case '/api/ext/pass/purchase':
        return purchaseForBankUser(env, user, body);

      case '/api/ext/pass/share/create':
        await rateLimit(env, `passshare-create:${user.id}`, 10, 10 * 60 * 1000);
        return createPassShareCode(env, user, idUserId, body);

      case '/api/ext/pass/share/redeem':
        await rateLimit(env, `passshare-redeem:${user.id}`, 20, 10 * 60 * 1000);
        return redeemPassShareCode(env, user, idUserId, body);

      case '/api/ext/pass/share/revoke':
        return revokePassShareCode(env, user, body);

      default:
        return json({ ok: false, error: 'not_found' }, 404);
    }
  },
};
