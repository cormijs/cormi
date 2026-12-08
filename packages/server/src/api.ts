import { existsSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { watch } from 'chokidar'
import { ModuleReloader, NODE_DIR, Schema, winPath } from '@cormijs/core'
import type { Context, Fiber } from 'cordis'
import { match, type MatchFunction } from 'path-to-regexp'
import type { ServerRequest } from './http.ts'
import { getRequestContext, type RequestContext } from './middleware.ts'

// `FiberState` is a const enum in cordis' typings
const ACTIVE = 2

type Params = Partial<Record<string, string | string[]>>

/** What an API handler receives besides the request. */
export interface ApiContext<P = Params, B = any> extends RequestContext {
  params: P
  /** the context of the route: the services its module injects (`export const inject`) */
  ctx: Context
  readonly _body?: B
}

export type ApiHandler<P = Params> = (request: Request, context: ApiContext<P>) => unknown

/** An API route module: handlers by method (`GET`, `POST`…), or `default` for every method. */
export interface ApiModule {
  /** the services the handlers use, as a plugin injects them */
  inject?: string[] | Record<string, unknown>
  /**
   * The route requires a signed-in user (`@cormijs/plugin-auth`): `true`, or
   * a check of the user. The route waits for the `auth` service, so without
   * it the route answers 503 rather than being open.
   */
  auth?: unknown
  [method: string]: unknown
}

/** An API route, as plugins see it. */
export interface ApiRouteInfo {
  /** e.g. `/api/users/:id` */
  path: string
  /** the source file, relative to the app root */
  file: string
  module: ApiModule
}

/** An API route of an app that serves, as the console shows it. */
export interface ApiRouteStatus {
  path: string
  /** the source file, relative to the app root */
  file: string
  /** the methods of its handlers; `*` for a `default` handler */
  methods: string[]
  /** `user`: it requires a signed-in user; `check`: a check of the user */
  auth?: 'user' | 'check'
  inject: string[]
  /** `waiting`: for services (`waits`); `failed`: its module did not load (`error`) */
  status: 'ready' | 'waiting' | 'failed'
  waits?: string[]
  error?: string
}

// by the root of the app (shared across src/ and lib/ module instances): the routes it serves now
const APPS_KEY = Symbol.for('cormi.apiRoutes')
const MODULES_KEY = Symbol.for('cormi.apiRouteModules')
const apps: Map<string, () => ApiRouteStatus[]> = ((globalThis as any)[APPS_KEY] ??= new Map())
const appModules: Map<string, () => ApiRouteInfo[]> = ((globalThis as any)[MODULES_KEY] ??= new Map())

/** The API routes of an app that serves (`server/api`), with their status, e.g. for the console. */
export function getApiRoutes(ctx: Context): ApiRouteStatus[] {
  return apps.get(ctx.cormi.cwd)?.() ?? []
}

/** The loaded API route modules of an app that serves (`server/api`). */
export function getApiRouteModules(ctx: Context): ApiRouteInfo[] {
  return appModules.get(ctx.cormi.cwd)?.() ?? []
}

declare module 'cordis' {
  interface Events {
    /**
     * The server code was loaded (again): `getApiRoutes()` has the routes.
     * @mode emit
     */
    'api/update'(): void
    /**
     * An API route is requested: a response that a listener returns is sent
     * instead of the handler's, e.g. a 401 of `@cormijs/plugin-auth`.
     * @mode serial
     */
    'api/request'(route: ApiRouteInfo, request: Request, context: ApiContext): Response | void | Promise<Response | void>
  }
}

interface ApiRoute {
  id: string
  path: string
  file: string
  match: MatchFunction<Params>
  isStatic: boolean
  module?: ApiModule
  fiber?: Fiber
  info?: ApiRouteInfo
  allowHeader?: string
  /** the module could not be loaded */
  error?: unknown
}

// by the request of Node, see getRequestContext()
const apiRequests = new WeakSet<object>()

/** Whether a request is below the prefix of the API routes: pages do not answer it. */
export function isApiRequest(req: ServerRequest) {
  return apiRequests.has(req._req)
}

/** `users/[id]` -> `/api/users/:id`, `files/[...path]` -> `/api/files/*path`, `users/index` -> `/api/users` */
export function toApiPath(prefix: string, id: string) {
  const path = id.split('/')
    .map(segment => segment.replace(/^\[\.\.\.(\w+)\]$/, '*$1').replace(/^\[(\w+)\]$/, ':$1'))
    .join('/')
    .replace(/(^|\/)index$/, '')
  return path ? `${prefix}/${path}` : prefix
}

/** The modules of a directory of API routes, by their ids: `users/[id].ts` -> `users/[id]`. */
function scanApiFiles(dir: string, base = ''): [id: string, file: string][] {
  if (!existsSync(dir)) return []
  const result: [string, string][] = []
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    if (dirent.name.startsWith('.')) continue
    const file = join(dir, dirent.name)
    if (dirent.isDirectory()) {
      result.push(...scanApiFiles(file, `${base}${dirent.name}/`))
    } else if (/\.[cm]?[jt]s$/.test(dirent.name) && !/\.d\.[cm]?ts$/.test(dirent.name)) {
      result.push([base + dirent.name.replace(/\.[cm]?[jt]s$/, ''), file])
    }
  }
  return result
}

