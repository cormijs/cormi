import type { Plugin } from 'cordis'
import { shallowReactive } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { createMemoryHistory, type Router } from 'vue-router'
import { Context } from './context.ts'
import { createVueApp } from './render.ts'
import type { LoaderData, RouterOptions } from './router.ts'

export interface TestClientOptions extends RouterOptions {
  /** Initial route path to navigate to (default `'/'`). */
  initialPath?: string
  /** Origin for URLs passed to loaders (default `'http://localhost:8000'`). */
  origin?: string
  /** Optional browser-side Cordis plugins (e.g. `src/app.ts`) to mount on the client context. */
  plugins?: Array<Plugin | [Plugin, any?]>
}

export interface TestClientLocation {
  pathname: string
  search: string
  hash: string
  fullPath: string
}

export interface TestClient {
  /** The browser-side Cordis Context (`ctx.$app`, `ctx.$router`, `ctx.wrap()`, `router/change`). */
  readonly ctx: Context
  /** The underlying Vue Router instance. */
  readonly router: Router
  /** Current router location (`pathname`, `search`, `hash`, `fullPath`). */
  readonly location: TestClientLocation
  /** Current route `loaderData` map keyed by route id. */
  readonly loaderData: LoaderData
  /** Navigate to a new path, running `clientLoader` and server `loader` via the injected `fetch`. */
  navigate(to: string): Promise<void>
  /** Re-run active route loaders (e.g. after login/logout or `app.clock.advance()`). */
  revalidate(): Promise<void>
  /** Render the current active Vue route tree (including `ctx.wrap()` wrappers) to HTML markup. */
  render(): Promise<string>
  /** Dispose client Cordis plugins. */
  dispose(): Promise<void>
}

function toLocation(fullPath: string, origin: string): TestClientLocation {
  const url = new URL(fullPath, origin)
  return {
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
    fullPath,
  }
}

/**
 * Mount a Cormi Vue app's browser-side Cordis Context and Vue Router
 * (`createMemoryHistory`) inside Node for deterministic single-process
 * full-stack testing alongside `createApp()` and `app.session()`.
 *
 * Custom `fetch` is injected directly into `RouterService` / `fetchLoader`
 * without mutating `globalThis.fetch`, so multiple clients can run concurrently.
 */
export async function createTestClient(options: TestClientOptions): Promise<TestClient> {
  const {
    initialPath = '/',
    origin = 'http://localhost:8000',
    plugins = [],
    ...routerOptions
  } = options

  const ctx = new Context({ ...routerOptions, history: 'memory' })
  const fibers = plugins.map((entry) => {
    return Array.isArray(entry) ? ctx.plugin(entry[0], entry[1]) : ctx.plugin(entry)
  })
  await Promise.all(fibers)

  const data = shallowReactive<LoaderData>({})
  const router = ctx.$router.createRouter({
    env: 'client',
    history: createMemoryHistory(ctx.$router.basename),
    data,
    origin,
  })
  ctx.$router.router = router

  const removeAfterEach = router.afterEach((to, _from, failure) => {
    if (failure) return
    const loc = toLocation(to.fullPath, origin)
    ctx.emit('router/change', { pathname: loc.pathname, search: loc.search, hash: loc.hash }, 'PUSH')
  })

  await router.push(initialPath)
  await router.isReady()

  return {
    ctx,
    router,
    get location() {
      return toLocation(router.currentRoute.value.fullPath, origin)
    },
    get loaderData() {
      return data
    },
    async navigate(to: string) {
      await router.push(to)
    },
    async revalidate() {
      const current = router.currentRoute.value.fullPath
      await router.replace({ path: current, force: true })
    },
    async render() {
      const app = createVueApp(ctx, data, true)
      app.use(router)
      return renderToString(app)
    },
    async dispose() {
      removeAfterEach()
      await Promise.all(fibers.map(fiber => fiber.dispose()))
    },
  }
}
