import { platform } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { defineComponent, h, provide } from 'vue'
import { createApp } from '../../server/src/index.ts'
import type { Context, TestClient } from '@cormijs/vue/client'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const vueExample = join(root, 'examples/with-vue')

describe('full-stack single-process Vue client + server testing', () => {
  it('renders Vue SSR pages via session.visit() and runs client Vue Router + fetchLoader in one process', async () => {
    const app = await createApp({
      cwd: vueExample,
      clock: '2026-06-01T00:00:00.000Z',
    })
    try {
      const user = app.session()

      // 1. In-process SSR page visit with server loader (`node:os` runs on server only)
      const aboutSsr = await user.visit('/about')
      expect(aboutSsr.status).toBe(200)
      expect(aboutSsr.loaderData.about).toMatchObject({ platform: platform() })
      expect(aboutSsr.text).toContain(`served by ${platform()}`)

      // 2. Mount the client-side Vue Cordis Context + Vue Router wired to session.fetch
      await app.ctx.app.flush()
      const vite = app.ctx.get('vite' as any) as any
      const routesFile = join(vueExample, 'src/.cormi/routes.ts')
      const { routes, routeModules } = await vite.ssrLoadModule(routesFile)
      const { createTestClient } = await vite.ssrLoadModule('@cormijs/vue/client')

      const visitedPaths: string[] = []
      const Shell = defineComponent({
        setup(_props, { slots }) {
          provide('greeting', 'Hello from test shell')
          return () => h('section', { 'data-vue-shell': 'true' }, slots.default?.())
        },
      })

      const client: TestClient = await createTestClient({
        routes,
        routeModules,
        initialPath: '/',
        fetch: user.fetch,
        plugins: [
          (ctx: Context) => {
            ctx.wrap(Shell)
            ctx.on('router/change', (location) => {
              visitedPaths.push(location.pathname)
            })
          },
        ],
      })

      try {
        expect(client.location.pathname).toBe('/')
        const homeHtml = await client.render()
        expect(homeHtml).toContain('data-vue-shell="true"')
        expect(homeHtml).toContain('Hello Vue')
        expect(homeHtml).toContain('Hello from test shell')

        // Navigate to /about: client Vue Router calls fetchLoader -> /__cormi/loader in-process
        await client.navigate('/about')
        expect(client.location.pathname).toBe('/about')
        expect(client.loaderData.about).toMatchObject({ platform: platform() })
        const aboutHtml = await client.render()
        expect(aboutHtml).toContain(`served by ${platform()}`)

        // Dynamic route param navigation
        await client.navigate('/users/42')
        expect(client.location.pathname).toBe('/users/42')
        expect(await client.render()).toContain('42')

        expect(visitedPaths).toEqual(['/', '/about', '/users/42'])
      } finally {
        await client.dispose()
      }
    } finally {
      await app.close()
    }
  })
})
