import { AsyncLocalStorage } from 'node:async_hooks'
import { type Clock, settle, start, type StartOptions, stop, type TestClock } from '@cormijs/core'
import { type ApiClient, createApiClient, LOADER_ENDPOINT, REDIRECT_HEADER } from '@cormijs/runtime'
import type { Context } from 'cordis'
import './http.ts'

type FetchFn = (input: string | URL | globalThis.Request, init?: RequestInit) => Promise<globalThis.Response>

// Concurrency-safe AsyncLocalStorage dispatcher for `session.withFetch()`.
// Ref-counted so `globalThis.fetch` is restored cleanly when no scopes are active.
const fetchStorage = new AsyncLocalStorage<FetchFn>()
let nativeFetch: typeof globalThis.fetch | undefined
let activeFetchScopes = 0

async function runWithScopedFetch<T>(fetcher: FetchFn, fn: () => Promise<T> | T): Promise<T> {
  if (activeFetchScopes === 0) {
    nativeFetch = globalThis.fetch
    globalThis.fetch = ((input: any, init?: any) => {
      const scoped = fetchStorage.getStore()
      return scoped ? scoped(input, init) : nativeFetch!(input, init)
    }) as typeof globalThis.fetch
  }
  activeFetchScopes++
  try {
    return await fetchStorage.run(fetcher, fn)
  } finally {
    activeFetchScopes--
    if (activeFetchScopes === 0 && nativeFetch) {
      globalThis.fetch = nativeFetch
      nativeFetch = undefined
    }
  }
}

interface StoredCookie {
  name: string
  value: string
  domain: string
  hostOnly: boolean
  path: string
  expiresAt?: number
  secure: boolean
}

/** RFC 6265 §5.1.3 domain-matching. */
function domainMatches(hostname: string, cookieDomain: string): boolean {
  const host = hostname.toLowerCase()
  const domain = cookieDomain.toLowerCase()
  if (host === domain) return true
  // IP addresses only match exactly
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) return false
  return host.endsWith(`.${domain}`)
}

/** RFC 6265 §5.1.4 default-path calculation from the request URI path. */
function defaultPath(requestPath: string): string {
  if (!requestPath || !requestPath.startsWith('/')) return '/'
  const lastSlash = requestPath.lastIndexOf('/')
  if (lastSlash <= 0) return '/'
  return requestPath.slice(0, lastSlash)
}

/** RFC 6265 §5.1.4 path-matching with segment boundary check. */
function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true
  if (!requestPath.startsWith(cookiePath)) return false
  if (cookiePath.endsWith('/')) return true
  return requestPath[cookiePath.length] === '/'
}

const DEFAULT_ORIGIN = new URL('http://localhost:8000')

/**
 * RFC 6265-compliant, clock-aware in-memory cookie jar for deterministic
 * single-process tests. Supports host-only vs `Domain` isolation, default-path
 * computation, path boundary matching, `Secure`, `Max-Age` priority over
 * `Expires`, and lockstep expiration with `app.clock`.
 */
export class CookieJar {
  private _store = new Map<string, StoredCookie>()

  constructor(private _now: () => number = () => Date.now()) {}

  private _prune() {
    const now = this._now()
    for (const [key, cookie] of this._store) {
      if (cookie.expiresAt !== undefined && cookie.expiresAt <= now) {
        this._store.delete(key)
      }
    }
  }

