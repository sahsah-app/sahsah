import { equal } from './oauth';
export { Hub } from './hub';
export interface Env {
  HUB: DurableObjectNamespace;
  API_SECRET: string; OAUTH_CLIENT_ID: string; OAUTH_CLIENT_SECRET: string; LAMBDA_SHARED_SECRET: string;
  OAUTH_REDIRECT_URIS: string; LWA_CLIENT_ID?: string; LWA_CLIENT_SECRET?: string; ALEXA_EVENT_URL?: string;
  ALEXA_SKILL_ID?: string; ALEXA_SKILL_STAGE?: string;
}
const routes = ['/oauth/authorize', '/oauth/token', '/alexa', '/ws', '/link/session', '/link/start', '/link/callback', '/link/confirm', '/link/poll'];
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/health' && request.method === 'GET') return Response.json({ ok: true, version: '2.0.0' });
    if (!routes.includes(path)) return new Response('Not found', { status: 404 });
    if (!env.API_SECRET || !env.OAUTH_CLIENT_SECRET || !env.OAUTH_CLIENT_ID || !env.LAMBDA_SHARED_SECRET)
      return new Response('Configure Worker secrets', { status: 503 });
    if (path === '/ws' && !await equal(request.headers.get('Authorization') || '', `Bearer ${env.API_SECRET}`))
      return new Response('Unauthorized', { status: 401 });
    if (path === '/alexa' && !await equal(request.headers.get('x-lambda-secret') || '', env.LAMBDA_SHARED_SECRET))
      return new Response('Unauthorized', { status: 401 });
    const stub = env.HUB.get(env.HUB.idFromName('home'));
    return stub.fetch(request);
  }
};
