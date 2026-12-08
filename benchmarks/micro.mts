import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MemoryCache } from '../packages/cache/src/index.ts'
import { getConventionRoutes, getModuleExports, Html, stop } from '../packages/core/src/index.ts'
import { getCookies } from '../packages/server/src/index.ts'
import { createFixture } from './fixtures.mts'
import { createCormiServer } from './http.mts'
import { benchMicro, type MicroResult } from './utils.mts'

const requireFromServer = createRequire(new URL('../packages/server/package.json', import.meta.url))
const { Context } = await import(pathToFileURL(requireFromServer.resolve('cordis')).href)

export async function runMicroBenchmarks(): Promise<MicroResult[]> {
  const results: MicroResult[] = []
  const fixture = createFixture(30, 100)
  const dir = fixture.dir

  try {
    // 1. ctx.html.render()
    {
      const ctx = new Context()
      const html = new Html(ctx, Html.Config({
        title: 'Cormi Benchmark App',
        favicons: ['/favicon.ico'],
        metas: [{ name: 'description', content: 'benchmark' }],
        styles: ['/styles/app.css'],
        scripts: ['/scripts/analytics.js'],
      } as any))
      results.push(
        await benchMicro('Html.render() (CSR document)', () =>
          html.render({
            url: '/dashboard',
            scripts: ['/static/entry-abc.js'],
            styles: ['/static/entry-abc.css'],
            preloads: ['/static/vendor-123.js', '/static/router-456.js'],
          }),
        ),
      )
    }

    // 2. getConventionRoutes() on 120 pages
    {
      const pagesDir = join(dir, 'src/pages')
      results.push(
        await benchMicro(
          'getConventionRoutes() (120 page files)',
          () => getConventionRoutes({ base: pagesDir, extensions: ['.tsx', '.ts', '.jsx', '.js'] }),
          { warmup: 5, targetMs: 600, minSamples: 20 },
        ),
      )
    }

    // 3. getModuleExports() warm vs cold
    {
      const sampleFile = join(dir, 'src/pages/section0/sub0/index.tsx')
      await getModuleExports({ file: sampleFile })
      results.push(
        await benchMicro('getModuleExports() (warm cache, reads file)', () => getModuleExports({ file: sampleFile }), {
          warmup: 50,
          targetMs: 400,
        }),
      )
      const sampleCode = `export async function loader() { return { ok: true } }\nexport default function Page() { return <div>Hello</div> }\n`
      let counter = 0
      results.push(
        await benchMicro(
          'getModuleExports() (cold esbuild + lexer)',
          () => getModuleExports({ file: `/virtual/page-${counter++}.tsx`, content: sampleCode }),
          { warmup: 10, targetMs: 600, minSamples: 30 },
        ),
      )
    }

    // 4. MemoryCache get / set / increment
    {
      const ctx = new Context()
      const cache = new MemoryCache(ctx)
      const payload = { id: 1, name: 'alice', roles: ['admin', 'editor'], meta: { active: true } }
      await cache.set('users' as any, 'u1', payload, 60_000)

      results.push(await benchMicro('MemoryCache.get() (JSON.parse)', () => cache.get('users' as any, 'u1')))
      results.push(await benchMicro('MemoryCache.set() (JSON.stringify)', () => cache.set('users' as any, 'u1', payload, 60_000)))
      results.push(await benchMicro('MemoryCache.increment() (rate-limit hot path)', () => cache.increment('rate-limit' as any, 'ip1', 1, 60_000)))
      await stop(ctx)
    }

    // 5. getCookies()
    {
      const req = new Request('http://localhost/api/me', {
        headers: {
          cookie: 'cormi.sid=abc123def456; theme=dark; locale=zh-CN; tracking=foo%20bar; session_v2="quoted-val"',
        },
      })
      results.push(await benchMicro('getCookies() (5 cookies)', () => getCookies(req)))
    }

    // 6. In-process server.fetch()
    {
      const app = await createCormiServer({ cwd: dir, mode: 'test', build: fixture.build })
      try {
        results.push(
          await benchMicro(
            'in-process server.fetch() (/api/ping, 62 routes)',
            async () => {
              const res = await app.ctx.server.fetch('/api/ping')
              await res.arrayBuffer()
            },
            { warmup: 50, targetMs: 600, minSamples: 100 },
          ),
        )
      } finally {
        await app.close()
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  return results
}
