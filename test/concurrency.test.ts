import { describe, expect, it, vi } from 'vitest';
import { createCache } from '../src/cache';
import type { ExecLike } from '../src/http';
import { fakeFetch, json, setup } from './helpers';

const slowOp = (value = 'v') =>
  vi.fn<Parameters<ExecLike>, ReturnType<ExecLike>>(async () => {
    await new Promise((r) => setTimeout(r, 20));
    return { code: 0, stdout: value, stderr: '' };
  });

describe('cache', () => {
  it('shares one in-flight read between parallel callers', async () => {
    const exec = slowOp('secret');
    const { resolve } = setup({ provider: 'onepassword', exec });
    const results = await Promise.all(Array.from({ length: 50 }, () => resolve('V/I/f')));
    expect(new Set(results)).toEqual(new Set(['secret']));
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('reads once per call when caching is off (ttl 0)', async () => {
    const exec = slowOp();
    const { resolve } = setup({ provider: 'onepassword', exec, ttl: 0 });
    await Promise.all(Array.from({ length: 5 }, () => resolve('V/I/f')));
    expect(exec).toHaveBeenCalledTimes(5);
  });

  it('shares a failure with parallel callers, then retries on the next call', async () => {
    let fail = true;
    const exec = vi.fn<Parameters<ExecLike>, ReturnType<ExecLike>>(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return fail ? { code: 1, stdout: '', stderr: 'boom' } : { code: 0, stdout: 'ok', stderr: '' };
    });
    const { resolve } = setup({ provider: 'onepassword', exec });
    const settled = await Promise.allSettled(Array.from({ length: 10 }, () => resolve('V/I/f')));
    expect(settled.every((s) => s.status === 'rejected')).toBe(true);
    expect(exec).toHaveBeenCalledTimes(1);
    fail = false;
    await expect(resolve('V/I/f')).resolves.toBe('ok');
  });

  it('never serves one credential\'s reads to another', async () => {
    const exec = slowOp('a-value');
    const a = setup({ provider: 'onepassword', exec, secrets: { serviceAccountToken: 'tokA' } });
    await a.resolve('V/I/f');
    // A different token builds a different cache scope: same key, new read.
    const exec2 = slowOp('b-value');
    const b = setup({ provider: 'onepassword', exec: exec2, secrets: { serviceAccountToken: 'tokB' } });
    await expect(b.resolve('V/I/f')).resolves.toBe('b-value');
  });

  it('drops expired entries even when their key is never read again', async () => {
    let t = 0;
    const cache = createCache(() => t);
    await cache.get('a', 10, async () => 'secret-a');
    await cache.get('b', 10, async () => 'secret-b');
    expect(cache.size()).toBe(2);
    t = 11_000;
    await cache.get('c', 10, async () => 'secret-c');
    expect(cache.size()).toBe(1); // only c
  });

  it('keeps nothing when ttl is 0', async () => {
    const cache = createCache();
    await cache.get('a', 0, async () => 'x');
    expect(cache.size()).toBe(0);
  });
});

describe('AWS under stress', () => {
  const base = { region: 'eu-west-1', accessKeyId: 'A' };
  const sec = { secretAccessKey: 'S' };

  it('follows NextToken across pages when browsing', async () => {
    const fetch = fakeFetch((_u, init) => {
      const body = JSON.parse(init.body ?? '{}');
      const page = body.NextToken ? Number(body.NextToken) : 0;
      return json(200, { SecretList: [{ Name: `s${page}a` }, { Name: `s${page}b` }], ...(page < 2 ? { NextToken: String(page + 1) } : {}) });
    });
    const { service } = setup({ provider: 'aws', settings: base, secrets: sec, fetch });
    expect((await service.browse('aws')).map((e) => e.label)).toEqual(['s0a', 's0b', 's1a', 's1b', 's2a', 's2b']);
  });

  it('stops after 20 pages if the service never stops paging', async () => {
    const fetch = fakeFetch(() => json(200, { SecretList: [{ Name: 'x' }], NextToken: 'again' }));
    const { service } = setup({ provider: 'aws', settings: base, secrets: sec, fetch });
    await service.browse('aws');
    expect(fetch).toHaveBeenCalledTimes(20);
  });

  it('turns network failures, 5xx and expired tokens into readable errors', async () => {
    const down = (async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    }) as any;
    await expect(setup({ provider: 'aws', settings: base, secrets: sec, fetch: down }).resolve('x')).rejects.toThrow(/Can't reach AWS Secrets Manager.*ENOTFOUND/);
    await expect(setup({ provider: 'aws', settings: base, secrets: sec, fetch: fakeFetch(() => json(503, { message: 'slow down' })) }).resolve('x')).rejects.toThrow(/returned 503/);
    await expect(setup({ provider: 'aws', settings: base, secrets: sec, fetch: fakeFetch(() => json(400, { __type: 'ExpiredTokenException', message: 'x' })) }).resolve('x')).rejects.toThrow('session token has expired');
    await expect(setup({ provider: 'aws', settings: base, secrets: sec, fetch: fakeFetch(() => json(400, { __type: 'com.amazon#AccessDeniedException', message: 'no' })) }).resolve('x')).rejects.toThrow('denied access');
  });

  it('rejects binary secrets clearly and accepts ARNs and big values', async () => {
    const arn = 'arn:aws:secretsmanager:eu-west-1:123456789012:secret:prod/db-AbCdEf';
    const big = 'x'.repeat(500_000);
    const fetch = fakeFetch((_u, init) => {
      const id = JSON.parse(init.body ?? '{}').SecretId;
      if (id === 'bin') return json(200, { SecretBinary: 'AAEC' });
      return json(200, { SecretString: id === arn ? big : 'small' });
    });
    const { resolve } = setup({ provider: 'aws', settings: base, secrets: sec, fetch });
    await expect(resolve('bin')).rejects.toThrow('binary');
    await expect(resolve(arn)).resolves.toBe(big);
  });

  it('fetches a JSON secret once for several fields', async () => {
    const fetch = fakeFetch(() => json(200, { SecretString: JSON.stringify({ user: 'u', password: 'p' }) }));
    const { resolve } = setup({ provider: 'aws', settings: base, secrets: sec, fetch });
    await expect(Promise.all([resolve('db#user'), resolve('db#password'), resolve('db#user')])).resolves.toEqual(['u', 'p', 'u']);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not treat an unlucky name as a field: "a#b#c" splits at the last #', async () => {
    const fetch = fakeFetch((_u, init) => json(200, { SecretString: JSON.stringify({ c: 'got-c' }), _id: JSON.parse(init.body).SecretId }));
    const { resolve } = setup({ provider: 'aws', settings: base, secrets: sec, fetch });
    await expect(resolve('a#b#c')).resolves.toBe('got-c');
    expect(JSON.parse(fetch.mock.calls[0][1].body!).SecretId).toBe('a#b');
  });
});
