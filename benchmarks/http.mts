import { createServer } from 'node:http'
import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Cormi, Html, type NodeBuild, stop } from '../packages/core/src/index.ts'
import { ApiRoutes, MiddlewareService, Pages, Static } from '../packages/server/src/index.ts'
import { createFixture } from './fixtures.mts'
import { benchHttp, type HttpResult } from './utils.mts'

const requireFromServer = createRequire(new URL('../packages/server/package.json', import.meta.url))
const { default: Server } = await import(pathToFileURL(requireFromServer.resolve('@cordisjs/plugin-server')).href)
const { Context } = await import(pathToFileURL(requireFromServer.resolve('cordis')).href)

export async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.listen(0, 'localhost', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

export async function createCormiServer(opts: {
  cwd: string
  mode: 'dev' | 'start' | 'test'
  build?: NodeBuild
  middlewares?: number
  withStatic?: boolean
  withPages?: boolean
}) {
  const port = opts.mode === 'test' ? 8000 : await getFreePort()
  const ctx = new Context()
  // eslint-disable-next-line no-new
  new Cormi(ctx, { cwd: opts.cwd, mode: opts.mode, build: opts.build })
  await ctx.plugin(Server, { host: 'localhost', port, maxPort: port })
  await ctx.plugin(MiddlewareService)

  if (opts.middlewares) {
    for (let i = 0; i < opts.middlewares; i++) {
      ctx.middleware.use(async (_req, context, next) => {
        ;(context.state as Record<string, number>)[`mw${i}`] = i
        const res = await next()
        res.headers.set(`x-mw-${i}`, '1')
        return res
      }, { order: i, path: '/' })
    }
  }

  if (opts.withStatic || opts.withPages) {
    ctx.provide('bundler', {
      ready: true,
      outDir: join(opts.cwd, 'dist'),
      config: { publicPath: '/' },
      async assets() {
        return { js: ['/static/app-abc123.js'], css: [], preload: [] }
      },
      async transformDocument(_url: string, html: string) {
        return html
      },
    } as any)
    ctx.provide('app', {
      clientEntry: 'src/.cormi/entry.tsx',
      serverEntry: 'src/.cormi/server.tsx',
      file() {},
      refresh() {},
    } as any)
    await ctx.plugin(Html, Html.Config({ title: 'Cormi Bench' } as any))
  }

  if (opts.withStatic) {
    await ctx.plugin(Static)
  }

  if (opts.withPages) {
    await ctx.plugin(Pages, Pages.Config({ ssr: false, base: '/' } as any))
  }

  await ctx.plugin(ApiRoutes, ApiRoutes.Config({ prefix: '/api' } as any))
  await new Promise(resolve => setTimeout(resolve, 150))

  return {
    ctx,
    port,
    baseUrl: `http://localhost:${port}`,
    async close() {
      await stop(ctx)
    },
  }
}

export async function runHttpBenchmarks(): Promise<HttpResult[]> {
  const results: HttpResult[] = []

  // 1. Baseline: raw node:http JSON
  {
    const port = await getFreePort()
    const srv = createServer((_req, res) => {
      const body = JSON.stringify({ ok: true })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
      res.end(body)
    })
    await new Promise<void>(resolve => srv.listen(port, 'localhost', resolve))
    try {
      results.push(await benchHttp('baseline: raw node:http JSON', `http://localhost:${port}/api/ping`))
    } finally {
      await new Promise<void>(resolve => srv.close(() => resolve()))
    }
  }

  // 2. Baseline: raw @cordisjs/plugin-server route
  {
    const port = await getFreePort()
    const ctx = new Context()
    // eslint-disable-next-line no-new
    new Cormi(ctx, { cwd: process.cwd(), mode: 'start' })
    await ctx.plugin(Server, { host: 'localhost', port, maxPort: port })
    ctx.inject(['server'], (c) => {
      c.server.get('/api/ping', () => Response.json({ ok: true }))
    })
    await new Promise(resolve => setTimeout(resolve, 100))
    try {
      results.push(await benchHttp('baseline: @cordisjs/plugin-server JSON', `http://localhost:${port}/api/ping`))
    } finally {
      await stop(ctx)
    }
  }

  // 3. Cormi ApiRoutes with 2 routes (production start mode)
  const smallFixture = createFixture(0, 1)
  try {
    const appSmall = await createCormiServer({ cwd: smallFixture.dir, mode: 'start', build: smallFixture.build })
    try {
      results.push(await benchHttp('cormi API: static /api/ping (2 routes)', `${appSmall.baseUrl}/api/ping`))
    } finally {
      await appSmall.close()
    }
  } finally {
    await rm(smallFixture.dir, { recursive: true, force: true })
  }

  // 4. Cormi ApiRoutes with 62 routes (production start mode)
  const largeFixture = createFixture(30, 1)
  try {
    const appLarge = await createCormiServer({ cwd: largeFixture.dir, mode: 'start', build: largeFixture.build })
    try {
      results.push(await benchHttp('cormi API: static /api/ping (62 routes)', `${appLarge.baseUrl}/api/ping`))
      results.push(await benchHttp('cormi API: dynamic /api/v1/org/:org/item/:id (62 routes)', `${appLarge.baseUrl}/api/v1/org/acme/item/42`))
    } finally {
      await appLarge.close()
    }

    // 5. Cormi API + 5 ctx.middleware layers
    const appMw = await createCormiServer({ cwd: largeFixture.dir, mode: 'start', build: largeFixture.build, middlewares: 5 })
    try {
      results.push(await benchHttp('cormi API: + 5 ctx.middleware layers', `${appMw.baseUrl}/api/ping`))
    } finally {
      await appMw.close()
    }

    // 6. Cormi API + Static + Pages
    const appStatic = await createCormiServer({
      cwd: largeFixture.dir,
      mode: 'start',
      build: largeFixture.build,
      withStatic: true,
      withPages: true,
    })
    try {
      results.push(await benchHttp('cormi API: with Static plugin (fs.stat miss)', `${appStatic.baseUrl}/api/ping`))
      results.push(await benchHttp('cormi Static: serve 4KB /static/app-abc123.js', `${appStatic.baseUrl}/static/app-abc123.js`))
      results.push(
        await benchHttp('cormi Pages: CSR HTML render (ssr: false)', `${appStatic.baseUrl}/dashboard`, {
          headers: { accept: 'text/html' },
        }),
      )
    } finally {
      await appStatic.close()
    }
  } finally {
    await rm(largeFixture.dir, { recursive: true, force: true })
  }

  return results
}
