import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createApp } from '../src/index.ts'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const authExample = join(root, 'examples/with-auth')

describe('deterministic single-process app testing', () => {
  it('fast-forwards rate-limit windows in memory with zero real waiting', async () => {
    const app = await createApp({
      cwd: authExample,
      clock: '2026-06-01T00:00:00.000Z',
    })
    try {
      const client = app.session()

      // examples/with-auth configures max: 5 per 60s window on /api/login
      for (let i = 0; i < 5; i++) {
        const res = await client.fetch('/api/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'alice', password: 'wrong' }),
        })
        expect(res.status).toBe(401)
      }

      // 6th attempt in the same window is rate-limited
      const blocked = await client.fetch('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'alice', password: 'cormi' }),
      })
      expect(blocked.status).toBe(429)
      expect(blocked.headers.get('ratelimit-remaining')).toBe('0')

      // Advance the virtual clock by 1 minute — rate-limit window resets instantaneously
      await app.clock.advance('1m')

      const ok = await client.fetch('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'alice', password: 'cormi' }),
      })
      expect(ok.status).toBe(200)
      expect(await ok.json()).toEqual({ name: 'alice', role: 'admin' })
    } finally {
      await app.close()
    }
  })

  it('manages cookies automatically and expires client cookies + server sessions in lockstep', async () => {
    const app = await createApp({
      cwd: authExample,
      clock: '2026-06-01T00:00:00.000Z',
    })
    try {
      const alice = app.session()
      const bob = app.session()

      // Sign in as alice — session cookie is captured automatically
      await alice.api.post('/api/login', { name: 'alice', password: 'cormi' })
      expect(alice.cookies.get('cormi.sid')).toBeTruthy()
      expect(bob.cookies.get('cormi.sid')).toBeUndefined()

      // Alice is authenticated, Bob is isolated and still unauthenticated
      expect(await alice.api.get('/api/me')).toEqual({ name: 'alice', role: 'admin' })
      const bobMe = await bob.fetch('/api/me')
      expect(bobMe.status).toBe(401)

      // Advance 6 days: still valid (default session maxAge is 7d, rolling: true extends it)
      await app.clock.advance('6d')
      expect(await alice.api.get('/api/me')).toEqual({ name: 'alice', role: 'admin' })

      // Advance 7 days with no requests: both CookieJar and server ctx.cache expire
      await app.clock.advance('7d')
      expect(alice.cookies.get('cormi.sid')).toBeUndefined()
      const expired = await alice.fetch('/api/me')
      expect(expired.status).toBe(401)
    } finally {
      await app.close()
    }
  })

  it('supports declarative plugin overrides without modifying cormi.yml', async () => {
    const app = await createApp({
      cwd: authExample,
      clock: '2026-06-01T00:00:00.000Z',
      overrides: {
        // Tighten rate-limit to 2 requests per 10s for this test
        '@cormijs/plugin-rate-limit': {
          config: { path: '/api/login', max: 2, window: 10_000 },
        },
        // Shorten session TTL to 5 minutes
        '@cormijs/plugin-session': {
          config: { maxAge: 5 * 60_000, rolling: false },
        },
        // Skip Vite in pure API/session test
        '@cormijs/vite': false,
      },
    })
    try {
      expect(app.ctx.get('vite' as any)).toBeUndefined()

      const user = app.session()
      // 2 login calls allowed, 3rd hits overridden 429 limit
      await user.fetch('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'alice', password: 'wrong' }),
      })
      const ok = await user.fetch('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'alice', password: 'cormi' }),
      })
      expect(ok.status).toBe(200)

      const limited = await user.fetch('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'alice', password: 'cormi' }),
      })
      expect(limited.status).toBe(429)

      // 10s later, rate limit resets while 5m session is still active
      await app.clock.advance('10s')
      expect(await user.api.get('/api/me')).toEqual({ name: 'alice', role: 'admin' })

      // 5m later, non-rolling session expires
      await app.clock.advance('5m')
      const expired = await user.fetch('/api/me')
      expect(expired.status).toBe(401)
    } finally {
      await app.close()
    }
  })

  it('bridges client-side fetch/loaders with server APIs in a single process via session.withFetch()', async () => {
    const app = await createApp({
      cwd: authExample,
      clock: '2026-06-01T00:00:00.000Z',
    })
    try {
      const user = app.session()
      await user.api.post('/api/login', { name: 'alice', password: 'cormi' })

      // Client-side code using globalThis.fetch transparently hits the in-process server with cookies
      const data = await user.withFetch(async () => {
        const res = await fetch('/api/admin/stats')
        expect(res.status).toBe(200)
        return res.json()
      })
      expect(data).toEqual({ users: 2, by: 'alice' })

      // After advancing past session TTL, the same client-side fetch gets 401
      await app.clock.advance('7d')
      const statusAfterExpiry = await user.withFetch(async () => {
        const res = await fetch('/api/admin/stats')
        return res.status
      })
      expect(statusAfterExpiry).toBe(401)
    } finally {
      await app.close()
    }
  })

  it('renders SSR pages, follows loader redirects, and expires sessions across page visits', async () => {
    const app = await createApp({
      cwd: authExample,
      clock: '2026-06-01T00:00:00.000Z',
    })
    try {
      const user = app.session()

      // Visiting /admin while signed out follows the server loader redirect to /login
      const redirected = await user.visit('/admin')
      expect(redirected.redirects).toEqual(['/login'])
      expect(redirected.url).toBe('/login')
      expect(redirected.status).toBe(200)
      expect(redirected.text).toContain('Sign in')

      // Direct /__cormi/loader call reports the redirect header too
      const loaderRedirect = await user.loader('admin', '/admin')
      expect(loaderRedirect.redirect).toBe('/login')

      // Visiting / renders unauthenticated home state with hydrated loaderData
      const homeAnon = await user.visit('/')
      expect(homeAnon.status).toBe(200)
      expect(homeAnon.loaderData.index).toEqual({ user: null })
      expect(homeAnon.text).toContain('Not signed in')

      // Sign in via API, then visit / and /admin
      await user.api.post('/api/login', { name: 'alice', password: 'cormi' })

      const homeSignedIn = await user.visit('/')
      expect(homeSignedIn.loaderData.index).toEqual({ user: { name: 'alice', role: 'admin' } })
      expect(homeSignedIn.text).toContain('Signed in as alice (admin)')

      const adminPage = await user.visit('/admin')
      expect(adminPage.redirects).toEqual([])
      expect(adminPage.url).toBe('/admin')
      expect(adminPage.loaderData.admin).toEqual({ name: 'alice' })
      expect(adminPage.text).toContain('Admin of alice')

      // Fast-forward 7 days: session expires and /admin redirects back to /login
      await app.clock.advance('7d')
      const expiredVisit = await user.visit('/admin')
      expect(expiredVisit.redirects).toEqual(['/login'])
      expect(expiredVisit.url).toBe('/login')
    } finally {
      await app.close()
    }
  })

  it('isolates concurrent session.withFetch() calls via AsyncLocalStorage and restores globalThis.fetch', async () => {
    const originalFetch = globalThis.fetch
    const app = await createApp({
      cwd: authExample,
      clock: '2026-06-01T00:00:00.000Z',
    })
    try {
      const alice = app.session()
      const bob = app.session()
      await alice.api.post('/api/login', { name: 'alice', password: 'cormi' })

      // Interleave async work across two concurrent withFetch() scopes
      const [aliceStatuses, bobStatuses] = await Promise.all([
        alice.withFetch(async () => {
          const r1 = (await fetch('/api/me')).status
          await new Promise(resolve => setTimeout(resolve, 15))
          const r2 = (await fetch('/api/admin/stats')).status
          return [r1, r2]
        }),
        bob.withFetch(async () => {
          await new Promise(resolve => setTimeout(resolve, 5))
          const r1 = (await fetch('/api/me')).status
          await new Promise(resolve => setTimeout(resolve, 15))
          const r2 = (await fetch('/api/admin/stats')).status
          return [r1, r2]
        }),
      ])

      expect(aliceStatuses).toEqual([200, 200])
      expect(bobStatuses).toEqual([401, 401])
      expect(globalThis.fetch).toBe(originalFetch)
    } finally {
      await app.close()
    }
  })

  it('supports clock: false with real system Clock and isolates multiple concurrent createApp() instances', async () => {
    const [realApp, appA, appB] = await Promise.all([
      createApp({ cwd: authExample, clock: false, overrides: { '@cormijs/vite': false } }),
      createApp({
        cwd: authExample,
        clock: '2026-01-01T00:00:00.000Z',
        overrides: {
          '@cormijs/plugin-rate-limit': { config: { path: '/api/login', max: 1, window: 60_000 } },
          '@cormijs/vite': false,
        },
      }),
      createApp({
        cwd: authExample,
        clock: '2026-06-01T00:00:00.000Z',
        overrides: {
          '@cormijs/plugin-rate-limit': { config: { path: '/api/login', max: 3, window: 60_000 } },
          '@cormijs/vite': false,
        },
      }),
    ])

    try {
      expect(realApp.clock.virtual).toBe(false)
      expect('advance' in realApp.clock).toBe(false)

      const userA = appA.session()
      const userB = appB.session()
      await userA.api.post('/api/login', { name: 'alice', password: 'cormi' })
      await userB.api.post('/api/login', { name: 'alice', password: 'cormi' })

      // Advancing appA's clock does not affect appB's clock or session
      await appA.clock.advance('7d')
      expect((await userA.fetch('/api/me')).status).toBe(401)
      expect((await userB.fetch('/api/me')).status).toBe(200)
      expect(appB.clock.now()).toBe(Date.UTC(2026, 5, 1))
    } finally {
      await Promise.all([realApp.close(), appA.close(), appB.close()])
    }

    // Closing clears all pending virtual timers
    expect(appA.clock.pending).toBe(0)
    expect(appB.clock.pending).toBe(0)
  })

  it('enforces RFC 6265 CookieJar path boundaries, default path, domain isolation, and Max-Age precedence', async () => {
    const { CookieJar } = await import('../src/testing.ts')
    let now = Date.UTC(2026, 0, 1, 0, 0, 0)
    const jar = new CookieJar(() => now)

    const makeRes = (...cookies: string[]) => {
      const headers = new Headers()
      for (const c of cookies) headers.append('set-cookie', c)
      return new Response(null, { headers })
    }

    // Path segment boundary: /admin must not match /administrator
    jar.capture(makeRes('role=admin; Path=/admin'), new URL('http://localhost:8000/admin/login'))
    expect(jar.header(new URL('http://localhost:8000/admin'))).toBe('role=admin')
    expect(jar.header(new URL('http://localhost:8000/admin/users'))).toBe('role=admin')
    expect(jar.header(new URL('http://localhost:8000/administrator'))).toBeUndefined()

    // Default path computed from request URI when Path is omitted
    jar.capture(makeRes('scoped=1'), new URL('http://localhost:8000/admin/users/42'))
    expect(jar.header(new URL('http://localhost:8000/admin/users/edit'))).toBe('scoped=1; role=admin')
    expect(jar.header(new URL('http://localhost:8000/admin'))).toBe('role=admin')

    // Host-only vs Domain isolation + cross-domain rejection
    jar.capture(
      makeRes(
        'host_only=1; Path=/',
        'shared=2; Path=/; Domain=example.test',
        'rejected=3; Path=/; Domain=other.test',
      ),
      new URL('https://app.example.test/login'),
    )
    expect(jar.header(new URL('https://app.example.test/api'))).toBe('host_only=1; shared=2')
    expect(jar.header(new URL('https://api.example.test/api'))).toBe('shared=2')
    expect(jar.header(new URL('https://notexample.test/api'))).toBeUndefined()
    expect(jar.header(new URL('https://other.test/api'))).toBeUndefined()

    // Secure + Max-Age takes precedence over Expires
    jar.capture(
      makeRes(
        'sec=1; Path=/; Secure',
        'ttl=a; Path=/; Max-Age=60; Expires=Wed, 01 Jan 2030 00:00:00 GMT',
      ),
      new URL('https://secure.example.test/'),
    )
    expect(jar.header(new URL('http://secure.example.test/'))).toBe('shared=2; ttl=a')
    expect(jar.header(new URL('https://secure.example.test/'))).toBe('shared=2; sec=1; ttl=a')
    now += 61_000
    expect(jar.header(new URL('http://secure.example.test/'))).toBe('shared=2')
  })
})
