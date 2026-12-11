export const handler = async (event) => {
  const { WORKER_URL, LAMBDA_SHARED_SECRET } = process.env;
  const directive = event?.directive;
  try {
    const base = new URL(WORKER_URL);
    if (base.protocol !== 'https:' || !LAMBDA_SHARED_SECRET) throw new Error('Configure Lambda environment');
    const response = await fetch(new URL('/alexa', base), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-lambda-secret': LAMBDA_SHARED_SECRET },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(7000)
    });
    if (!response.ok) throw new Error(`Sahsah HTTP ${response.status}`);
    return await response.json();
  } catch {
    return { event: {
      header: { namespace: 'Alexa', name: 'ErrorResponse', payloadVersion: '3', messageId: crypto.randomUUID(),
        ...(directive?.header?.correlationToken ? { correlationToken: directive.header.correlationToken } : {}) },
      ...(directive?.endpoint ? { endpoint: directive.endpoint } : {}),
      payload: { type: 'INTERNAL_ERROR', message: 'Sahsah cloud is unavailable' }
    } };
  }
};
