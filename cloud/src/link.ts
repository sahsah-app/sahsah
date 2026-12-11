import type { Env } from './index';
import { b64, equal, escape, issueCode } from './oauth';
// "Link with Amazon" button: Alexa app-to-app account linking started from the desktop app.
// A PC that already holds API_SECRET (trusted) enables the skill and links Alexa in one consent.
// A new PC signs in with the same Amazon account and, after a confirmation click, receives API_SECRET.
type Session = { poll: string; verifier: string; trusted: boolean; name: string; exp: number; status: 'pending' | 'confirm' | 'linked' | 'error'; message?: string; nonce?: string; secret?: boolean };
const encoder = new TextEncoder();
const rand = (n = 32) => b64(crypto.getRandomValues(new Uint8Array(n)));
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
function page(title: string, text: string, status = 200, extra = ''): Response {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title><style>body{background:#0b1220;color:#edf4ff;font:16px system-ui;max-width:420px;margin:12vh auto;padding:24px}button{box-sizing:border-box;width:100%;padding:14px;margin:12px 0;border-radius:8px;background:#38bdf8;border:0;font:inherit}</style><h1>${escape(title)}</h1><p>${text}</p>${extra}</html>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'", 'referrer-policy': 'no-referrer' } });
}
function alexaApi(env: Env): string {
  const origin = new URL(env.ALEXA_EVENT_URL || 'https://api.amazonalexa.com/v3/events').origin;
  if (!/^https:\/\/api(\.eu|\.fe)?\.amazonalexa\.com$/.test(origin)) throw new Error('Invalid Alexa region');
  return origin;
}
async function amazonToken(env: Env, code: string, redirect: string, verifier: string): Promise<string> {
  const res = await fetch('https://api.amazon.com/auth/o2/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: env.LWA_CLIENT_ID!, client_secret: env.LWA_CLIENT_SECRET!, code_verifier: verifier }), signal: AbortSignal.timeout(8000) });
  const value = await res.json() as any;
  if (!res.ok || typeof value?.access_token !== 'string') throw new Error('Amazon token exchange failed');
  return value.access_token;
}
async function userId(res: Response, ok: number[]): Promise<string | undefined> {
  if (!ok.includes(res.status)) return undefined;
  try { const v = await res.json() as any; return typeof v?.user?.id === 'string' && v.user.id.length <= 512 ? v.user.id : undefined; }
  catch { return undefined; }
}
export async function link(req: Request, env: Env, storage: DurableObjectStorage): Promise<Response> {
  const url = new URL(req.url), path = url.pathname, callback = `${url.origin}/link/callback`;
  if (!env.LWA_CLIENT_ID || !env.LWA_CLIENT_SECRET || !env.ALEXA_SKILL_ID) return json({ error: 'Amazon linking is not configured' }, 503);
  const load = async (id: string | null) => {
    if (!id || !/^[0-9a-f-]{36}$/.test(id)) return undefined;
    const s = await storage.get<Session>(`link:${id}`);
    return s && s.exp > Date.now() ? s : undefined;
  };
  const expired = () => page('Link expired', 'Start again from Sahsah.', 400);
  if (path === '/link/session' && req.method === 'POST') {
    let name = 'PC';
    try { const body = await req.json() as any; if (typeof body?.name === 'string' && body.name.trim() && body.name.length <= 64 && !/[\x00-\x1f\x7f]/.test(body.name)) name = body.name.trim(); } catch { /* name is optional */ }
    const trusted = await equal(req.headers.get('authorization') || '', `Bearer ${env.API_SECRET}`);
    let active = 0;
    for (const [key, value] of await storage.list<Session>({ prefix: 'link:' })) if (value.exp <= Date.now()) await storage.delete(key); else active++;
    if (active >= 20) return json({ error: 'Too many pending sign-ins' }, 429);
    const id = crypto.randomUUID(), poll = rand();
    await storage.put(`link:${id}`, { poll, verifier: rand(), trusted, name, exp: Date.now() + 600000, status: 'pending' } satisfies Session);
    return json({ url: `${url.origin}/link/start?s=${id}`, session: id, poll, trusted });
  }
  if (path === '/link/start' && req.method === 'GET') {
    const id = url.searchParams.get('s'), s = await load(id);
    if (!s || s.status !== 'pending') return expired();
    const challenge = b64(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(s.verifier))));
    const to = new URL('https://www.amazon.com/ap/oa');
    for (const [k, v] of Object.entries({ client_id: env.LWA_CLIENT_ID, scope: 'alexa::skills:account_linking', response_type: 'code', redirect_uri: callback, state: id!, code_challenge: challenge, code_challenge_method: 'S256' })) to.searchParams.set(k, v);
    return new Response(null, { status: 302, headers: { Location: to.href, 'Cache-Control': 'no-store' } });
  }
  if (path === '/link/callback' && req.method === 'GET') {
    const id = url.searchParams.get('state'), s = await load(id), code = url.searchParams.get('code');
    if (!s || s.status !== 'pending') return expired();
    const fail = async (message: string) => { await storage.put(`link:${id}`, { ...s, status: 'error', message }); return page('Not linked', `${escape(message)} You can close this tab.`, 400); };
    if (!code || code.length > 512) return fail('Amazon sign-in was cancelled.');
    try {
      const token = await amazonToken(env, code, callback, s.verifier);
      const api = `${alexaApi(env)}/v1/users/~current/skills/${encodeURIComponent(env.ALEXA_SKILL_ID)}/enablement`;
      if (s.trusted) {
        const authCode = await issueCode(storage, callback);
        const res = await fetch(api, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ stage: env.ALEXA_SKILL_STAGE || 'development', accountLinkRequest: { redirectUri: callback, authCode, type: 'AUTH_CODE' } }), signal: AbortSignal.timeout(10000) });
        const user = await userId(res, [200, 201]);
        if (!user) return fail(`Alexa did not enable the skill (HTTP ${res.status}).`);
        await storage.put('owner', user);
        await storage.put(`link:${id}`, { ...s, status: 'linked' });
        return page('Alexa linked', 'Sahsah is linked to Alexa. You can close this tab and return to Sahsah.');
      }
      // Untrusted PCs never call POST enablement, so a stranger cannot link their own Alexa to this household.
      const res = await fetch(api, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
      const user = await userId(res, [200]), owner = await storage.get<string>('owner');
      if (!user || !owner || !await equal(user, owner)) return fail('This Amazon account is not linked to Sahsah yet. Press the button on an already connected PC first.');
      const nonce = rand(16);
      await storage.put(`link:${id}`, { ...s, status: 'confirm', nonce });
      return page('Connect this PC?', `Allow <b>${escape(s.name)}</b> to join your Sahsah?`, 200,
        `<form method="post" action="/link/confirm"><input type="hidden" name="s" value="${id}"><input type="hidden" name="n" value="${nonce}"><button>Yes, connect it</button></form>`);
    } catch { return fail('Amazon could not be reached. Try again.'); }
  }
  if (path === '/link/confirm' && req.method === 'POST') {
    const text = await req.text();
    if (text.length > 1024) return expired();
    const f = new URLSearchParams(text), id = f.get('s'), s = await load(id);
    if (!s || s.status !== 'confirm' || !s.nonce || !await equal(f.get('n') || '', s.nonce)) return expired();
    await storage.put(`link:${id}`, { ...s, status: 'linked', secret: true, nonce: undefined });
    return page('PC connected', 'Return to Sahsah; it connects automatically. You can close this tab.');
  }
  if (path === '/link/poll' && req.method === 'POST') {
    let body: any;
    try { body = await req.json(); } catch { return json({ error: 'invalid_request' }, 400); }
    const id = typeof body?.session === 'string' ? body.session : null, s = await load(id);
    if (!s || typeof body.poll !== 'string' || !await equal(body.poll, s.poll)) return json({ status: 'expired' }, 404);
    if (s.status === 'pending' || s.status === 'confirm') return json({ status: 'pending' });
    await storage.delete(`link:${id}`);
    return s.status === 'error' ? json({ status: 'error', message: s.message }) : json({ status: 'linked', ...(s.secret ? { api_secret: env.API_SECRET } : {}) });
  }
  return json({ error: 'Not found' }, 404);
}