  /** Record any `Set-Cookie` headers from a response for `requestUrl`. */
  capture(response: Response, requestUrl: URL = DEFAULT_ORIGIN): void {
    const rawCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : []
    const now = this._now()
    const requestHost = requestUrl.hostname.toLowerCase()

    for (const header of rawCookies) {
      const parts = header.split(';').map(part => part.trim()).filter(Boolean)
      if (!parts.length) continue
      const eq = parts[0].indexOf('=')
      if (eq < 0) continue
      const name = parts[0].slice(0, eq).trim()
      const value = parts[0].slice(eq + 1).trim()
      if (!name) continue

      let path: string | undefined
      let domainAttr: string | undefined
      let maxAgeExpiresAt: number | undefined
      let expiresAttrAt: number | undefined
      let secure = false

      for (const attr of parts.slice(1)) {
        const attrEq = attr.indexOf('=')
        const attrName = (attrEq < 0 ? attr : attr.slice(0, attrEq)).trim().toLowerCase()
        const attrValue = attrEq < 0 ? '' : attr.slice(attrEq + 1).trim()
        if (attrName === 'path' && attrValue.startsWith('/')) {
          path = attrValue
        } else if (attrName === 'domain' && attrValue) {
          domainAttr = attrValue.replace(/^\.+/, '').toLowerCase()
        } else if (attrName === 'max-age') {
          const seconds = Number(attrValue)
          if (Number.isFinite(seconds)) {
            maxAgeExpiresAt = seconds <= 0 ? now : now + seconds * 1000
          }
        } else if (attrName === 'expires') {
          const ts = Date.parse(attrValue)
          if (Number.isFinite(ts)) expiresAttrAt = ts
        } else if (attrName === 'secure') {
          secure = true
        }
      }

      // RFC 6265 §5.3: reject Domain attributes that do not domain-match the request host
      let domain = requestHost
      let hostOnly = true
      if (domainAttr) {
        if (!domainMatches(requestHost, domainAttr)) continue
        domain = domainAttr
        hostOnly = false
      }

      const resolvedPath = path ?? defaultPath(requestUrl.pathname)
      // RFC 6265 §5.3: Max-Age takes precedence over Expires
      const expiresAt = maxAgeExpiresAt !== undefined ? maxAgeExpiresAt : expiresAttrAt
      const key = `${domain}\0${resolvedPath}\0${name}`

      if (expiresAt !== undefined && expiresAt <= now) {
        this._store.delete(key)
      } else {
        this._store.set(key, { name, value, domain, hostOnly, path: resolvedPath, expiresAt, secure })
      }
    }
  }

  /** Build the `Cookie` request header for a target URL, or `undefined` if none match. */
  header(url: URL): string | undefined {
    this._prune()
    const host = url.hostname.toLowerCase()
    const matched: StoredCookie[] = []
    for (const cookie of this._store.values()) {
      if (cookie.secure && url.protocol !== 'https:') continue
      if (cookie.hostOnly ? host !== cookie.domain : !domainMatches(host, cookie.domain)) continue
      if (!pathMatches(url.pathname, cookie.path)) continue
      matched.push(cookie)
    }
    if (!matched.length) return undefined
    // RFC 6265 §5.4: cookies with longer paths are listed first
    matched.sort((a, b) => b.path.length - a.path.length)
    return matched.map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
  }

  /** Read a single non-expired cookie value by name (optionally scoped to a URL). */
  get(name: string, url?: URL): string | undefined {
    this._prune()
    const host = url?.hostname.toLowerCase()
    for (const cookie of this._store.values()) {
      if (cookie.name !== name) continue
      if (url) {
        if (cookie.secure && url.protocol !== 'https:') continue
        if (cookie.hostOnly ? host !== cookie.domain : !domainMatches(host!, cookie.domain)) continue
        if (!pathMatches(url.pathname, cookie.path)) continue
      }
      return cookie.value
    }
    return undefined
  }

  /** Snapshot of all non-expired cookies as a name-value record. */
  all(): Record<string, string> {
    this._prune()
    const result: Record<string, string> = {}
    for (const cookie of this._store.values()) {
      result[cookie.name] = cookie.value
    }
    return result
  }

  /** Remove all stored cookies. */
  clear(): void {
    this._store.clear()
  }
}

export interface TestSessionOptions {
  /** Default headers attached to every request in this session (e.g. `x-forwarded-for`, `authorization`). */
  headers?: HeadersInit
  /** Default origin for relative URLs (default `http://localhost:8000`). */
  origin?: string
}

export interface TestPage {
  /** Final pathname + search after following any redirects. */
  readonly url: string
  /** HTTP status code of the final response. */
  readonly status: number
  /** Redirect locations followed before reaching `url`. */
  readonly redirects: string[]
  /** Raw HTML document returned by the app. */
  readonly html: string
  /** Visible text extracted from the rendered page markup, with normalized whitespace. */
  readonly text: string
  /** Deserialized React Router / SSR hydration `loaderData`, if present. */
  readonly loaderData: Record<string, any>
  /** Deserialized SSR hydration `errors`, if present. */
  readonly errors: Record<string, any> | null
  /** Underlying final `Response`. */
  readonly response: globalThis.Response
}