function describeRoute(route: ApiRoute): ApiRouteStatus {
  const { module, fiber } = route
  const status: ApiRouteStatus = { path: route.path, file: route.file, methods: [], inject: [], status: 'ready' }
  if (route.error || !module || !fiber) {
    return { ...status, status: 'failed', error: String((route.error as Error)?.message ?? route.error).split('\n')[0] }
  }
  const order = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
  const rank = (method: string) => order.includes(method) ? order.indexOf(method) : order.length
  status.methods = Object.keys(module).filter(key => /^[A-Z]+$/.test(key) && typeof module[key] === 'function').sort((a, b) => rank(a) - rank(b))
  if (typeof module.default === 'function') status.methods.push('*')
  if (module.auth === true) status.auth = 'user'
  else if (typeof module.auth === 'function') status.auth = 'check'
  status.inject = Object.keys(fiber.inject)
  if (fiber.state !== ACTIVE) {
    status.status = 'waiting'
    status.waits = status.inject.filter(name => !fiber.ctx.get(name as any))
  }
  return status
}

/** The services of a route: those it injects, and `auth` if it requires a user. */
function getInject(module: ApiModule) {
  const inject = module.inject ?? []
  if (module.auth === undefined || module.auth === false) return inject
  return Array.isArray(inject) ? [...new Set([...inject, 'auth'])] : { ...inject, auth: { required: true } }
}

/** The plugin of a module: its namespace with `apply`, or its default export. */
function unwrapPlugin(module: any) {
  const plugin = typeof module?.apply === 'function' ? module : module?.default
  if (typeof plugin === 'function' || typeof plugin?.apply === 'function') return plugin
}

/** The files of the server code, by their paths relative to the app root. */
export interface ServerCode {
  /** `server/index.ts`, then `server/models/*.ts` */
  plugins: string[]
  routes: { id: string; path: string; file: string }[]
}

/** The server code of the sources: the plugins and API routes of `server/`, e.g. for `cormi info`. */
export function scanServerCode(ctx: Context, prefix = '/api'): ServerCode {
  const { cwd, paths } = ctx.cormi
  const root = paths.server
  const apiDir = join(root, 'api')
  const toRelative = (file: string) => winPath(relative(cwd, file))
  const plugins = [
    ...['index.ts', 'index.js'].map(file => join(root, file)).filter(existsSync).slice(0, 1),
    ...existsSync(join(root, 'models')) ? readdirSync(join(root, 'models')).filter(file => /\.[cm]?[jt]s$/.test(file) && !file.endsWith('.d.ts')).sort().map(file => join(root, 'models', file)) : [],
  ]
  const routes = scanApiFiles(apiDir).map(([id, file]) => ({ id, path: toApiPath(prefix, id), file: toRelative(file) }))
  return { plugins: plugins.map(toRelative), routes }
}

/** Generate `src/.cormi/api.d.ts` so the pages can call `server/api` with end-to-end types. */
export function renderApiTypes(ctx: Context, prefix = '/api') {
  const app = ctx.get('app')
  if (!app) return
  const { routes } = scanServerCode(ctx, prefix)
  if (!routes.length) return
  const toImport = (file: string) => {
    const path = winPath(relative(app.dir, ctx.cormi.resolve(file)))
    return path.startsWith('.') ? path : `./${path}`
  }
  return [
    `import type { ApiRouteContract } from '@cormijs/runtime'`,
    '',
    `declare module '@cormijs/runtime' {`,
    `  interface ApiRoutes {`,
    ...routes.map(route => `    ${JSON.stringify(route.path)}: ApiRouteContract<typeof import(${JSON.stringify(toImport(route.file))}), ${JSON.stringify(route.path)}>`),
    `  }`,
    `}`,
    '',
  ].join('\n')
}

