import type { Env } from './index';
const encoder = new TextEncoder();
export const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
export async function equal(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map(s => crypto.subtle.digest('SHA-256', encoder.encode(s))));
  let diff = 0;
  new Uint8Array(x).forEach((v, i) => diff |= v ^ new Uint8Array(y)[i]);
  return diff === 0;
}
async function key(env: Env) {
  return crypto.subtle.importKey('raw', encoder.encode(env.API_SECRET + '\0' + env.OAUTH_CLIENT_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
export async function token(env: Env, kind: string, seconds: number): Promise<string> {
  const header = b64(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload = b64(encoder.encode(JSON.stringify({ sub: 'home', aud: env.OAUTH_CLIENT_ID, kind, exp: Math.floor(Date.now() / 1000) + seconds, jti: crypto.randomUUID() })));
  const text = `${header}.${payload}`;
  return `${text}.${b64(new Uint8Array(await crypto.subtle.sign('HMAC', await key(env), encoder.encode(text))))}`;
}
export async function verify(env: Env, value: unknown, kind = 'access'): Promise<boolean> {
  try {
    if (typeof value !== 'string' || value.length > 4096) return false;
    const [h, p, s, extra] = value.split('.');
    if (extra || !s || !await crypto.subtle.verify('HMAC', await key(env), unb64(s), encoder.encode(`${h}.${p}`))) return false;
    const data = JSON.parse(new TextDecoder().decode(unb64(p)));
    return data.kind === kind && data.sub === 'home' && data.aud === env.OAUTH_CLIENT_ID && Number.isFinite(data.exp) && data.exp > Date.now() / 1000;
  } catch { return false; }
}
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } });
const invalid = (error: string, status = 400) => json({ error }, status);
export const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
async function fields(req: Request): Promise<Record<string, string>> {
  const text = await req.text();
  if (text.length > 16384) throw new Error('Request too large');
  const data = req.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text));
  if (!data || typeof data !== 'object' || Object.values(data).some(v => typeof v !== 'string')) throw new Error('Invalid fields');
  return data;
}
// Single-use five-minute authorization code redeemed at /oauth/token with the same redirect URI.
export async function issueCode(storage: DurableObjectStorage, redirect: string): Promise<string> {
  const codes = await storage.list<{ exp: number }>({ prefix: 'code:' });
  for (const [id, value] of codes) if (value.exp < Date.now()) await storage.delete(id);
  const code = crypto.randomUUID() + crypto.randomUUID();
  await storage.put(`code:${code}`, { redirect, exp: Date.now() + 300000 });
  return code;
}
export async function oauth(req: Request, env: Env, storage: DurableObjectStorage): Promise<Response> {
  const url = new URL(req.url);
  if (!['GET', 'POST'].includes(req.method)) return invalid('invalid_request', 405);
  let f: Record<string, string>;
  try { f = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await fields(req); }
  catch { return invalid('invalid_request'); }
  if (url.pathname === '/oauth/authorize') {
    const redirects = (env.OAUTH_REDIRECT_URIS || '').split(',').map(s => s.trim());
    if (f.client_id !== env.OAUTH_CLIENT_ID || f.response_type !== 'code' || !f.state || f.state.length > 2048 || !redirects.includes(f.redirect_uri)) return invalid('invalid_request');
    try { const u = new URL(f.redirect_uri); if (u.protocol !== 'https:' || u.hash || u.username || u.password) return invalid('invalid_request'); }
    catch { return invalid('invalid_request'); }
    if (req.method === 'GET') {
      const inputs = ['client_id', 'redirect_uri', 'state', 'response_type'].map(k => `<input type="hidden" name="${k}" value="${escape(f[k])}">`).join('');
      return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Link Sahsah</title><style>body{background:#0b1220;color:#edf4ff;font:16px system-ui;max-width:400px;margin:12vh auto;padding:24px}input,button{box-sizing:border-box;width:100%;padding:14px;margin:12px 0;border-radius:8px}button{background:#38bdf8;border:0}</style><h1>Link Sahsah</h1><p>Enter your personal pairing passphrase to connect Alexa to your PCs.</p><form method="post">${inputs}<label>Pairing passphrase<input type="password" name="api_secret" required autocomplete="current-password"></label><button>Connect Alexa</button></form></html>`, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${new URL(f.redirect_uri).origin}; frame-ancestors 'none'`, 'referrer-policy': 'no-referrer' } });
    }
    const attempts = await storage.get<{ start: number; count: number }>('login-rate');
    const rate = attempts && Date.now() - attempts.start < 60000 ? attempts : { start: Date.now(), count: 0 };
    if (++rate.count > 20) return invalid('slow_down', 429);
    await storage.put('login-rate', rate);
    if (!await equal(f.api_secret || '', env.API_SECRET)) return invalid('access_denied', 401);
    const code = await issueCode(storage, f.redirect_uri);
    const redirect = new URL(f.redirect_uri);
    redirect.searchParams.set('code', code); redirect.searchParams.set('state', f.state);
    return new Response(null, { status: 302, headers: { Location: redirect.href, 'Cache-Control': 'no-store' } });
  }
  if (req.method !== 'POST') return invalid('invalid_request', 405);
  let id = f.client_id || '', secret = f.client_secret || '';
  const auth = req.headers.get('authorization');
  if (auth) {
    try {
      if (!/^Basic /i.test(auth)) return invalid('invalid_client', 401);
      const decoded = atob(auth.slice(6)), separator = decoded.indexOf(':');
      if (separator < 0) return invalid('invalid_client', 401);
      id = decodeURIComponent(decoded.slice(0, separator)); secret = decodeURIComponent(decoded.slice(separator + 1));
    } catch { return invalid('invalid_client', 401); }
  }
  if (!(await equal(id, env.OAUTH_CLIENT_ID) && await equal(secret, env.OAUTH_CLIENT_SECRET))) return invalid('invalid_client', 401);
  if (f.grant_type === 'authorization_code') {
    const valid = await storage.transaction(async tx => {
      const code = await tx.get<{ redirect: string; exp: number }>(`code:${f.code}`);
      if (!code || code.exp <= Date.now() || code.redirect !== f.redirect_uri) return false;
      await tx.delete(`code:${f.code}`); return true;
    });
    if (!valid) return invalid('invalid_grant');
  } else if (f.grant_type === 'refresh_token') {
    if (!await verify(env, f.refresh_token, 'refresh')) return invalid('invalid_grant');
  } else return invalid('unsupported_grant_type');
  return json({ token_type: 'Bearer', expires_in: 3600, access_token: await token(env, 'access', 3600), refresh_token: await token(env, 'refresh', 31536000) });
}
