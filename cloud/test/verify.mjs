import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const bundle = await build({ entryPoints: [`${root}/src/index.ts`], bundle: true, write: false, format: 'esm', platform: 'browser', external: ['cloudflare:workers'] });
const secrets = { API_SECRET: 'test-pairing-secret', OAUTH_CLIENT_ID: 'test-client', OAUTH_CLIENT_SECRET: 'test-client-secret', LAMBDA_SHARED_SECRET: 'test-lambda-secret', LWA_CLIENT_ID: 'test-lwa-client', LWA_CLIENT_SECRET: 'test-lwa-secret', OAUTH_REDIRECT_URIS: 'https://pitangui.amazon.com/api/skill/link/test?region=na', ALEXA_EVENT_URL: 'https://api.amazonalexa.com/v3/events', ALEXA_SKILL_ID: 'amzn1.ask.skill.test', ALEXA_SKILL_STAGE: 'development' };
let events = [], exchanges = [], rejectGateway = false;
const enablement = 'https://api.amazonalexa.com/v1/users/~current/skills/amzn1.ask.skill.test/enablement';
const a2a = { posts: [], redeemed: [], user: 'amzn1.ask.account.owner' };
const options = {
  modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-07-01',
  bindings: secrets, durableObjects: { HUB: { className: 'Hub', useSQLite: true } },
  outboundService: async request => {
    if (request.url === 'https://api.amazon.com/auth/o2/token' && (await request.clone().text()).includes('code_verifier=')) {
      const data = Object.fromEntries(new URLSearchParams(await request.text()));
      assert.equal(data.client_id, secrets.LWA_CLIENT_ID); assert.equal(data.client_secret, secrets.LWA_CLIENT_SECRET); assert.equal(data.grant_type, 'authorization_code');
      assert.equal(data.redirect_uri, 'https://bridge.test/link/callback'); assert.ok(data.code_verifier.length >= 43);
      return Response.json({ access_token: `amazon-user:${data.code}`, token_type: 'bearer', expires_in: 3600 });
    }
    if (request.url === enablement) {
      assert.match(request.headers.get('authorization'), /^Bearer amazon-user:/);
      const user = request.headers.get('authorization').endsWith('stranger') ? 'amzn1.ask.account.stranger' : a2a.user;
      if (request.method === 'GET') return a2a.posts.length ? Response.json({ user: { id: user }, accountLink: { status: 'LINKED' }, status: 'ENABLED' }) : new Response(null, { status: 404 });
      const body = await request.json(); a2a.posts.push(body);
      assert.equal(body.stage, 'development'); assert.equal(body.accountLinkRequest.type, 'AUTH_CODE'); assert.equal(body.accountLinkRequest.redirectUri, 'https://bridge.test/link/callback');
      // Alexa redeems our authorization code at the token endpoint before answering, like the live service.
      const init = form({ grant_type: 'authorization_code', code: body.accountLinkRequest.authCode, redirect_uri: body.accountLinkRequest.redirectUri }); init.headers.authorization = basic;
      a2a.redeemed.push((await call('/oauth/token', init)).status);
      return Response.json({ skill: { stage: 'development', id: secrets.ALEXA_SKILL_ID }, user: { id: user }, accountLink: { status: 'LINKED' }, status: 'ENABLED' }, { status: 201 });
    }
    if (request.url === 'https://api.amazon.com/auth/o2/token') {
      const data = Object.fromEntries(new URLSearchParams(await request.text())); exchanges.push(data);
      assert.equal(data.client_id, secrets.LWA_CLIENT_ID); assert.equal(data.client_secret, secrets.LWA_CLIENT_SECRET);
      return Response.json({ access_token: 'amazon-access', refresh_token: 'amazon-refresh', expires_in: data.grant_type === 'authorization_code' ? 0 : 3600 });
    }
    assert.equal(request.url, secrets.ALEXA_EVENT_URL);
    assert.equal(request.headers.get('authorization'), 'Bearer amazon-access');
    const message = await request.json(); events.push(message);
    assert.equal(message.event.endpoint.scope.token, 'amazon-access');
    return new Response(null, { status: rejectGateway && message.event.header.name === 'WakeUp' ? 500 : 202 });
  }
};
const mf = new Miniflare(options);
const clients = [];
let passed = 0;
async function check(name, fn) { await fn(); passed++; console.log(`PASS ${name}`); }
const call = (path, init) => mf.dispatchFetch(`https://bridge.test${path}`, { redirect: 'manual', ...init });
const form = fields => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
const basic = `Basic ${Buffer.from(`${secrets.OAUTH_CLIENT_ID}:${secrets.OAUTH_CLIENT_SECRET}`).toString('base64')}`;
const authFields = { client_id: secrets.OAUTH_CLIENT_ID, redirect_uri: secrets.OAUTH_REDIRECT_URIS, state: 'opaque & state + عربي', response_type: 'code' };
async function authorize() {
  const r = await call('/oauth/authorize', form({ ...authFields, api_secret: secrets.API_SECRET }));
  assert.equal(r.status, 302); const url = new URL(r.headers.get('location'));
  assert.equal(url.searchParams.get('state'), authFields.state); assert.equal(url.searchParams.get('region'), 'na'); return url.searchParams.get('code');
}
async function redeem(code, mode = 'basic') {
  const fields = { grant_type: 'authorization_code', code, redirect_uri: secrets.OAUTH_REDIRECT_URIS };
  const init = mode === 'basic' ? form(fields) : mode === 'json' ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...fields, client_id: secrets.OAUTH_CLIENT_ID, client_secret: secrets.OAUTH_CLIENT_SECRET }) } : form({ ...fields, client_id: secrets.OAUTH_CLIENT_ID, client_secret: secrets.OAUTH_CLIENT_SECRET });
  if (mode === 'basic') init.headers.authorization = basic;
  return call('/oauth/token', init);
}
async function until(predicate, ms = 6000) { const end = Date.now() + ms; while (Date.now() < end) { if (predicate()) return; await new Promise(r => setTimeout(r, 15)); } throw new Error('Timed out waiting for condition'); }
async function agent(id, probe = false) {
  const r = await call('/ws', { headers: { Upgrade: 'websocket', Authorization: `Bearer ${secrets.API_SECRET}`, 'x-device-id': id, ...(probe ? { 'x-probe': '1' } : {}) } });
  assert.equal(r.status, 101);
  const ws = r.webSocket; const messages = []; const commands = [];
  const a = { ws, messages, commands, ack: true, success: true };
  ws.addEventListener('message', event => {
    if (event.data === 'pong') { messages.push('pong'); return; }
    const m = JSON.parse(event.data); messages.push(m);
    if (m.type === 'command') { commands.push(m); if (a.ack) ws.send(JSON.stringify({ type: 'ack', command_id: m.command_id, success: a.success })); }
  });
  ws.accept(); clients.push(ws); await until(() => messages.some(m => m.type === 'snapshot')); return a;
}
async function rpc(a, value) {
  const request_id = randomUUID(); a.ws.send(JSON.stringify({ ...value, request_id }));
  await until(() => a.messages.some(m => m.request_id === request_id)); return a.messages.find(m => m.request_id === request_id);
}
let access;
async function directive(namespace, name, endpoint, payload = {}, token = access) {
  const d = { header: { namespace, name, payloadVersion: '3', messageId: randomUUID(), correlationToken: 'test-correlation' }, payload: endpoint ? payload : { scope: { type: 'BearerToken', token }, ...payload }, ...(endpoint ? { endpoint: { endpointId: endpoint, scope: { type: 'BearerToken', token } } } : {}) };
  const r = await call('/alexa', { method: 'POST', headers: { 'content-type': 'application/json', 'x-lambda-secret': secrets.LAMBDA_SHARED_SECRET }, body: JSON.stringify({ directive: d }) });
  assert.equal(r.status, 200); const result = await r.json(); assert.equal(result.event.header.payloadVersion, '3'); return result;
}
const device = (id, sleep = true) => ({ id, name: id, alexa_name: id, mac_address: 'AA:BB:CC:DD:EE:FF', connection_type: 'ethernet', is_this_pc: true, status: 'online', sleep_endpoint_enabled: sleep, last_seen: null });
try {
  await check('health and route authentication', async () => {
    assert.deepEqual(await (await call('/health')).json(), { ok: true, version: '2.0.0' });
    assert.equal((await call('/ws', { headers: { Upgrade: 'websocket', 'x-device-id': 'pc1' } })).status, 401);
    assert.equal((await call('/alexa', { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await call('/unknown')).status, 404);
  });
  await check('OAuth approval, exact redirects and passphrase rejection', async () => {
    assert.equal((await call(`/oauth/authorize?${new URLSearchParams(authFields)}`)).status, 200);
    assert.equal((await call(`/oauth/authorize?${new URLSearchParams({ ...authFields, redirect_uri: 'https://attacker.example' })}`)).status, 400);
    assert.equal((await call('/oauth/authorize', form({ ...authFields, api_secret: 'wrong' }))).status, 401);
  });
  let tokens;
  await check('approval form CSP permits the validated Amazon redirect in Chromium', async () => {
    const r = await call(`/oauth/authorize?${new URLSearchParams(authFields)}`);
    const policy = r.headers.get('content-security-policy');
    assert.equal(policy.split(';').map(s => s.trim()).find(s => s.startsWith('form-action ')), "form-action 'self' https://pitangui.amazon.com");
    assert.ok(policy.includes("default-src 'none'")); assert.ok(policy.includes("frame-ancestors 'none'"));
    assert.match(await r.text(), /<form method="post">/);
    const hostile = await call(`/oauth/authorize?${new URLSearchParams({ ...authFields, redirect_uri: 'https://pitangui.amazon.com.attacker.example/api/skill/link/test' })}`);
    assert.equal(hostile.status, 400);
  });
  await check('OAuth Basic credentials, state and single-use code', async () => {
    const code = await authorize(), r = await redeem(code); assert.equal(r.status, 200);
    tokens = await r.json(); access = tokens.access_token; assert.equal(tokens.expires_in, 3600); assert.equal(tokens.token_type, 'Bearer');
    assert.equal((await redeem(code)).status, 400);
  });
  await check('OAuth form and JSON body client credentials', async () => {
    for (const mode of ['body', 'json']) assert.equal((await redeem(await authorize(), mode)).status, 200);
  });
  await check('OAuth redirect binding and concurrent code redemption', async () => {
    const code = await authorize(); const init = form({ grant_type: 'authorization_code', code, redirect_uri: 'https://wrong.example' }); init.headers.authorization = basic;
    assert.equal((await call('/oauth/token', init)).status, 400);
    const responses = await Promise.all([redeem(code), redeem(code)]); assert.deepEqual(responses.map(r => r.status).sort(), [200, 400]);
  });
  await check('OAuth refresh, wrong credentials and token type separation', async () => {
    const init = form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }); init.headers.authorization = basic;
    assert.equal((await call('/oauth/token', init)).status, 200);
    assert.equal((await call('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: secrets.OAUTH_CLIENT_ID, client_secret: secrets.OAUTH_CLIENT_SECRET }))).status, 200);
    init.body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: access }).toString(); assert.equal((await call('/oauth/token', init)).status, 400);
    init.headers.authorization = 'Basic bad'; assert.equal((await call('/oauth/token', init)).status, 401);
  });
  await check('Alexa rejects tampered, expired and refresh tokens', async () => {
    const [h, p] = access.split('.'); const payload = JSON.parse(Buffer.from(p, 'base64url')); payload.exp = 1;
    const text = `${h}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
    const expired = `${text}.${createHmac('sha256', secrets.API_SECRET + '\0' + secrets.OAUTH_CLIENT_SECRET).update(text).digest('base64url')}`;
    for (const t of [access.slice(0, -6) + 'AAAAAA', expired, tokens.refresh_token]) assert.equal((await directive('Alexa.Discovery', 'Discover', null, {}, t)).event.payload.type, 'INVALID_AUTHORIZATION_CREDENTIAL');
  });
  const pc1 = await agent('pc1'), pc2 = await agent('pc2');
  await check('two agents synchronize metadata and heartbeat', async () => {
    assert.equal((await rpc(pc1, { type: 'upsert', device: device('pc1') })).success, true);
    assert.equal((await rpc(pc2, { type: 'upsert', device: device('pc2', false) })).success, true);
    await until(() => pc1.messages.some(m => m.type === 'snapshot' && m.devices.length === 2));
    pc1.ws.send('ping'); await until(() => pc1.messages.includes('pong'));
    assert.equal((await rpc(pc1, { type: 'upsert', device: { ...device('bad'), mac_address: 'not-a-mac' } })).success, false);
  });
  await check('Alexa discovery main PC, MAC and optional sleep switch', async () => {
    const endpoints = (await directive('Alexa.Discovery', 'Discover')).event.payload.endpoints;
    assert.equal(endpoints.length, 3); const main = endpoints.find(d => d.endpointId === 'pc1');
    assert.deepEqual(main.displayCategories, ['COMPUTER']); assert.deepEqual(main.capabilities.find(c => c.interface === 'Alexa.WakeOnLANController').configuration.MACAddresses, ['AA:BB:CC:DD:EE:FF']);
    assert.equal(endpoints.find(d => d.endpointId === 'pc1::sleep').capabilities.find(c => c.interface === 'Alexa.PowerController').properties.retrievable, false);
    assert.ok(!endpoints.some(d => d.endpointId === 'pc2::sleep'));
  });
  await check('Alexa shutdown and both sleep switch directives dispatch with ACK', async () => {
    for (const [id, name, action] of [['pc1', 'TurnOff', 'shutdown'], ['pc1::sleep', 'TurnOn', 'sleep'], ['pc1::sleep', 'TurnOff', 'sleep']]) {
      const r = await directive('Alexa.PowerController', name, id); assert.equal(r.event.header.name, 'Response'); assert.equal(pc1.commands.at(-1).action, action); assert.equal(r.event.header.correlationToken, 'test-correlation');
    }
  });
  await check('Alexa live ReportState and unknown endpoints', async () => {
    const r = await directive('Alexa', 'ReportState', 'pc1'); assert.equal(r.event.header.name, 'StateReport'); assert.equal(r.context.properties[0].value, 'ON'); assert.equal(r.context.properties[1].value.value, 'OK');
    assert.equal((await directive('Alexa.PowerController', 'TurnOff', 'missing')).event.payload.type, 'NO_SUCH_ENDPOINT');
    assert.equal((await directive('Alexa.PowerController', 'TurnOn', 'pc2::sleep')).event.payload.type, 'NO_SUCH_ENDPOINT');
  });
  await check('negative ACK produces endpoint unreachable', async () => {
    pc1.success = false; assert.equal((await directive('Alexa.PowerController', 'TurnOff', 'pc1')).event.payload.type, 'ENDPOINT_UNREACHABLE'); pc1.success = true;
  });
  await check('four-second ACK timeout ignores ACK from another agent', async () => {
    pc1.ack = false; const count = pc1.commands.length, started = Date.now(); const pending = directive('Alexa.PowerController', 'TurnOff', 'pc1');
    await until(() => pc1.commands.length > count); pc2.ws.send(JSON.stringify({ type: 'ack', command_id: pc1.commands.at(-1).command_id, success: true }));
    assert.equal((await pending).event.payload.type, 'ENDPOINT_UNREACHABLE'); assert.ok(Date.now() - started >= 3800); pc1.ack = true;
  });
  await check('remote local command and shared activity', async () => {
    assert.equal((await rpc(pc2, { type: 'action', device_id: 'pc1', action: 'sleep' })).success, true);
    assert.equal(pc1.commands.at(-1).action, 'sleep');
    await until(() => pc2.messages.some(m => m.type === 'snapshot' && m.activity.some(a => a.source === 'local' && a.action === 'sleep')));
  });
  await check('probe handshake does not replace live PC connection', async () => {
    const probe = await agent('pc1', true); probe.ws.close(1000); assert.equal((await directive('Alexa', 'ReportState', 'pc1')).context.properties[0].value, 'ON');
  });
  pc1.ws.close(1000); await new Promise(r => setTimeout(r, 100));
  await check('offline state and LAN backup wake', async () => {
    const report = await directive('Alexa', 'ReportState', 'pc1'); assert.equal(report.context.properties[0].value, 'OFF'); assert.equal(report.context.properties[1].value.value, 'UNREACHABLE');
    assert.equal((await directive('Alexa.PowerController', 'TurnOff', 'pc1')).event.payload.type, 'ENDPOINT_UNREACHABLE');
    assert.equal((await directive('Alexa.PowerController', 'TurnOn', 'pc1')).event.header.name, 'Response'); assert.equal(pc2.commands.at(-1).action, 'wake');
  });
  await check('AcceptGrant exchanges and stores Amazon event credentials', async () => {
    const r = await directive('Alexa.Authorization', 'AcceptGrant', null, { grant: { type: 'OAuth2.AuthorizationCode', code: 'amazon-code' }, grantee: { type: 'BearerToken', token: access } });
    assert.equal(r.event.header.name, 'AcceptGrant.Response'); assert.equal(exchanges[0].code, 'amazon-code');
  });
  await check('Echo wake sends DeferredResponse, WakeUp and final Response; refreshes LWA', async () => {
    events = []; assert.equal((await directive('Alexa.PowerController', 'TurnOn', 'pc1')).event.header.name, 'DeferredResponse');
    await until(() => events.length >= 2); assert.deepEqual(events.map(e => e.event.header.name), ['WakeUp', 'Response']);
    assert.equal(exchanges.at(-1).grant_type, 'refresh_token');
  });
  pc2.ws.close(1000); await new Promise(r => setTimeout(r, 100));
  await check('Echo wake works with no online Windows relay', async () => {
    events = []; await directive('Alexa.PowerController', 'TurnOn', 'pc1'); await until(() => events.length >= 2); assert.equal(events[1].event.header.name, 'Response');
  });
  await check('failed Echo wake returns asynchronous error', async () => {
    events = []; rejectGateway = true; await directive('Alexa.PowerController', 'TurnOn', 'pc1'); await until(() => events.length >= 2); assert.equal(events[1].event.payload.type, 'ENDPOINT_UNREACHABLE'); rejectGateway = false;
  });
  const admin = await agent('admin');
  await check('delete and clear synchronize without stale device resurrection', async () => {
    assert.equal((await rpc(admin, { type: 'delete', device_id: 'pc2' })).success, true);
    assert.equal((await directive('Alexa.Discovery', 'Discover')).event.payload.endpoints.length, 2);
    assert.equal((await rpc(admin, { type: 'clear' })).success, true);
    await until(() => admin.messages.some(m => m.type === 'snapshot' && m.activity.length === 0));
  });
  await check('Lambda proxy preserves payload and headers through Worker discovery and power dispatch', async () => {
    const { handler } = await import('../../aws-lambda-proxy/index.mjs');
    const original = globalThis.fetch; const oldUrl = process.env.WORKER_URL, oldSecret = process.env.LAMBDA_SHARED_SECRET;
    const target = await agent('pc1'); let expected, forwarded = 0;
    try {
      process.env.WORKER_URL = 'https://bridge.test'; process.env.LAMBDA_SHARED_SECRET = secrets.LAMBDA_SHARED_SECRET;
      globalThis.fetch = async (url, init) => {
        assert.equal(url.toString(), 'https://bridge.test/alexa'); assert.equal(init.method, 'POST');
        assert.equal(init.headers['x-lambda-secret'], secrets.LAMBDA_SHARED_SECRET); assert.equal(init.headers['content-type'], 'application/json');
        assert.equal(init.body, JSON.stringify(expected)); assert.ok(init.signal instanceof AbortSignal); forwarded++;
        return mf.dispatchFetch(url.toString(), init);
      };
      const invoke = async (namespace, name, id) => {
        expected = { directive: { header: { namespace, name, payloadVersion: '3', messageId: randomUUID(), correlationToken: 'lambda-correlation' },
          payload: id ? {} : { scope: { type: 'BearerToken', token: access } },
          ...(id ? { endpoint: { endpointId: id, scope: { type: 'BearerToken', token: access }, cookie: { preserved: 'عربي & + test' } } } : {}) } };
        return handler(expected);
      };
      const discovery = await invoke('Alexa.Discovery', 'Discover'); assert.equal(discovery.event.header.name, 'Discover.Response');
      assert.deepEqual(discovery.event.payload.endpoints.map(d => d.endpointId).sort(), ['pc1', 'pc1::sleep']);
      const online = await invoke('Alexa.PowerController', 'TurnOn', 'pc1'); assert.equal(online.context.properties[0].value, 'ON');
      for (const [id, name, action] of [['pc1', 'TurnOff', 'shutdown'], ['pc1::sleep', 'TurnOn', 'sleep'], ['pc1::sleep', 'TurnOff', 'sleep']]) {
        const result = await invoke('Alexa.PowerController', name, id);
        assert.equal(result.event.header.name, 'Response'); assert.equal(result.event.header.correlationToken, 'lambda-correlation');
        assert.equal(target.commands.at(-1).action, action); assert.equal(target.commands.at(-1).device_id, 'pc1');
      }
      assert.equal((await invoke('Alexa', 'ReportState', 'pc1')).event.header.name, 'StateReport'); assert.equal(forwarded, 6);
      process.env.LAMBDA_SHARED_SECRET = 'wrong';
      globalThis.fetch = (url, init) => mf.dispatchFetch(url.toString(), init);
      const denied = await handler(expected); assert.equal(denied.event.payload.type, 'INTERNAL_ERROR'); assert.equal(denied.event.endpoint.endpointId, 'pc1');
      globalThis.fetch = async () => { throw new Error('Offline'); };
      const failed = await handler(expected); assert.equal(failed.event.payload.type, 'INTERNAL_ERROR'); assert.equal(failed.event.header.correlationToken, 'lambda-correlation');
    } finally { target.ws.close(1000); globalThis.fetch = original; if (oldUrl === undefined) delete process.env.WORKER_URL; else process.env.WORKER_URL = oldUrl; if (oldSecret === undefined) delete process.env.LAMBDA_SHARED_SECRET; else process.env.LAMBDA_SHARED_SECRET = oldSecret; }
  });
  await check('Link with Amazon: trusted PC links Alexa, new PC receives the passphrase only after owner consent', async () => {
    const json = (body, auth) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) });
    const session = async auth => { const r = await call('/link/session', json({ name: 'Office PC' }, auth)); assert.equal(r.status, 200); return r.json(); };
    const poll = async (s, secret = s.poll) => (await call('/link/poll', json({ session: s.session, poll: secret }))).json();
    const callback = async (s, code) => {
      const start = await call(new URL(s.url).pathname + new URL(s.url).search); assert.equal(start.status, 302);
      const amazon = new URL(start.headers.get('location'));
      assert.equal(amazon.origin + amazon.pathname, 'https://www.amazon.com/ap/oa'); assert.equal(amazon.searchParams.get('client_id'), secrets.LWA_CLIENT_ID);
      assert.equal(amazon.searchParams.get('scope'), 'alexa::skills:account_linking'); assert.equal(amazon.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(amazon.searchParams.get('redirect_uri'), 'https://bridge.test/link/callback'); assert.equal(amazon.searchParams.get('state'), s.session);
      return call(`/link/callback?${new URLSearchParams({ code, state: s.session })}`);
    };
    // A stranger without the passphrase cannot enable the skill before the owner links.
    const early = await session(); assert.equal(early.trusted, false);
    assert.equal((await callback(early, 'code-before-owner')).status, 400); assert.equal((await poll(early)).status, 'error'); assert.equal(a2a.posts.length, 0);
    // The connected PC (holds API_SECRET) links Alexa in one consent.
    const trusted = await session(secrets.API_SECRET); assert.equal(trusted.trusted, true);
    assert.equal((await poll(trusted, 'wrong')).status, 'expired'); assert.equal((await poll(trusted)).status, 'pending');
    const linked = await callback(trusted, 'owner-code'); assert.equal(linked.status, 200); assert.match(await linked.text(), /Alexa linked/);
    assert.equal(a2a.posts.length, 1); assert.deepEqual(a2a.redeemed, [200]);
    assert.deepEqual(await poll(trusted), { status: 'linked' }); assert.equal((await poll(trusted)).status, 'expired');
    // A new PC signs in with the same Amazon account, confirms, and receives the passphrase.
    const fresh = await session(); const ask = await callback(fresh, 'fresh-code'); const html = await ask.text();
    assert.equal(ask.status, 200); assert.match(html, /Office PC/); assert.equal((await poll(fresh)).status, 'pending'); assert.equal(a2a.posts.length, 1);
    const nonce = html.match(/name="n" value="([^"]+)"/)[1];
    assert.equal((await call('/link/confirm', form({ s: fresh.session, n: 'forged' }))).status, 400);
    assert.equal((await call('/link/confirm', form({ s: fresh.session, n: nonce }))).status, 200);
    assert.deepEqual(await poll(fresh), { status: 'linked', api_secret: secrets.API_SECRET });
    // A different Amazon account is refused and never receives the passphrase.
    const other = await session(); const refused = await callback(other, 'stranger');
    assert.equal(refused.status, 400); const result = await poll(other); assert.equal(result.status, 'error'); assert.equal(result.api_secret, undefined);
    assert.equal((await call('/link/start?s=not-a-session')).status, 400);
  });
  await check('Worker reload preserves registered devices and verifiable OAuth tokens', async () => {
    for (const ws of clients) { try { ws.close(1000); } catch {} }
    await mf.setOptions({ ...options, script: bundle.outputFiles[0].text + '\n// Reload verification' });
    assert.equal((await directive('Alexa.Discovery', 'Discover')).event.payload.endpoints.length, 2);
    const init = form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }); init.headers.authorization = basic;
    assert.equal((await call('/oauth/token', init)).status, 200);
  });
  console.log(`\n${passed} passed; 0 failed. Real Worker/Durable Object runtime, simulated Windows agents and Amazon gateway. No OS power commands executed.`);
} catch (error) { console.error(`FAIL after ${passed} passed:`, error); process.exitCode = 1; }
finally { for (const ws of clients) { try { ws.close(1000); } catch {} } await mf.dispose(); }
