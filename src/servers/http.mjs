// The one HTTP client of the server drivers. Reads are retried; a write is sent once, because an order costs money.
const nap = (ms) => new Promise((r) => setTimeout(r, ms));
export const fail = (code, message, extra) => Object.assign(new Error(message), { code }, extra);
export const MARKER = /^cc-[0-9a-f]{8}-[0-9a-f]{8}$/;

const CODES = { 401: 'no_key', 402: 'payment_required', 403: 'forbidden', 404: 'not_found', 429: 'rate_limited' };

/**
 * @param {{ name: string, base: string, headers: (req: { method: string, url: string, body?: string }) => Promise<object> | object, secrets?: () => string[], fetchFn?: typeof fetch, sleep?: (ms: number) => Promise<void>, signal?: AbortSignal, timeoutMs?: number, encode?: (body: any) => string, parse?: (raw: string) => any, codeOf?: (status: number, body: any) => string | undefined, readOnly?: boolean }} o
 *   `headers` signs one request. `encode` and `parse` replace JSON for an API that speaks forms and XML. `codeOf` reads a provider's own error body, for example to tell "out of stock" from "bad request".
 *   `readOnly` is for an API whose POST requests only read, so that they are retried too.
 * @returns {(method: string, path: string, body?: any) => Promise<any>} resolves the parsed JSON, or undefined for an empty answer
 */
export function client({ name, base, headers, secrets = () => [], fetchFn = fetch, sleep = nap, signal, timeoutMs = 30_000, codeOf, encode = JSON.stringify, parse = JSON.parse, readOnly = false }) {
  const hide = (s) => secrets().filter(Boolean).reduce((t, k) => t.replaceAll(k, '[hidden]'), String(s ?? ''));
  return async function request(method, path, body) {
    const url = base + path;
    const data = body === undefined ? undefined : encode(body);
    for (let n = 0; ; n++) {
      const again = (method === 'GET' || readOnly) && n < 3;
      let sent = false, res, raw;
      try {
        const h = await headers({ method, url, body: data });
        const limit = AbortSignal.timeout(timeoutMs);
        sent = true;
        res = await fetchFn(url, { method, body: data, redirect: 'error', signal: signal ? AbortSignal.any([signal, limit]) : limit, headers: { accept: 'application/json', ...(data !== undefined && { 'content-type': 'application/json' }), ...h } });
        raw = await res.text();
      } catch (e) {
        if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR', ...(!sent && { ordered: false }) });
        if (!sent) throw Object.assign(e, { ordered: false }); // signing failed: a login error already has its code
        if (again) { await sleep(500 * 2 ** n); continue; }
        throw fail('transient', `The connection to ${name} failed: ${hide(e.cause?.code ?? e.message)}.`);
      }
      let json;
      try { json = raw ? parse(raw) : undefined; } catch { /* handled below */ }
      if (res.ok) {
        if (raw && json === undefined) throw fail('transient', `${name} sent an answer that ${parse === JSON.parse ? 'is not JSON' : 'cannot be read'}.`);
        return json;
      }
      if (again && (res.status === 429 || res.status >= 500)) {
        await sleep(Math.min(30_000, Number(res.headers.get('retry-after')) * 1000 || 500 * 2 ** n));
        continue;
      }
      // A 404 page of a gateway does not say that a server is gone.
      const lost = res.status === 404 && raw && json === undefined ? 'transient' : undefined;
      const code = codeOf?.(res.status, json) ?? lost ?? CODES[res.status] ?? (res.status >= 500 || res.status === 408 ? 'transient' : 'bad_request');
      const why = json?.message ?? json?.error?.message ?? json?.error ?? json?.detail;
      throw fail(code, `${name} answered HTTP ${res.status}${why ? `: ${hide(typeof why === 'string' ? why : JSON.stringify(why)).slice(0, 300)}` : ''}.`, {
        status: res.status, ...(res.status < 500 && res.status !== 408 && res.status !== 409 && { ordered: false }),
      });
    }
  };
}
