# 确定性测试

Cormi 的服务端与浏览器端都是 TypeScript 编写的 Cordis `Context`。借助这一同构特性，`createApp()` 可以在**单个 Node 进程**里同时运行应用的接口、中间件、数据库、SSR 页面、浏览器端路由以及全局虚拟时钟——不绑定 TCP 端口、不启动 Docker 容器、不需要预先 `cormi build`，单次全栈端到端验证通常在毫秒级完成。

## 快速开始

从 `@cormijs/cormi` 导入 `createApp()`，在 Vitest 中加载应用：

```ts
import { createApp } from '@cormijs/cormi'
import { describe, expect, it } from 'vitest'

describe('auth flow', () => {
  it('signs in, accesses protected routes, and expires after 7 days', async () => {
    const app = await createApp({
      cwd: process.cwd(),
      clock: '2026-06-01T00:00:00.000Z',
    })
    try {
      const alice = app.session()

      // 未登录访问 /admin，跟随服务端 loader 重定向到 /login
      const redirected = await alice.visit('/admin')
      expect(redirected.redirects).toEqual(['/login'])
      expect(redirected.url).toBe('/login')

      // 登录：CookieJar 自动记录 Set-Cookie
      await alice.api.post('/api/login', { name: 'alice', password: 'cormi' })
      expect(await alice.api.get('/api/me')).toEqual({ name: 'alice', role: 'admin' })

      // 再次访问 /admin，验证 SSR 渲染结果与 hydrated loaderData
      const admin = await alice.visit('/admin')
      expect(admin.url).toBe('/admin')
      expect(admin.loaderData.admin).toEqual({ name: 'alice' })
      expect(admin.text).toContain('Admin of alice')

      // 虚拟时钟瞬时快进 7 天：客户端 Cookie 与服务端会话同步过期
      await app.clock.advance('7d')
      expect((await alice.fetch('/api/me')).status).toBe(401)
    } finally {
      await app.close()
    }
  })
})
```

## 虚拟时钟（`ctx.clock` / `app.clock`）

`start()` 在根 Context 上自动提供 `ctx.clock` 服务（任何插件无需声明 `inject` 即可通过 `ctx.get('clock')` 或 `ctx.clock` 访问）：

- 生产 / 开发模式：`ctx.clock` 透传系统真实时钟。
- 测试模式（`mode: 'test'`）：默认注入确定性虚拟时钟 `TestClock`，并通过 `app.clock` 暴露。

内置的 `@cormijs/cache`、`@cormijs/cache-database` 和 `@cormijs/plugin-rate-limit` 都已接入 `ctx.clock`；在业务代码和自定义插件中，也应使用 `ctx.clock.now()` / `ctx.clock.date()` / `ctx.clock.sleep()` 替代直接调用 `Date.now()`，这样所有时间逻辑都可以在内存中瞬间验证：

```ts
// 触发限流后，瞬时快进 1 分钟即可验证窗口重置（零真实等待）
await app.clock.advance('1m')

// 支持毫秒数或紧凑时长字符串：'500ms' | '30s' | '5m' | '2h' | '7d'
await app.clock.advance(5_000)

// 直接跳转到指定时间点（不触发中间定时器）
app.clock.set('2026-12-01T00:00:00.000Z')
```

如果需要测试真实系统时钟，可在 `createApp({ clock: false })` 中关闭虚拟时钟。

## 会话与多用户隔离（`app.session()`）

- `app.fetch()` / `app.api` 是无状态的，适合单次接口测试。
- `app.session(options?)` 会创建一个独立的模拟客户端，内置**时钟感知的 `CookieJar`**、有状态 `session.fetch()` 和绑定好 `session.fetch` 的类型化 RPC 客户端 `session.api`。

可以在同一个测试用例里同时创建多个会话来验证权限与隔离：

```ts
const alice = app.session()
const bob = app.session({ headers: { 'x-forwarded-for': '203.0.113.10' } })

await alice.api.post('/api/login', { name: 'alice', password: 'cormi' })
expect(alice.cookies.get('cormi.sid')).toBeTruthy()
expect(bob.cookies.get('cormi.sid')).toBeUndefined()
```

当 `app.clock.advance()` 快进超过 Cookie 的 `Max-Age` 或 `Expires` 时，`CookieJar` 会与服务端的 `ctx.cache` 同步淘汰过期 Cookie。

## 声明式服务覆写（`overrides`）与内存数据库

无需修改 `cormi.yml`，通过 `overrides` 即可在测试态拦截并替换任意外部 I/O 插件（例如将 Redis 降级为内存缓存、将 Postgres 替换为内存 SQLite、收紧限流参数，或禁用不需要的插件）：

