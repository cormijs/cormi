import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import React from 'react'
import { describe, expect, it } from 'vitest'
import { createApp } from '../../server/src/index.ts'
import type { Context, TestClient } from '@cormijs/react/client'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const authExample = join(root, 'examples/with-auth')

describe('full-stack single-process React client + server testing', () => {
  it('runs client Cordis Context, React Router, fetchLoader, server loaders, and TestClock in one process', async () => {
    const app = await createApp({
      cwd: authExample,
      clock: '2026-06-01T00:00:00.000Z',
    })
    try {
      await app.ctx.app.flush()
      const vite = app.ctx.get('vite' as any) as any
      const routesFile = join(authExample, 'src/.cormi/routes.ts')
      const { routes, routeModules } = await vite.ssrLoadModule(routesFile)
      const { createTestClient } = await vite.ssrLoadModule('@cormijs/react/client')

      const user = app.session()
      const visitedPaths: string[] = []

      const client: TestClient = await createTestClient({
        routes,
        routeModules,
        initialPath: '/admin',
        fetch: user.fetch,
        plugins: [
          (ctx: Context) => {
            ctx.wrap(({ children }) => React.createElement('section', { 'data-test-shell': 'true' }, children))
            ctx.on('router/change', (location) => {
              visitedPaths.push(location.pathname)
            })
          },
        ],
      })

      try {
        // 1. Unauthenticated navigation to /admin triggers fetchLoader -> server loader -> redirect to /login
        expect(client.location.pathname).toBe('/login')
        expect(client.render()).toContain('data-test-shell="true"')
        expect(client.render()).toContain('Sign in')

        // 2. Authenticate via the same session's typed RPC client (captures session cookie)
        await user.api.post('/api/login', { name: 'alice', password: 'cormi' })

        // 3. Navigate to / — client router fetches server loader with session cookie and renders signed-in UI
        await client.navigate('/')
        expect(client.location.pathname).toBe('/')
        expect(client.loaderData.index).toEqual({ user: { name: 'alice', role: 'admin' } })
        expect(client.render()).toContain('Signed in as alice (admin)')

        // 4. Navigate to /admin — allowed for admin role
        await client.navigate('/admin')
        expect(client.location.pathname).toBe('/admin')
        expect(client.loaderData.admin).toEqual({ name: 'alice' })
        expect(client.render()).toContain('Admin of alice')

        // 5. Fast-forward 7 days in-process — both client CookieJar & server session expire deterministically
        await app.clock.advance('7d')
        await client.revalidate()
        expect(client.location.pathname).toBe('/login')
        expect(client.render()).toContain('Sign in')

        // Client Cordis `router/change` events tracked the full navigation lifecycle
        expect(visitedPaths).toContain('/login')
        expect(visitedPaths).toContain('/')
        expect(visitedPaths).toContain('/admin')
      } finally {
        await client.dispose()
      }
    } finally {
      await app.close()
    }
  })
})