/**
 * The server code of the app (`server/`):
 *
 * - `server/index.ts`: the app's own plugin, like `src/app.ts` in the browser
 * - `server/models/*.ts`: plugins, e.g. the tables of the database
 * - `server/api/**`: API routes, `users/[id].ts` -> `/api/users/:id`
 *
 * An API module exports handlers by method (`GET`, `POST`…) or a `default`
 * handler, and the services they use (`export const inject`): a handler
 * receives a fetch API `Request` and `{ params, ctx, state }`, where `ctx`
 * has those services, and returns a `Response` or a value sent as JSON.
 * Until the services are there, the route answers 503.
 *
 * The code runs when the app serves: in dev mode from its sources, and a
 * change below `server/` loads it again, with the files of the app it
 * imports; in production (`cormi start`) as `cormi build` compiled it.
 */
export async function ApiRoutes(ctx: Context, config: ApiRoutes.Config) {
  const { cormi } = ctx
  if (cormi.mode !== 'start') {
    ctx.inject(['app'], (ctx) => {
      ctx.app.file('api.d.ts', () => renderApiTypes(ctx, config.prefix))
    })
  }
  if (cormi.mode === 'build') {
    // compiled with the Node code of the app; the routes are known from the build in production
    ctx.on('build/node', (build) => {
      const code = scanServerCode(ctx, config.prefix)
      for (const file of [...code.plugins, ...code.routes.map(route => route.file)]) build.entries.add(cormi.resolve(file))
      build.data.server = code
    })
    return
  }
  // the server code runs when the app serves, not when it writes files
  if (!cormi.serving) return

  let getCode: () => ServerCode
  let importModule: (file: string) => Promise<any>
  // the next imports evaluate the modules anew
  let reload = () => {}
  if (cormi.mode === 'start') {
    const build = cormi.build!
    getCode = () => build.data.server ?? { plugins: [], routes: [] }
    importModule = file => import(pathToFileURL(join(cormi.cwd, NODE_DIR, build.files[file])).href)
  } else {
    if (existsSync(join(cormi.paths.src, 'api'))) {
      ctx.logger('server').warn('src/api is not loaded: the API routes are in server/api now')
    }
    const reloader = new ModuleReloader(cormi.cwd)
    getCode = () => scanServerCode(ctx, config.prefix)
    importModule = file => reloader.import(cormi.resolve(file))
    reload = () => reloader.invalidate()
  }
  let routes: ApiRoute[] = []
  let staticRoutes = new Map<string, ApiRoute>()
  let dynamicRoutes: ApiRoute[] = []
  let fibers: Fiber[] = []
  ctx.effect(() => {
    apps.set(cormi.cwd, () => routes.map(describeRoute))
    appModules.set(cormi.cwd, () => routes.filter(route => route.module && !route.error).map(route => route.info!))
    return () => {
      apps.delete(cormi.cwd)
      appModules.delete(cormi.cwd)
    }
  }, 'the API routes, for the console')

  const load = async () => {
    const code = getCode()
    // the plugins of the app: server/index.ts, then the models
    for (const file of code.plugins) {
      try {
        const plugin = unwrapPlugin(await importModule(file))
        if (!plugin) throw new Error(`${file} exports no plugin`)
        fibers.push(ctx.plugin(plugin))
      } catch (error) {
        ctx.logger('server').error(error)
      }
    }

    const found: ApiRoute[] = code.routes.map((route) => {
      const isStatic = !/[:*({?+[]/.test(route.path)
      return { ...route, isStatic, match: match(route.path, { decode: decodeURIComponent }) }
    })
    await Promise.all(found.map(async (route) => {
      try {
        const module: ApiModule = await importModule(route.file)
        route.module = module
        route.info = { path: route.path, file: route.file, module }
        route.allowHeader = Object.keys(module).filter(key => /^[A-Z]+$/.test(key) && typeof module[key] === 'function').join(', ')
        // a route is a plugin: its handlers run with the services it injects
        route.fiber = ctx.plugin({ name: `api ${route.path}`, inject: getInject(module), apply: () => {} })
        fibers.push(route.fiber)
      } catch (error) {
        route.error = error
        ctx.logger('server').error(error)
      }
    }))
    // fewer parameters first, so `/api/users/me` wins over `/api/users/:id`
    const params = (path: string) => path.match(/[:*]/g)?.length ?? 0
    routes = found.sort((a, b) => params(a.path) - params(b.path) || b.path.length - a.path.length)
    const nextStatic = new Map<string, ApiRoute>()
    const nextDynamic: ApiRoute[] = []
    for (const route of routes) {
      if (route.isStatic) nextStatic.set(route.path, route)
      else nextDynamic.push(route)
    }
    staticRoutes = nextStatic
    dynamicRoutes = nextDynamic
    ctx.emit('api/update')
  }

  const unload = async () => {
    const disposing = fibers
    fibers = []
    routes = []
    staticRoutes = new Map()
    dynamicRoutes = []
    await Promise.all(disposing.map(fiber => fiber.dispose()))
  }

  let disposed = false
  ctx.effect(() => () => {
    disposed = true
    return unload()
  }, 'load server code')

  if (ctx.cormi.mode === 'dev') {
    // the code is loaded again as a whole: the old plugins go before the new ones come, so a service is not provided twice
    let reloading: Promise<void> = Promise.resolve()
    let timer: ReturnType<typeof setTimeout> | undefined
    // changes in a burst (a save of several files) reload once
    const onReload = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        reloading = reloading.then(async () => {
          await unload()
          reload()
          await load()
          ctx.get('app')?.refresh()
          ctx.logger('server').info('reloaded the server code')
        })
      }, 100)
    }
    ctx.effect(() => {
      const watcher = watch(cormi.paths.server, { ignoreInitial: true })
      watcher.on('all', onReload)
      return () => {
        clearTimeout(timer)
        return watcher.close()
      }
    }, 'watch server code')
  }

  const EMPTY_PARAMS: Params = Object.freeze({})

  ctx.inject(['server'], (ctx) => {
    ctx.server.all(`${config.prefix}{/*rest}`, async (req, res, next) => {
      apiRequests.add(req._req)
      const rawUrl = req.url
      const qIndex = rawUrl.indexOf('?')
      const pathname = qIndex < 0 ? rawUrl : rawUrl.slice(0, qIndex)

      let route = staticRoutes.get(pathname)
      let params: Params = EMPTY_PARAMS
      if (!route) {
        for (const candidate of dynamicRoutes) {
          const matched = candidate.match(pathname)
          if (matched) {
            route = candidate
            params = matched.params
            break
          }
        }
      }

      if (route) {
        if (route.error || !route.module || !route.fiber) {
          const message = ctx.cormi.mode === 'dev' ? String((route.error as Error)?.stack ?? route.error) : 'Internal Server Error'
          return new Response(message, { status: 500 })
        }
        const { module, fiber } = route
        const handler = module[req.method] ?? (req.method === 'HEAD' ? module.GET : undefined) ?? module.default
        if (typeof handler !== 'function') {
          return new Response(null, { status: 405, headers: { allow: route.allowHeader ?? '' } })
        }
        if (fiber.state !== ACTIVE) {
          const missing = Object.keys(fiber.inject).filter(name => !fiber.ctx.get(name as any))
          return Response.json({ error: `the route waits for ${missing.join(', ') || 'its services'}` }, { status: 503, headers: { 'retry-after': '1' } })
        }
        const { request, state, ip } = getRequestContext(req)
        const context: ApiContext = { params, ctx: fiber.ctx, state, ip }
        const denied = await ctx.serial('api/request', route.info!, request, context)
        if (denied) return denied
        const result = await (handler as ApiHandler)(request, context)
        const response = result instanceof Response
          ? result
          : result && typeof (result as { toResponse?: () => Response }).toResponse === 'function'
            ? (result as { toResponse: () => Response }).toResponse()
            : Response.json(result ?? null)
        const cookies = response.headers.getSetCookie()
        if (cookies.length) res._res.setHeader('set-cookie', cookies)
        return response
      }
      // the other routes of ctx.server (not the pages), then not found: an unknown path is not a method that is not allowed
      const response = await next()
      if (response !== undefined || res.claimed) return response
      return Response.json({ error: 'not found' }, { status: 404 })
    })
  })

  await load()
  if (disposed) await unload()
}

export namespace ApiRoutes {
  export interface Config {
    /** URL prefix of the API routes of `server/api` */
    prefix: string
  }

  export const Config: Schema<Config> = Schema.object({
    prefix: Schema.string().default('/api').description('URL prefix of the API routes of server/api'),
  })
}
