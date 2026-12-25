/**
 * Bearer tokens for Ollama lanes behind a token door (PET-965). LLM_LANE_AUTH is `origin=token,...`, for
 * example `http://192.168.50.246:11444=<token>`. A token goes only to the exact origin it names, so it can
 * never reach another host or port.
 */
import { ConfigError } from '../config';

const MIN_TOKEN = 24;

/** Anything malformed throws: a skipped entry would leave that lane answering 401. No value is echoed. */
export function parseLaneAuth(raw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  const text = raw?.trim();
  if (!text) return out;
  for (const [n, part] of text.split(',').entries()) {
    const bad = (why: string) => new ConfigError(`LLM_LANE_AUTH: entry ${n + 1} ${why}`);
    const i = part.indexOf('=');
    if (i < 1) throw bad('is not in origin=token form');
    const origin = part.slice(0, i).trim();
    const token = part.slice(i + 1).trim();
    if (!/^https?:\/\/[^/\s?#@]+$/.test(origin) || !URL.canParse(origin)) throw bad('needs an origin such as http://host:port');
    // Printable ASCII only: a header can't carry anything else, and every call would throw.
    if (token.length < MIN_TOKEN || !/^[\x21-\x7e]+$/.test(token)) throw bad(`needs a token of ${MIN_TOKEN} or more printable ASCII characters`);
    const key = new URL(origin).origin;
    if (out.has(key)) throw bad('repeats an origin');
    out.set(key, token);
  }
  return out;
}

/** `base`, with the bearer added to a request for a listed origin. A request that has its own keeps it. */
export function laneFetch(tokens: Map<string, string>, base: typeof fetch): typeof fetch {
  const send = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const token = URL.canParse(url) ? tokens.get(new URL(url).origin) : undefined;
    if (!token) return base(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has('authorization')) headers.set('authorization', `Bearer ${token}`);
    // A redirect could carry the request off the lane, so it fails instead.
    return base(input, { ...init, headers, redirect: 'error' });
  };
  return Object.assign(send, { preconnect: base.preconnect }) as typeof fetch;
}
