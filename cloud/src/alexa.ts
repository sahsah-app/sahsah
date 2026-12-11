import type { Env } from './index';
import { verify } from './oauth';
import { Hub, validMac, type Device } from './hub';
type Directive = { header: { namespace: string; name: string; messageId: string; correlationToken?: string; payloadVersion: string }; endpoint?: { endpointId: string; scope?: { token: string } }; payload: any };
type Grant = { access_token: string; refresh_token: string; expires: number };
function event(d: Directive, namespace: string, name: string, payload: unknown = {}, endpoint = true): any {
  return { event: { header: { namespace, name, payloadVersion: '3', messageId: crypto.randomUUID(), ...(d.header.correlationToken ? { correlationToken: d.header.correlationToken } : {}) }, ...(endpoint && d.endpoint ? { endpoint: d.endpoint } : {}), payload } };
}
const error = (d: Directive, type: string, message: string) => event(d, 'Alexa', 'ErrorResponse', { type, message });
const property = (namespace: string, name: string, value: unknown) => ({ namespace, name, value, timeOfSample: new Date().toISOString(), uncertaintyInMilliseconds: 500 });
function response(d: Directive, power: string, online: boolean, name = 'Response') {
  return { ...event(d, 'Alexa', name), context: { properties: [property('Alexa.PowerController', 'powerState', power), ...(!d.endpoint?.endpointId.endsWith('::sleep') ? [property('Alexa.EndpointHealth', 'connectivity', { value: online ? 'OK' : 'UNREACHABLE' })] : [])] } };
}
const capability = (name: string, properties?: unknown) => ({ type: 'AlexaInterface', interface: name, version: '3', ...(properties ? { properties } : {}) });
const properties = (name: string, retrievable: boolean) => ({ supported: [{ name }], retrievable, proactivelyReported: false });
function endpoints(d: Device) {
  const common = { manufacturerName: 'Sahsah', description: 'Personal Windows PC', cookie: {} };
  const main = { ...common, endpointId: d.id, friendlyName: d.alexa_name || d.name, displayCategories: ['COMPUTER'], capabilities: [capability('Alexa'), capability('Alexa.PowerController', properties('powerState', true)), capability('Alexa.EndpointHealth', properties('connectivity', true)), ...(validMac(d.mac_address) ? [{ ...capability('Alexa.WakeOnLANController'), configuration: { MACAddresses: [d.mac_address] } }] : [])] };
  return [main, ...(d.sleep_endpoint_enabled ? [{ ...common, endpointId: `${d.id}::sleep`, friendlyName: `${d.alexa_name || d.name} Sleep`, displayCategories: ['SWITCH'], capabilities: [capability('Alexa'), capability('Alexa.PowerController', properties('powerState', false))] }] : [])];
}
async function exchange(env: Env, hub: Hub, data: Record<string, string>): Promise<Grant> {
  if (!env.LWA_CLIENT_ID || !env.LWA_CLIENT_SECRET) throw new Error('Configure Alexa event credentials');
  const res = await fetch('https://api.amazon.com/auth/o2/token', { method: 'POST', body: new URLSearchParams({ ...data, client_id: env.LWA_CLIENT_ID, client_secret: env.LWA_CLIENT_SECRET }), signal: AbortSignal.timeout(5000) });
  const value = await res.json() as any;
  if (!res.ok || !value.access_token || !Number.isFinite(value.expires_in)) throw new Error('Amazon token exchange failed');
  const grant = { access_token: value.access_token, refresh_token: value.refresh_token || data.refresh_token, expires: Date.now() + value.expires_in * 1000 };
  if (!grant.refresh_token) throw new Error('Amazon omitted refresh token');
  await hub.storage.put('alexa-grant', grant); return grant;
}
async function sendEvent(env: Env, hub: Hub, message: any) {
  let grant = await hub.storage.get<Grant>('alexa-grant');
  if (!grant) throw new Error('Relink Alexa to grant event permissions');
  if (grant.expires < Date.now() + 60000) grant = await exchange(env, hub, { grant_type: 'refresh_token', refresh_token: grant.refresh_token });
  const url = env.ALEXA_EVENT_URL || 'https://api.amazonalexa.com/v3/events';
  if (!['https://api.amazonalexa.com/v3/events', 'https://api.eu.amazonalexa.com/v3/events', 'https://api.fe.amazonalexa.com/v3/events'].includes(url)) throw new Error('Invalid Alexa event region');
  for (let attempt = 0; attempt < 2; attempt++) {
    if (message.event.endpoint) message.event.endpoint.scope = { type: 'BearerToken', token: grant.access_token };
    const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${grant.access_token}`, 'content-type': 'application/json' }, body: JSON.stringify(message), signal: AbortSignal.timeout(5000) });
    if (res.ok) return;
    if (res.status !== 401 || attempt) throw new Error(`Alexa event rejected (${res.status})`);
    grant = await exchange(env, hub, { grant_type: 'refresh_token', refresh_token: grant.refresh_token });
  }
}
async function wake(d: Directive, env: Env, hub: Hub, device: Device) {
  const backup = hub.command(device.id, 'wake', 'alexa');
  let ok = false;
  try {
    const message = event(d, 'Alexa.WakeOnLANController', 'WakeUp');
    message.context = { properties: [property('Alexa.PowerController', 'powerState', 'OFF')] };
    await sendEvent(env, hub, message); ok = true;
  } catch { /* The online LAN peer is the independent fallback. */ }
  ok = await backup || ok;
  try { await sendEvent(env, hub, ok ? response(d, 'ON', true) : error(d, 'ENDPOINT_UNREACHABLE', 'Neither Echo nor a LAN peer accepted wake')); }
  catch { await hub.log(device.name, 'error', 'cloud', false, 'Alexa final wake response failed; check event credentials'); }
  await hub.log(device.name, 'turn_on', 'alexa', ok, ok ? 'Wake packet requested (boot not yet confirmed)' : 'Wake failed');
}
export async function alexa(req: Request, env: Env, hub: Hub, ctx: DurableObjectState): Promise<Response> {
  const text = await req.text();
  if (text.length > 32768) return new Response('Request too large', { status: 413 });
  let d: Directive;
  try { d = JSON.parse(text).directive; if (!d?.header || !d.payload) throw new Error(); }
  catch { return new Response('Invalid directive', { status: 400 }); }
  const { namespace, name } = d.header;
  if (!await verify(env, d.endpoint?.scope?.token || d.payload.scope?.token || d.payload.grantee?.token))
    return Response.json(error(d, 'INVALID_AUTHORIZATION_CREDENTIAL', 'Account linking token is invalid or expired'));
  if (d.header.payloadVersion !== '3') return Response.json(error(d, 'INVALID_DIRECTIVE', 'Expected v3'));
  if (namespace === 'Alexa.Authorization' && name === 'AcceptGrant') {
    try {
      if (d.payload.grant?.type !== 'OAuth2.AuthorizationCode' || typeof d.payload.grant.code !== 'string') throw new Error();
      await exchange(env, hub, { grant_type: 'authorization_code', code: d.payload.grant.code });
      return Response.json(event(d, namespace, 'AcceptGrant.Response', {}, false));
    } catch { return Response.json(event(d, namespace, 'ErrorResponse', { type: 'ACCEPT_GRANT_FAILED', message: 'Check Alexa event credentials and relink' }, false)); }
  }
  if (namespace === 'Alexa.Discovery' && name === 'Discover') return Response.json(event(d, namespace, 'Discover.Response', { endpoints: (await hub.devices()).flatMap(endpoints) }, false));
  const endpointId = d.endpoint?.endpointId || '', sleep = endpointId.endsWith('::sleep');
  const id = sleep ? endpointId.slice(0, -7) : endpointId;
  const device = (await hub.devices()).find(v => v.id === id);
  if (!device || (sleep && !device.sleep_endpoint_enabled)) return Response.json(error(d, 'NO_SUCH_ENDPOINT', 'Unknown PC'));
  if (namespace === 'Alexa' && name === 'ReportState' && !sleep) return Response.json(response(d, hub.socket(id) ? 'ON' : 'OFF', !!hub.socket(id), 'StateReport'));
  if (namespace !== 'Alexa.PowerController' || !['TurnOn', 'TurnOff'].includes(name)) return Response.json(error(d, 'INVALID_DIRECTIVE', 'Unsupported directive'));
  if (!sleep && name === 'TurnOn') {
    if (hub.socket(id)) return Response.json(response(d, 'ON', true));
    if (validMac(device.mac_address) && await hub.storage.get('alexa-grant')) {
      ctx.waitUntil(wake(d, env, hub, device));
      return Response.json(event(d, 'Alexa', 'DeferredResponse', { estimatedDeferralInSeconds: 10 }, false));
    }
    const ok = await hub.command(id, 'wake', 'alexa');
    return Response.json(ok ? response(d, 'ON', true) : error(d, 'ENDPOINT_UNREACHABLE', 'No LAN peer; enable Alexa event permissions and relink'));
  }
  const ok = await hub.command(id, sleep ? 'sleep' : 'shutdown', 'alexa');
  return Response.json(ok ? response(d, sleep && name === 'TurnOn' ? 'ON' : 'OFF', true) : error(d, 'ENDPOINT_UNREACHABLE', 'PC did not acknowledge within four seconds'));
}
