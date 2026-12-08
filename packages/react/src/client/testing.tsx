import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createMemoryRouter, RouterProvider } from 'react-router'
import type { Plugin } from 'cordis'
import { Root } from './app.tsx'
import { Context } from './context.ts'
import type { RouterOptions } from './router.ts'

export interface TestClientOptions extends RouterOptions {
  /** Initial route path to navigate to (default `'/'`). */
  initialPath?: string
  /** Custom `fetch` wired to an in-process `TestSession['fetch']` or `TestApp['fetch']`. */
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
  /** Optional browser-side Cordis plugins (e.g. `src/app.tsx`) to mount on the client context. */
  plugins?: Array<Plugin | [Plugin, any?]>
}

export interface TestClient {
  /** The browser-side Cordis Context (`ctx.$app`, `ctx.$router`, `ctx.wrap()`, `router/change`). */
  readonly ctx: Context
  /** The underlying React Router memory router instance. */
  readonly router: ReturnType<typeof createMemoryRouter>
  /** Current router location (`pathname`, `search`, `hash`, `state`). */
  readonly location: ReturnType<typeof createMemoryRouter>['state']['location']
  /** Current route `loaderData` map keyed by route id. */
  readonly loaderData: Record<string, any>
  /** Navigate to a new path, running `clientLoader` and server `loader` via the in-process `fetch`. */
  navigate(to: string): Promise<void>
  /** Re-run active route loaders (e.g. after login/logout or `app.clock.advance()`). */
  revalidate(): Promise<void>
  /** Render the current active React route tree (including `ctx.wrap()` wrappers) to HTML markup. */
  render(): string
  /** Dispose the router and client Cordis plugins. */
  dispose(): Promise<void>
}

async function withFetch<T>(
  customFetch: TestClientOptions['fetch'],
  fn: () => Promise<T>,
): Promise<T> {
  if (!customFetch) return fn()
  const previous = globalThis.fetch
  globalThis.fetch = customFetch as typeof globalThis.fetch
  try {
    return await fn()
  } finally {
    globalThis.fetch = previous
  }
}

/**
 * Mount a Cormi React app's browser-side Cordis Context and React Router
 * (`createMemoryRouter`) inside Node for deterministic single-process
 * full-stack testing alongside `createApp()` and `app.session()`.
 */
export async function createTestClient(options: TestClientOptions): Promise<TestClient> {
  const { initialPath = '/', fetch: customFetch, plugins = [], ...routerOptions } = options
  const ctx = new Context({ ...routerOptions, history: 'memory' })

  const fibers = plugins.map((entry) => {
    return Array.isArray(entry) ? ctx.plugin(entry[0], entry[1]) : ctx.plugin(entry)
  })
  await Promise.all(fibers)

  const router = createMemoryRouter(ctx.$router.createRoutes('client'), {
    basename: ctx.$router.basename,
    initialEntries: [initialPath],
  })
  ctx.$router.router = router

  const unsubscribe = router.subscribe((state) => {
    ctx.emit('router/change', state.location, state.historyAction)
  })

  await withFetch(customFetch, async () => {
    await new Promise<void>((resolve) => {
      const stop = router.subscribe((state) => {
        if (state.initialized && state.navigation.state === 'idle') {
          stop()
          resolve()
        }
      })
      router.initialize()
      if (router.state.initialized && router.state.navigation.state === 'idle') {
        stop()
        resolve()
      }
    })
  })
  ctx.emit('router/change', router.state.location, router.state.historyAction)

  return {
    ctx,
    router,
    get location() {
      return router.state.location
    },
    get loaderData() {
      return router.state.loaderData
    },
    async navigate(to: string) {
      await withFetch(customFetch, async () => {
        await router.navigate(to)
      })
    },
    async revalidate() {
      await withFetch(customFetch, async () => {
        await router.revalidate()
      })
    },
    render() {
      return renderToStaticMarkup(
        <Root ctx={ctx}>
          <RouterProvider router={router} />
        </Root>,
      )
    },
    async dispose() {
      unsubscribe()
      router.dispose()
      await Promise.all(fibers.map(fiber => fiber.dispose()))
    },
  }
}
