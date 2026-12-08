import { Context, Service } from 'cordis'

declare module 'cordis' {
  interface Context {
    clock: Clock
  }
}

export type DurationUnit = 'ms' | 's' | 'm' | 'h' | 'd'
export type DurationInput = number | `${number}${DurationUnit}` | (string & {})

const UNIT_MS: Record<DurationUnit, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
}

const DURATION_RE = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)\s*$/i

/** Parse a duration in milliseconds or a compact string like `'500ms'`, `'30s'`, `'5m'`, `'2h'`, `'7d'`. */
export function parseDuration(input: DurationInput): number {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) {
      throw new RangeError(`invalid duration: ${input}`)
    }
    return input
  }
  const match = DURATION_RE.exec(input)
  if (!match) {
    throw new RangeError(`invalid duration: ${JSON.stringify(input)} (expected e.g. 500, '30s', '5m', '2h', '7d')`)
  }
  return Math.round(Number(match[1]) * UNIT_MS[match[2].toLowerCase() as DurationUnit])
}

/**
 * The clock of the app (`ctx.clock`).
 *
 * `start()` provides it on the root context, so every plugin can read
 * `ctx.clock` without declaring it in `inject`. In production/dev it delegates
 * to the real system clock; in `test` mode it is replaced by `TestClock` so
 * time-dependent logic (sessions, cache TTL, rate limits, scheduled tasks)
 * advances deterministically in memory.
 */
export class Clock extends Service {
  /** Whether this clock is a virtual test clock. */
  readonly virtual: boolean = false

  constructor(ctx: Context) {
    super(ctx, 'clock')
  }

  /** Current epoch timestamp in milliseconds. */
  now(): number {
    return Date.now()
  }

  /** Current time as a `Date` instance. */
  date(): Date {
    return new Date(this.now())
  }

  /** Resolve after `duration` has elapsed. */
  sleep(duration: DurationInput): Promise<void> {
    const ms = parseDuration(duration)
    return new Promise((resolve) => {
      const timer = globalThis.setTimeout(resolve, ms)
      if (typeof timer === 'object' && 'unref' in timer) timer.unref()
    })
  }

  /** Run `fn` once after `duration`; returns a disposer to cancel it. */
  setTimeout(fn: () => void, duration: DurationInput): () => void {
    const timer = globalThis.setTimeout(fn, parseDuration(duration))
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()
    return () => globalThis.clearTimeout(timer)
  }

  /** Run `fn` every `duration`; returns a disposer to stop it. */
  setInterval(fn: () => void, duration: DurationInput): () => void {
    const timer = globalThis.setInterval(fn, parseDuration(duration))
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()
    return () => globalThis.clearInterval(timer)
  }
}

interface ScheduledTask {
  id: number
  at: number
  interval?: number
  fn: () => void
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
}

/**
 * Deterministic in-process virtual clock for `test` mode.
 *
 * Advancing the clock with `advance()` fires due timers (`sleep`, `setTimeout`,
 * `setInterval`) in strict chronological order with microtask flushing between
 * steps, with zero real-time waiting.
 */
export class TestClock extends Clock {
  override readonly virtual = true

  private _now: number
  private _nextId = 1
  private _tasks = new Map<number, ScheduledTask>()

  constructor(ctx: Context, startTime: number | Date | string = Date.now()) {
    super(ctx)
    this._now = typeof startTime === 'number' ? startTime : new Date(startTime).getTime()
    ctx.effect(() => () => this._tasks.clear(), 'clear virtual clock')
  }

  override now(): number {
    return this._now
  }

  /** Number of pending virtual timers. */
  get pending(): number {
    return this._tasks.size
  }

  /** Jump the clock directly to a specific timestamp without firing intermediate timers. */
  set(time: number | Date | string): void {
    const value = typeof time === 'number' ? time : new Date(time).getTime()
    if (!Number.isFinite(value)) throw new RangeError(`invalid clock timestamp: ${time}`)
    this._now = value
  }

  override sleep(duration: DurationInput): Promise<void> {
    const ms = parseDuration(duration)
    if (ms === 0) return Promise.resolve()
    return new Promise((resolve) => {
      this.setTimeout(resolve, ms)
    })
  }

  override setTimeout(fn: () => void, duration: DurationInput): () => void {
    const id = this._nextId++
    const delay = parseDuration(duration)
    this._tasks.set(id, { id, at: this._now + delay, fn })
    return () => {
      this._tasks.delete(id)
    }
  }

  override setInterval(fn: () => void, duration: DurationInput): () => void {
    const id = this._nextId++
    const interval = Math.max(1, parseDuration(duration))
    this._tasks.set(id, { id, at: this._now + interval, interval, fn })
    return () => {
      this._tasks.delete(id)
    }
  }

  /**
   * Advance virtual time by `duration`, firing all scheduled timers due on or
   * before the target time in strict chronological order.
   */
  async advance(duration: DurationInput): Promise<void> {
    const delta = parseDuration(duration)
    const target = this._now + delta

    while (true) {
      let next: ScheduledTask | undefined
      for (const task of this._tasks.values()) {
        if (task.at > target) continue
        if (!next || task.at < next.at || (task.at === next.at && task.id < next.id)) {
          next = task
        }
      }
      if (!next) break

      this._now = Math.max(this._now, next.at)
      if (next.interval !== undefined) {
        next.at = this._now + next.interval
      } else {
        this._tasks.delete(next.id)
      }
      next.fn()
      await flushMicrotasks()
    }

    this._now = target
    await flushMicrotasks()
  }

  /** Cancel all pending virtual timers. */
  clear(): void {
    this._tasks.clear()
  }
}
