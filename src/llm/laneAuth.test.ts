import { describe, expect, test } from 'bun:test';
import { ConfigError } from '../config';
import { laneFetch, parseLaneAuth } from './laneAuth';

const token = 'a'.repeat(32);
const auth = parseLaneAuth(`http://lane:11444=${token}`);
const seen = async (url: string, init?: RequestInit) => {
  let got: RequestInit | undefined;
  await laneFetch(auth, (async (_u: unknown, i?: RequestInit) => ((got = i), new Response())) as unknown as typeof fetch)(url, init);
  return got;
};
const bearer = (i?: RequestInit) => new Headers(i?.headers).get('authorization');

describe('lane auth', () => {
  test('adds the bearer for the exact origin, keeps other headers and refuses redirects', async () => {
    const i = await seen('http://lane:11444/api/chat', { headers: { 'content-type': 'application/json' } });
    expect(bearer(i)).toBe(`Bearer ${token}`);
    expect(new Headers(i?.headers).get('content-type')).toBe('application/json');
    expect(i?.redirect).toBe('error');
  });
  test('adds nothing for another port, host or scheme', async () => {
    for (const url of ['http://lane:11434/api/chat', 'http://other:11444/api/chat', 'https://lane:11444/api/chat', 'http://lane:11444.evil/x']) expect(bearer(await seen(url))).toBeNull();
  });
  test('leaves a request that has its own authorization', async () => {
    expect(bearer(await seen('http://lane:11444/x', { headers: { authorization: 'Bearer mine' } }))).toBe('Bearer mine');
  });
  test('a bad entry stops startup and never echoes the token', () => {
    for (const raw of [token, `http://lane:11444/path=${token}`, 'http://lane:11444=short', `http://lane:11444=${token}é`, `http://lane:1=${token},http://lane:1=${token}`]) {
      expect(() => parseLaneAuth(raw)).toThrow(ConfigError);
      try {
        parseLaneAuth(raw);
      } catch (e) {
        expect((e as Error).message).not.toContain(token);
      }
    }
    expect(parseLaneAuth(undefined).size).toBe(0);
  });
});