```ts
const app = await createApp({
  cwd: process.cwd(),
  clock: '2026-06-01T00:00:00.000Z',
  overrides: {
    // 生产 Postgres 驱动 -> 进程内真实 SQLite 内存库（支持完整 SQL 约束与事务）
    '@minatojs/driver-postgres': {
      name: '@minatojs/driver-sqlite',
      config: { path: ':memory:' },
    },
    // Redis 缓存 -> 内存缓存
    '@cormijs/cache-redis': { name: '@cormijs/cache', config: {} },
    // 收紧限流阈值方便单测
    '@cormijs/plugin-rate-limit': { config: { path: '/api/login', max: 2, window: 10_000 } },
    // 纯 API 测试可直接跳过打包器
    '@cormijs/vite': false,
  },
})
```

如果想不依赖 `cormi.yml` 直接用代码组装一个轻量测试应用，可以传入 `config: false` 与 `setup(ctx)`：

```ts
const app = await createApp({
  config: false,
  setup(ctx) {
    // 直接挂载所需插件或测试替身
  },
})
```

## 前端页面、Loader 与客户端路由测试

Cormi 提供两层单进程前端测试能力，均与 `app.clock` 和 `session.cookies` 共享同一进程上下文。

### 1. 页面访问与服务端 Loader（UI 框架无关）

适用于 React 与 Vue 应用：

- `await session.visit(path, { maxRedirects?, headers? })`：以 `Accept: text/html` 访问页面，自动跟随 3xx 重定向，返回：
  - `url`：最终路径（含 query）
  - `redirects`：经过的重定向链
  - `status`：最终 HTTP 状态码
  - `html` / `text`：渲染后的 HTML 与去除标签/注释后的可见文本
  - `loaderData` / `errors`：从页面 hydration 数据解析出的各路由 loader 结果
- `await session.loader(routeId, url?, base?)`：直接调用 `/__cormi/loader` 端点，返回 `{ status, redirect, data, response }`。
- `await session.withFetch(fn)`：在执行任意前端函数期间将 `globalThis.fetch` 临时绑定到 `session.fetch`，让前端代码中的 `fetch()` 透明打到进程内服务端。

### 2. 客户端 Cordis Context 与内存路由（`createTestClient`）

当需要验证浏览器端运行时插件（`src/app.ts`、`ctx.wrap()`、`router/change` 事件）、`clientLoader` 与组件渲染流转时，可以使用 `@cormijs/react/client` 或 `@cormijs/vue/client` 提供的 `createTestClient()`。

::: code-group

```ts [React]
import { join } from 'node:path'
import { createApp } from '@cormijs/cormi'
import type { Context, TestClient } from '@cormijs/react/client'

const app = await createApp({ cwd: appDir, clock: '2026-06-01T00:00:00.000Z' })
await app.ctx.app.flush()

const vite = app.ctx.get('vite')!
const { routes, routeModules } = await vite.ssrLoadModule(join(appDir, 'src/.cormi/routes.ts'))
const { createTestClient } = await vite.ssrLoadModule('@cormijs/react/client')

const user = app.session()
const client: TestClient = await createTestClient({
  routes,
  routeModules,
  initialPath: '/admin',
  fetch: user.fetch,
  plugins: [
    (ctx: Context) => {
      ctx.on('router/change', loc => console.log(loc.pathname))
    },
  ],
})

// 未登录访问 /admin -> fetchLoader -> /__cormi/loader -> 重定向至 /login
expect(client.location.pathname).toBe('/login')

await user.api.post('/api/login', { name: 'alice', password: 'cormi' })
await client.navigate('/admin')
expect(client.loaderData.admin).toEqual({ name: 'alice' })
expect(client.render()).toContain('Admin of alice')

// 快进 7 天后重新校验路由：会话过期自动跳回 /login
await app.clock.advance('7d')
await client.revalidate()
expect(client.location.pathname).toBe('/login')

await client.dispose()
await app.close()
```

```ts [Vue]
import { join } from 'node:path'
import { createApp } from '@cormijs/cormi'
import type { Context, TestClient } from '@cormijs/vue/client'

const app = await createApp({ cwd: appDir, clock: '2026-06-01T00:00:00.000Z' })
await app.ctx.app.flush()

const vite = app.ctx.get('vite')!
const { routes, routeModules } = await vite.ssrLoadModule(join(appDir, 'src/.cormi/routes.ts'))
const { createTestClient } = await vite.ssrLoadModule('@cormijs/vue/client')

const user = app.session()
const client: TestClient = await createTestClient({
  routes,
  routeModules,
  initialPath: '/',
  fetch: user.fetch,
})

await client.navigate('/about')
expect(client.location.pathname).toBe('/about')
expect(await client.render()).toContain('About')

await client.dispose()
await app.close()
```

:::

## 与真实浏览器 E2E 的分工

单进程确定性测试用于覆盖 **90% 以上的全栈业务逻辑、权限流转、数据持久化、SSR 与时间敏感场景**，把迭代反馈压缩到毫秒级；对于依赖真实浏览器渲染引擎的场景（CSS 布局、焦点/键盘交互、真实 CORS/Cookie 沙箱、微前端隔离），仍建议配合 Playwright 编写少量关键路径的端到端测试。