export interface TestLoaderResult<T = any> {
  readonly status: number
  readonly redirect?: string
  readonly data?: T
  readonly response: globalThis.Response
}

export interface VisitOptions {
  /** Maximum number of 3xx redirects to follow (default `10`; set `0` to disable). */
  maxRedirects?: number
  /** Extra request headers merged onto the page request. */
  headers?: HeadersInit
}

export interface TestSession {
  /** RFC 6265-compliant, clock-aware cookie jar for this simulated client. */
  readonly cookies: CookieJar
  /** Stateful in-process `fetch` that automatically sends and captures cookies. */
  fetch(input: string | URL | globalThis.Request, init?: RequestInit): Promise<globalThis.Response>
  /** End-to-end typed RPC client wired to `session.fetch`. */
  readonly api: ApiClient
  /**
   * Visit a page route in-process (SSR + server loaders + redirect following),
   * returning the final URL, rendered HTML/text, and hydrated `loaderData`.
   */
  visit(path: string, options?: VisitOptions): Promise<TestPage>
  /**
   * Call a route's server `loader` via `/__cormi/loader` in-process with this
   * session's cookies, returning parsed JSON or the redirect target.
   */
  loader<T = any>(routeId: string, url?: string, base?: string): Promise<TestLoaderResult<T>>
  /**
   * Run client-side code that calls bare `fetch()` with `globalThis.fetch`
   * scoped to `session.fetch` via `AsyncLocalStorage` (safe under concurrency).
   */
  withFetch<T>(fn: () => Promise<T> | T): Promise<T>
}

export interface CreateAppOptions extends Omit<StartOptions, 'cwd' | 'mode'> {
  /** root directory of the app (default `process.cwd()`) */
  cwd?: string
}

export interface TestApp {
  readonly ctx: Context
  /** Deterministic virtual clock for this app instance. */
  readonly clock: TestClock
  /** Send a stateless HTTP request to the app in-process, without binding a port. */
  fetch(input: string | URL | globalThis.Request, init?: RequestInit): Promise<globalThis.Response>
  /** Stateless typed RPC client wired to `app.fetch`. */
  readonly api: ApiClient
  /** Create an isolated simulated client session with its own clock-aware `CookieJar` and typed `api` client. */
  session(options?: TestSessionOptions): TestSession
  /** Dispose the app and its services. */
  close(): Promise<void>
}

/** Returned by `createApp({ clock: false })` when using the real system clock. */
export interface RealClockTestApp extends Omit<TestApp, 'clock'> {
  /** Real system clock (`virtual === false`). */
  readonly clock: Clock
}

/**
 * Load a Cormi app in `test` mode for deterministic single-process testing
 * (`app.fetch()`, `app.session()`, `app.clock.advance()`), without starting a
 * dev server, binding a network port, or spawning external containers.
 */
