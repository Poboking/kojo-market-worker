/**
 * 索引缓存 / cron 对账形状闸测试：坏缓存（HTML、空对象、packs 非数组/含 null）
 * 不得被当成 /index.json 的 200 响应；坏源索引不得覆盖 R2 里已有的好缓存。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/index';
import { MARKET_DEFAULT_INDEX_URL } from '../src/schema';

const enc = (s: string) => new TextEncoder().encode(s);

const validIndex = {
  schema: 1 as const,
  generatedAt: '2026-01-01T00:00:00.000Z',
  packs: [
    {
      kind: 'kojo-pack' as const,
      id: 'demo',
      version: '1.0.0',
      name: 'demo',
      author: 'tester',
      license: 'CC0-1.0',
      minAppVersion: '0.4.0',
      zip: { url: 'https://example.com/demo.zip', sha256: '0'.repeat(64), bytes: 1 },
      fileCount: 1,
      unpackedBytes: 1,
    },
  ],
};

function fakeBucket(initial: Record<string, string> = {}) {
  const store = new Map<string, Uint8Array>();
  for (const [k, v] of Object.entries(initial)) store.set(k, enc(v));
  return {
    store,
    async get(key: string) {
      const data = store.get(key);
      if (data === undefined) return null;
      return {
        async text() {
          return new TextDecoder().decode(data);
        },
      };
    },
    async put(key: string, value: string | Uint8Array) {
      store.set(key, typeof value === 'string' ? enc(value) : value);
      return { key };
    },
  };
}

const makeEnv = (initial: Record<string, string> = {}) => {
  const bucket = fakeBucket(initial);
  return {
    bucket,
    env: {
      MARKET_BUCKET: bucket,
      GITHUB_TOKEN: 'gh-token',
      DEVICE_TOKEN_SECRET: 'test-secret',
    } as unknown as Env,
  };
};

const stubOrigin = (respond: () => Response) => {
  const calls: string[] = [];
  vi.stubGlobal('fetch', (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return respond();
  }) as typeof fetch);
  return calls;
};

const readIndex = (env: Env) => worker.fetch(new Request('https://worker.test/index.json'), env);

const runScheduled = async (env: Env): Promise<void> => {
  const handler = worker.scheduled as unknown as (event: unknown, env: Env, ctx: unknown) => Promise<void>;
  await handler({}, env, {});
};

afterEach(() => vi.unstubAllGlobals());

describe('索引形状闸（缓存与 /index.json）', () => {
  for (const [label, bad] of [
    ['空对象', '{}'],
    ['packs 非数组', JSON.stringify({ schema: 1, generatedAt: 'x', packs: null })],
    ['packs 元素为 null', JSON.stringify({ schema: 1, generatedAt: 'x', packs: [null] })],
    ['HTML 错误页', '<html>oops</html>'],
  ] as const) {
    it(`坏缓存（${label}）回源成功 -> 200 合法索引并覆盖缓存`, async () => {
      const { env, bucket } = makeEnv({ 'index.json': bad });
      const calls = stubOrigin(() => new Response(JSON.stringify(validIndex), { status: 200 }));
      const res = await readIndex(env);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(validIndex);
      expect(calls).toEqual([MARKET_DEFAULT_INDEX_URL]);
      expect(JSON.parse(new TextDecoder().decode(bucket.store.get('index.json')!))).toEqual(validIndex);
    });

    it(`坏缓存（${label}）且回源 404 -> 502，不把坏形状当 200 吐出`, async () => {
      const { env } = makeEnv({ 'index.json': bad });
      stubOrigin(() => new Response('not found', { status: 404 }));
      const res = await readIndex(env);
      expect(res.status).toBe(502);
      expect(((await res.json()) as { rejected: { code: string } }).rejected.code).toBe('internal');
    });
  }

  it('合法缓存命中时不再回源', async () => {
    const { env } = makeEnv({ 'index.json': JSON.stringify(validIndex) });
    const calls = stubOrigin(() => new Response('should not be called', { status: 500 }));
    const res = await readIndex(env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(validIndex);
    expect(calls).toEqual([]);
  });
});

describe('reconcileIndex（cron）形状闸', () => {
  it('源索引 packs 非数组 -> 抛错且不覆盖已有合法缓存', async () => {
    const good = JSON.stringify(validIndex);
    const { env, bucket } = makeEnv({ 'index.json': good });
    stubOrigin(() => new Response(JSON.stringify({ schema: 1, generatedAt: 'x', packs: 'nope' }), { status: 200 }));
    await expect(runScheduled(env)).rejects.toThrow(/形状非法/);
    expect(new TextDecoder().decode(bucket.store.get('index.json')!)).toBe(good);
  });

  it('源索引合法 -> 写回缓存', async () => {
    const next = { ...validIndex, generatedAt: '2026-02-02T00:00:00.000Z' };
    const { env, bucket } = makeEnv();
    stubOrigin(() => new Response(JSON.stringify(next), { status: 200 }));
    await runScheduled(env);
    expect(JSON.parse(new TextDecoder().decode(bucket.store.get('index.json')!))).toEqual(next);
  });
});