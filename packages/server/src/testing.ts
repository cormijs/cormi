import { type Clock, settle, start, type StartOptions, stop, type TestClock } from '@cormijs/core'
import { type ApiClient, createApiClient } from '@cormijs/runtime'
import type { Context } from 'cordis'
import './http.ts'

interface StoredCookie {
  name: string
  value: string
  path: string
  expiresAt?: number
  secure: boolean
}

/**
 * Clock-aware in-memory cookie jar for deterministic single-process tests.
 * Advancing `app.clock` expires cookies on the client side in lockstep with
 * server-side session and cache TTLs.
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

  /** Record any `Set-Cookie` headers from a response. */
  capture(response: Response): void {
    const rawCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : []
    const now = this._now()
    for (const header of rawCookies) {
      const parts = header.split(';').map(part => part.trim()).filter(Boolean)
      if (!parts.length) continue
      const eq = parts[0].indexOf('=')
      if (eq < 0) continue
      const name = parts[0].slice(0, eq).trim()
      const value = parts[0].slice(eq + 1).trim()
      if (!name) continue

      let path = '/'
      let expiresAt: number | undefined
      let secure = false

      for (const attr of parts.slice(1)) {
        const attrEq = attr.indexOf('=')
        const attrName = (attrEq < 0 ? attr : attr.slice(0, attrEq)).trim().toLowerCase()
        const attrValue = attrEq < 0 ? '' : attr.slice(attrEq + 1).trim()
        if (attrName === 'path' && attrValue) {
          path = attrValue
        } else if (attrName === 'max-age') {
          const seconds = Number(attrValue)
          if (Number.isFinite(seconds)) {
            expiresAt = seconds <= 0 ? now : now + seconds * 1000
          }
        } else if (attrName === 'expires' && expiresAt === undefined) {
          const ts = Date.parse(attrValue)
          if (Number.isFinite(ts)) expiresAt = ts
        } else if (attrName === 'secure') {
          secure = true
        }
      }

      const key = `${path}\0${name}`
      if (expiresAt !== undefined && expiresAt <= now) {
        this._store.delete(key)
      } else {
        this._store.set(key, { name, value, path, expiresAt, secure })
      }
    }
  }

  /** Build the `Cookie` request header for a target URL, or `undefined` if none match. */
  header(url: URL): string | undefined {
    this._prune()
    const pairs: string[] = []
    for (const cookie of this._store.values()) {
      if (cookie.secure && url.protocol !== 'https:') continue
      if (!url.pathname.startsWith(cookie.path)) continue
      pairs.push(`${cookie.name}=${cookie.value}`)
    }
    return pairs.length ? pairs.join('; ') : undefined
  }

  /** Read a single non-expired cookie value by name. */
  get(name: string): string | undefined {
    this._prune()
    for (const cookie of this._store.values()) {
      if (cookie.name === name) return cookie.value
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

export interface TestSession {
  /** Clock-aware cookie jar for this simulated client. */
  readonly cookies: CookieJar
  /** Stateful in-process `fetch` that automatically sends and captures cookies. */
  fetch(input: string | URL | globalThis.Request, init?: RequestInit): Promise<globalThis.Response>
  /** End-to-end typed RPC client wired to `session.fetch`. */
  readonly api: ApiClient
  /**
   * Run client-side code (e.g. React Router loaders, `fetchLoader`, `@cormijs/plugin-request`)
   * with `globalThis.fetch` temporarily bound to `session.fetch`.
   */
  withFetch<T>(fn: () => Promise<T> | T): Promise<T>
}

export interface CreateAppOptions extends Omit<StartOptions, 'cwd' | 'mode'> {
  /** root directory of the app (default `process.cwd()`) */
  cwd?: string
}

export interface TestApp {
  readonly ctx: Context
  /**
   * Deterministic virtual clock for this app instance (created by default in
   * `test` mode unless `clock: false` was passed).
   */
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

/**
 * Load a Cormi app in `test` mode for deterministic single-process testing
 * (`app.fetch()`, `app.session()`, `app.clock.advance()`), without starting a
 * dev server, binding a network port, or spawning external containers.
 */
export async function createApp(options: CreateAppOptions = {}): Promise<TestApp> {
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

  const clock = ctx.clock as TestClock

  const createSession = (sessionOptions: TestSessionOptions = {}): TestSession => {
    const origin = sessionOptions.origin ?? 'http://localhost:8000'
    const cookies = new CookieJar(() => (ctx.clock as Clock).now())

    const sessionFetch = async (input: string | URL | globalThis.Request, init?: RequestInit) => {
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

      cookies.capture(response)
      return response
    }

    const api = createApiClient({ fetch: sessionFetch })

    const withFetch = async <T>(fn: () => Promise<T> | T): Promise<T> => {
      const previous = globalThis.fetch
      globalThis.fetch = sessionFetch as typeof globalThis.fetch
      try {
        return await fn()
      } finally {
        globalThis.fetch = previous
      }
    }

    return { cookies, fetch: sessionFetch, api, withFetch }
  }

  return {
    ctx,
    clock,
    fetch: dispatch,
    api: createApiClient({ fetch: dispatch }),
    session: createSession,
    close() {
      return stop(ctx)
    },
  }
}