export function createApp(options: CreateAppOptions & { clock: false }): Promise<RealClockTestApp>
export function createApp(options?: CreateAppOptions & { clock?: Exclude<CreateAppOptions['clock'], false> }): Promise<TestApp>
export async function createApp(options: CreateAppOptions = {}): Promise<TestApp | RealClockTestApp> {
  const ctx = await start({
    cwd: options.cwd ?? process.cwd(),
    mode: 'test',
    logger: options.logger ?? false,
    config: options.config,
    clock: options.clock,
    overrides: options.overrides,
    setup: options.setup,
  })
  try {
    await settle(ctx)
  } catch (error) {
    await stop(ctx)
    throw error
  }

  const dispatch = (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const server = ctx.get('server')
    if (!server) throw new Error('ctx.server is not available: is @cormijs/preset in cormi.yml?')
    return server.fetch(input, init)
  }

  const createSession = (sessionOptions: TestSessionOptions = {}): TestSession => {
    const origin = sessionOptions.origin ?? 'http://localhost:8000'
    const cookies = new CookieJar(() => ctx.clock.now())

    const sessionFetch: FetchFn = async (input, init) => {
      const url = input instanceof globalThis.Request
        ? new URL(input.url)
        : new URL(String(input), origin)

      const headers = new Headers(sessionOptions.headers)
      if (input instanceof globalThis.Request) {
        input.headers.forEach((value, key) => headers.set(key, value))
      }
      if (init?.headers) {
        new Headers(init.headers).forEach((value, key) => headers.set(key, value))
      }
      const jarHeader = cookies.header(url)
      if (jarHeader) {
        const existing = headers.get('cookie')
        headers.set('cookie', existing ? `${jarHeader}; ${existing}` : jarHeader)
      }

      const response = input instanceof globalThis.Request
        ? await dispatch(new globalThis.Request(input, { ...init, headers }))
        : await dispatch(url, { ...init, headers })

      cookies.capture(response, url)
      return response
    }

    const api = createApiClient({ fetch: sessionFetch })

    const visit = async (path: string, visitOptions: VisitOptions = {}): Promise<TestPage> => {
      const maxRedirects = visitOptions.maxRedirects ?? 10
      const redirects: string[] = []
      let currentUrl = new URL(path, origin)
      let response!: globalThis.Response

      for (let hop = 0; hop <= maxRedirects; hop++) {
        const headers = new Headers(visitOptions.headers)
        if (!headers.has('accept')) headers.set('accept', 'text/html')
        response = await sessionFetch(currentUrl, { headers })
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location')
          if (!location || hop === maxRedirects) break
          redirects.push(location)
          currentUrl = new URL(location, currentUrl)
          continue
        }
        break
      }

      const html = await response.text()
      const hydration = parseHydrationData(html)
      return {
        url: currentUrl.pathname + currentUrl.search,
        status: response.status,
        redirects,
        html,
        text: extractVisibleText(html),
        loaderData: hydration.loaderData,
        errors: hydration.errors,
        response,
      }
    }

    const loader = async <T = any>(routeId: string, url = '/', base = '/'): Promise<TestLoaderResult<T>> => {
      const endpoint = `${base.replace(/\/$/, '')}/${LOADER_ENDPOINT}?route=${encodeURIComponent(routeId)}&url=${encodeURIComponent(url)}`
      const response = await sessionFetch(endpoint, { headers: { accept: 'application/json' } })
      const redirect = response.headers.get(REDIRECT_HEADER) ?? undefined
      if (redirect || response.status === 204) {
        return { status: response.status, redirect, response }
      }
      const text = await response.text()
      let data: T | undefined
      if (text) {
        try {
          data = JSON.parse(text) as T
        } catch {
          data = text as unknown as T
        }
      }
      return { status: response.status, data, response }
    }

    const withFetch = <T>(fn: () => Promise<T> | T): Promise<T> => {
      return runWithScopedFetch(sessionFetch, fn)
    }

    return { cookies, fetch: sessionFetch, api, visit, loader, withFetch }
  }

  return {
    ctx,
    clock: ctx.clock,
    fetch: dispatch,
    api: createApiClient({ fetch: dispatch }),
    session: createSession,
    close() {
      return stop(ctx)
    },
  }
}

const HYDRATION_RE = /window\.__staticRouterHydrationData\s*=\s*JSON\.parse\(("(?:\\.|[^"\\])*")\)/

function parseHydrationData(html: string): { loaderData: Record<string, any>; errors: Record<string, any> | null } {
  const match = HYDRATION_RE.exec(html)
  if (!match) return { loaderData: {}, errors: null }
  try {
    const parsed = JSON.parse(JSON.parse(match[1]))
    return {
      loaderData: parsed?.loaderData ?? {},
      errors: parsed?.errors ?? null,
    }
  } catch {
    return { loaderData: {}, errors: null }
  }
}

function extractVisibleText(html: string): string {
  const rootMatch = /<div\s+id=["']root["'][^>]*>([\s\S]*?)<\/div>\s*<script/i.exec(html)
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html)
  const snippet = rootMatch?.[1] ?? bodyMatch?.[1] ?? html
  return snippet
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, '\'')
    .replace(/\s+/g, ' ')
    .trim()
}
