import { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import { parseDuration, TestClock } from '../src/clock.ts'

describe('parseDuration', () => {
  it('parses numbers and compact duration strings', () => {
    expect(parseDuration(250)).toBe(250)
    expect(parseDuration('500ms')).toBe(500)
    expect(parseDuration('30s')).toBe(30_000)
    expect(parseDuration('5m')).toBe(300_000)
    expect(parseDuration('2h')).toBe(7_200_000)
    expect(parseDuration('7d')).toBe(7 * 86_400_000)
    expect(parseDuration('1.5s')).toBe(1_500)
  })

  it('rejects negative or malformed durations', () => {
    expect(() => parseDuration(-1)).toThrow(RangeError)
    expect(() => parseDuration('forever')).toThrow(RangeError)
  })
})

describe('TestClock', () => {
  it('advances virtual time and fires timers in strict chronological order', async () => {
    const ctx = new Context()
    const clock = new TestClock(ctx, '2026-01-01T00:00:00.000Z')
    const events: string[] = []

    clock.setTimeout(() => events.push(`t2@${clock.now()}`), '2m')
    clock.setTimeout(() => events.push(`t1@${clock.now()}`), '30s')
    clock.setTimeout(() => events.push(`t3@${clock.now()}`), '5m')

    expect(clock.virtual).toBe(true)
    expect(clock.pending).toBe(3)

    await clock.advance('2m')
    expect(events).toEqual([
      `t1@${Date.UTC(2026, 0, 1, 0, 0, 30)}`,
      `t2@${Date.UTC(2026, 0, 1, 0, 2, 0)}`,
    ])
    expect(clock.pending).toBe(1)

    await clock.advance('3m')
    expect(events).toHaveLength(3)
    expect(clock.now()).toBe(Date.UTC(2026, 0, 1, 0, 5, 0))
    expect(clock.pending).toBe(0)
  })

  it('flushes chained async sleep() calls deterministically within a single advance()', async () => {
    const ctx = new Context()
    const clock = new TestClock(ctx, 0)
    const steps: number[] = []

    const workflow = (async () => {
      steps.push(clock.now())
      await clock.sleep('10s')
      steps.push(clock.now())
      await clock.sleep('20s')
      steps.push(clock.now())
      await clock.sleep('30s')
      steps.push(clock.now())
    })()

    await clock.advance('1m')
    await workflow
    expect(steps).toEqual([0, 10_000, 30_000, 60_000])
  })

  it('repeats setInterval ticks until disposed', async () => {
    const ctx = new Context()
    const clock = new TestClock(ctx, 0)
    const ticks: number[] = []

    const stop = clock.setInterval(() => {
      ticks.push(clock.now())
      if (ticks.length === 3) stop()
    }, '10s')

    await clock.advance('1m')
    expect(ticks).toEqual([10_000, 20_000, 30_000])
    expect(clock.pending).toBe(0)
  })
})
