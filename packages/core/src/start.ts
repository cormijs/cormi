import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import Include from '@cordisjs/plugin-include'
import Loader, { type Entry, type EntryOptions } from '@cordisjs/plugin-loader'
import Logger from '@cordisjs/plugin-logger-console'
import Timer from '@cordisjs/plugin-timer'
import { Context, Fiber, type Plugin } from 'cordis'
import { Cli } from './cli.ts'
import { Clock, TestClock } from './clock.ts'
import { loadNodeBuild } from './compile.ts'
import { Cormi } from './cormi.ts'
import { loadEnv } from './env.ts'
import { Workspace } from './workspace.ts'

// `FiberState` is a const enum in cordis' typings
const FAILED = 3

let tsRegistered = false

async function ensureTypeScript() {
  if (tsRegistered) return
  tsRegistered = true
  try {
    const specifier = 'tsx/esm/api'
    const { register } = await import(specifier)
    register()
  } catch {}
}

/**
 * Override a plugin entry from `cormi.yml` (typically in `test` mode):
 * - `false`: skip loading the plugin completely
 * - `{ name?, config? }`: swap the package name and/or config
 * - `{ plugin, config? }`: replace with an inline Cordis plugin
 * - `Plugin`: replace with an inline Cordis plugin (keeping the original config)
 */
export type PluginOverride =
  | false
  | Plugin
  | { name?: string; config?: any }
  | { plugin: Plugin; config?: any }

export interface StartOptions extends Cormi.Options {
  /** the plugin tree, relative to `cwd` (default `cormi.yml`; `false` skips loading a file) */
  config?: string | false
  /** reload node plugins and the plugin tree when their files change */
  hmr?: boolean
  /** print logs to the console (default `true`) */
  logger?: boolean
  /**
   * Virtual clock option for `test` mode:
   * - omitted or `true`: start a `TestClock` at the current system time (in `test` mode)
   * - `number | Date | string`: start a `TestClock` at the given fixed timestamp
   * - `false`: use the real system `Clock` even in `test` mode
   */
  clock?: boolean | number | Date | string
  /** Override or disable plugins declared in `cormi.yml` by their entry `name`. */
  overrides?: Record<string, PluginOverride>
  /** Register additional plugins or services on the root context after core services initialize. */
  setup?: (ctx: Context) => void | Promise<void>
}

function isInlinePlugin(override: PluginOverride): override is Plugin {
  return typeof override === 'function' || (typeof override === 'object' && override !== null && 'apply' in override && typeof override.apply === 'function')
}

function installOverrides(ctx: Context, overrides: Record<string, PluginOverride>) {
  let builtinCounter = 0
  const registerBuiltin = (plugin: Plugin) => {
    const key = `cormi-override-${builtinCounter++}`
    ctx.loader.builtins[key] = plugin
    return `cordis:${key}`
  }

  ctx.on('loader/entry-init', (entry: Entry) => {
    const originalUpdate = entry.update.bind(entry)
    entry.update = async (options: Partial<EntryOptions>, create = false, force = false) => {
      const name = options.name ?? entry.options.name
      if (name && Object.prototype.hasOwnProperty.call(overrides, name)) {
        const override = overrides[name]
        if (override === false) {
          return originalUpdate({ ...options, disabled: true }, create, force)
        }
        if (isInlinePlugin(override)) {
          return originalUpdate({ ...options, name: registerBuiltin(override) }, create, force)
        }
        if ('plugin' in override) {
          return originalUpdate({
            ...options,
            name: registerBuiltin(override.plugin),
            config: override.config !== undefined ? override.config : options.config,
          }, create, force)
        }
        return originalUpdate({
          ...options,
          ...(override.name !== undefined ? { name: override.name } : {}),
          ...(override.config !== undefined ? { config: override.config } : {}),
        }, create, force)
      }
      return originalUpdate(options, create, force)
    }
  })
}

/**
 * Start a cormi app:
 *
 * ```
 * root Context
 * ├─ logger-console, timer
 * ├─ ctx.cormi, ctx.cli, ctx.clock (provided on the root context)
 * ├─ ctx.workspace                 (plugins/*, resolved before the plugin tree loads)
 * ├─ hmr                           (with `hmr: true`)
 * └─ loader
 *    └─ include → cormi.yml         (the plugin tree)
 * ```
 *
 * The returned context keeps running until `stop()` is called.
 */
export async function start(options: StartOptions) {
  if (options.mode !== 'start') await ensureTypeScript()
  const cwd = resolve(options.cwd)
  loadEnv({ cwd, envFile: '.env' })
  process.env.NODE_ENV ??= options.mode === 'dev' ? 'development' : 'production'
  // in production, the plugin tree imports the compiled code of the app instead of its sources
  const build = options.mode === 'start' ? await loadNodeBuild(cwd) : undefined

  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(cwd).href + '/'
  if (options.logger !== false) await ctx.plugin(Logger)
  await ctx.plugin(Timer)
  // eslint-disable-next-line no-new
  new Cormi(ctx, { cwd, mode: options.mode, build })
  // eslint-disable-next-line no-new
  new Cli(ctx)
  const useVirtualClock = options.clock !== false && (options.mode === 'test' || options.clock !== undefined)
  if (useVirtualClock) {
    const startTime = typeof options.clock === 'boolean' || options.clock === undefined ? undefined : options.clock
    // eslint-disable-next-line no-new
    new TestClock(ctx, startTime)
  } else {
    // eslint-disable-next-line no-new
    new Clock(ctx)
  }
  await ctx.plugin(Workspace)
  await ctx.plugin(Loader)
  // the app does not depend on the include plugin, so it is a builtin of the loader
  ctx.loader.builtins.include = Include
  if (options.overrides) {
    installOverrides(ctx, options.overrides)
  }
  if (options.hmr) {
    const { default: Hmr } = await import('@cordisjs/plugin-hmr')
    ctx.plugin(Hmr, {
      root: [cwd],
      ignored: ['**/node_modules/**', '**/.git/**', 'src/**', 'dist/**', 'public/**'],
      debounce: 100,
    })
  }
  if (options.setup) {
    await options.setup(ctx)
  }
  if (options.config !== false) {
    await ctx.loader.create({ name: 'cordis:include', config: { path: options.config ?? 'cormi.yml' } })
  }
  return ctx
}

function* fibers(ctx: Context): Generator<Fiber> {
  for (const runtime of ctx.registry.values()) {
    yield* runtime.fibers
  }
}

/**
 * Wait until no plugin is loading or unloading, including the modules the
 * loader is still importing. Plugins waiting for a service nobody provides
 * stay pending; they do not block.
 */
export async function idle(ctx: Context) {
  while (true) {
    const tasks: Promise<unknown>[] = [...ctx.get('loader')?.getTasks() ?? []]
    for (const fiber of fibers(ctx)) {
      if (fiber.inertia) tasks.push(fiber.inertia)
    }
    if (!tasks.length) return
    await Promise.allSettled(tasks)
  }
}

/** Wait until the plugin tree has loaded; throws if a plugin failed. */
export async function settle(ctx: Context) {
  await idle(ctx)
  const failed = [...fibers(ctx)].filter(fiber => fiber.state === FAILED)
  if (failed.length) {
    throw new Error(`failed to load ${failed.map(fiber => fiber.name).join(', ')}, see the errors above`)
  }
}

/** Dispose every plugin of the app. */
export async function stop(ctx: Context) {
  const roots = [...fibers(ctx)].filter(fiber => fiber.parent.fiber === ctx.fiber)
  await Promise.all(roots.map(fiber => fiber.dispose()))
}
