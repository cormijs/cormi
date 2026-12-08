import Logger from '@cordisjs/plugin-logger'
import { TestClock } from '@cormijs/core'
import SQLite from '@minatojs/driver-sqlite'
import { Context } from 'cordis'
import Database from 'minato'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Cache } from '@cormijs/cache'
import { DatabaseCache } from '../src/index.ts'
import { testCache } from '../../cache/tests/contract.ts'

describe('DatabaseCache', () => {
  const ctx = new Context()
  let cache: Cache

  beforeAll(async () => {
    await ctx.plugin(Logger)
    ctx.plugin(Database)
    ctx.plugin(SQLite, { path: ':memory:' })
    ctx.plugin(DatabaseCache)
    // the cache waits for the driver
    for (let i = 0; i < 100 && !ctx.get('cache'); i++) await new Promise(resolve => setTimeout(resolve, 20))
    cache = ctx.get('cache')!
  })

  afterAll(() => ctx.registry.delete(DatabaseCache))

  testCache(() => cache)
})

describe('DatabaseCache with TestClock (in-memory SQLite)', () => {
  it('expires database-backed cache rows deterministically via TestClock', async () => {
    const ctx = new Context()
    const clock = new TestClock(ctx, '2026-06-01T00:00:00.000Z')
    await ctx.plugin(Logger)
    ctx.plugin(Database)
    ctx.plugin(SQLite, { path: ':memory:' })
    ctx.plugin(DatabaseCache)
    for (let i = 0; i < 100 && !ctx.get('cache'); i++) await new Promise(resolve => setTimeout(resolve, 20))

    try {
      const cache = ctx.get('cache')!
      await cache.set('session', 'tok_1', { user: 'alice' }, 5 * 60_000)
      expect(await cache.get('session', 'tok_1')).toEqual({ user: 'alice' })

      // 4m later: still valid
      await clock.advance('4m')
      expect(await cache.get('session', 'tok_1')).toEqual({ user: 'alice' })

      // 2m later (total 6m > 5m TTL): expired deterministically in SQLite
      await clock.advance('2m')
      expect(await cache.get('session', 'tok_1')).toBeUndefined()
    } finally {
      await ctx.registry.delete(DatabaseCache)
    }
  })
})
