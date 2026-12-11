import { DurableObject } from 'cloudflare:workers';
import type { Env } from './index';
import { oauth } from './oauth';
import { alexa } from './alexa';
import { link } from './link';
export interface Device {
  id: string; name: string; alexa_name: string; mac_address: string; connection_type: 'ethernet' | 'wifi';
  is_this_pc: boolean; status: string; sleep_endpoint_enabled: boolean; last_seen: string | null;
}
export interface Activity { id: string; timestamp: string; device_name: string; action: string; source: string; success: boolean; message: string }
export const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id);
export const validMac = (mac: unknown): mac is string => typeof mac === 'string' && /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac);
export class Hub extends DurableObject<Env> {
  pending = new Map<string, { ws: WebSocket; finish: (ok: boolean) => void }>();
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }
  get storage() { return this.ctx.storage; }
  sockets() { return this.ctx.getWebSockets().filter(ws => ws.readyState === 1); }
  socket(id: string) { return this.sockets().find(ws => ws.deserializeAttachment()?.id === id && !ws.deserializeAttachment()?.probe); }
  async devices(): Promise<Device[]> {
    return [...(await this.storage.list<Device>({ prefix: 'device:' })).values()].map(d => ({ ...d, is_this_pc: false, status: this.socket(d.id) ? 'online' : d.status === 'sleeping' ? 'sleeping' : 'offline' }));
  }
  async snapshot() { return { type: 'snapshot', devices: await this.devices(), activity: await this.storage.get<Activity[]>('activity') || [] }; }
  async broadcast() {
    const text = JSON.stringify(await this.snapshot());
    for (const ws of this.sockets()) { try { ws.send(text); } catch { ws.close(1011, 'Send failed'); } }
  }
  async log(device: string, action: string, source: string, success: boolean, message: string) {
    await this.storage.transaction(async tx => {
      const entries = await tx.get<Activity[]>('activity') || [];
      entries.unshift({ id: crypto.randomUUID(), timestamp: new Date().toISOString(), device_name: device, action, source, success, message });
      await tx.put('activity', entries.slice(0, 100));
    });
    await this.broadcast();
  }
  async dispatch(ws: WebSocket | undefined, action: string, device: Device): Promise<boolean> {
    if (!ws) return false;
    const command_id = crypto.randomUUID();
    return new Promise(resolve => {
      const timer = setTimeout(() => finish(false), 4000);
      const finish = (ok: boolean) => { clearTimeout(timer); this.pending.delete(command_id); resolve(ok); };
      this.pending.set(command_id, { ws, finish });
      try { ws.send(JSON.stringify({ type: 'command', command_id, action, device_id: device.id, mac_address: device.mac_address })); }
      catch { finish(false); }
    });
  }
  async command(id: string, action: string, source: string): Promise<boolean> {
    const device = await this.storage.get<Device>(`device:${id}`);
    if (!device || !['wake', 'sleep', 'shutdown'].includes(action)) return false;
    const registered = new Set((await this.devices()).map(d => d.id));
    const ws = action === 'wake' ? this.sockets().find(s => s.deserializeAttachment()?.id !== id && registered.has(s.deserializeAttachment()?.id) && !s.deserializeAttachment()?.probe) : this.socket(id);
    const ok = action === 'wake' && this.socket(id) ? true : await this.dispatch(ws, action, device);
    if (ok && action !== 'wake') await this.storage.put(`device:${id}`, { ...device, status: action === 'sleep' ? 'sleeping' : 'offline' });
    await this.log(device.name, action === 'wake' ? 'turn_on' : action === 'shutdown' ? 'turn_off' : 'sleep', source, ok, ok ? `${action} accepted` : `${action}: no agent acknowledgement`);
    return ok;
  }
  async fetch(req: Request): Promise<Response> {
    try {
      const path = new URL(req.url).pathname;
      if (path.startsWith('/oauth/')) return oauth(req, this.env, this.storage);
      if (path.startsWith('/link/')) return link(req, this.env, this.storage);
      if (path === '/alexa') return req.method === 'POST' ? alexa(req, this.env, this, this.ctx) : new Response('Method not allowed', { status: 405 });
      const id = req.headers.get('x-device-id'), probe = req.headers.get('x-probe') === '1';
      if (req.method !== 'GET' || req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('WebSocket required', { status: 426 });
      if (!validId(id)) return new Response('Invalid device id', { status: 400 });
      if (!probe) this.socket(id)?.close(4001, 'Replaced by new connection');
      const [client, server] = Object.values(new WebSocketPair());
      server.serializeAttachment({ id, probe }); this.ctx.acceptWebSocket(server);
      if (!probe) {
        const d = await this.storage.get<Device>(`device:${id}`);
        if (d) await this.storage.put(`device:${id}`, { ...d, status: 'online', last_seen: new Date().toISOString() });
      }
      await this.broadcast();
      return new Response(null, { status: 101, webSocket: client });
    } catch { return Response.json({ error: 'Invalid request or service failure' }, { status: 400 }); }
  }
  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    let m: any;
    try {
      if (typeof raw !== 'string' || raw.length > 32768) throw new Error('Invalid message');
      m = JSON.parse(raw);
      if (m.type === 'ack') { const p = this.pending.get(m.command_id); if (p?.ws === ws) p.finish(m.success === true); return; }
      if (ws.deserializeAttachment()?.probe) return;
      if (!validId(m.request_id)) throw new Error('Invalid request id');
      if (m.type === 'upsert') {
        const d = m.device as Device;
        if (!d || !validId(d.id) || typeof d.name !== 'string' || !d.name.trim() || d.name.length > 128 || typeof d.alexa_name !== 'string' || d.alexa_name.length > 128 || !validMac(d.mac_address) || !['ethernet', 'wifi'].includes(d.connection_type) || typeof d.sleep_endpoint_enabled !== 'boolean') throw new Error('Invalid device');
        if (!(await this.storage.get(`device:${d.id}`)) && (await this.devices()).length >= 32) throw new Error('Maximum 32 PCs');
        await this.storage.put(`device:${d.id}`, { id: d.id, name: d.name, alexa_name: d.alexa_name, mac_address: d.mac_address, connection_type: d.connection_type, sleep_endpoint_enabled: d.sleep_endpoint_enabled, is_this_pc: false, status: this.socket(d.id) ? 'online' : 'offline', last_seen: new Date().toISOString() });
      } else if (m.type === 'delete' && validId(m.device_id)) {
        await this.storage.delete(`device:${m.device_id}`);
      } else if (m.type === 'clear') await this.storage.put('activity', []);
      else if (m.type === 'activity') {
        const e = m.entry as Activity;
        if (!e || !validId(e.id) || typeof e.device_name !== 'string' || e.device_name.length > 128 || typeof e.message !== 'string' || e.message.length > 1024 || !['turn_on', 'turn_off', 'sleep', 'sync', 'error'].includes(e.action) || typeof e.success !== 'boolean') throw new Error('Invalid activity');
        await this.storage.transaction(async tx => {
          const entries = await tx.get<Activity[]>('activity') || [];
          if (!entries.some(v => v.id === e.id)) entries.unshift({ ...e, timestamp: new Date().toISOString(), source: 'local' });
          await tx.put('activity', entries.slice(0, 100));
        });
      }
      else if (m.type === 'action') {
        if (!await this.command(m.device_id, m.action, 'local')) throw new Error('PC unreachable or command failed');
      } else if (m.type !== 'sync') throw new Error('Unknown message');
      ws.send(JSON.stringify({ type: 'result', request_id: m.request_id, success: true }));
      await this.broadcast();
    } catch (e) { ws.send(JSON.stringify({ type: 'result', request_id: m?.request_id || '', success: false, message: e instanceof Error ? e.message : 'Invalid message' })); }
  }
  async webSocketClose(ws: WebSocket, code: number) {
    try { ws.close(code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000); } catch { /* already closed */ }
    for (const p of this.pending.values()) if (p.ws === ws) p.finish(false);
    await this.broadcast();
  }
  async webSocketError(ws: WebSocket) { await this.webSocketClose(ws, 1011); }
}
