import http from 'node:http'
import { performance } from 'node:perf_hooks'

export interface MicroResult {
  name: string
  opsPerSec: number
  avgUs: number
  p50Us: number
  p95Us: number
  p99Us: number
  samples: number
}

export interface HttpResult {
  name: string
  reqPerSec: number
  avgMs: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  totalRequests: number
  errors: number
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return sorted[idx]
}

export async function benchMicro(
  name: string,
  fn: () => unknown | Promise<unknown>,
  options: { warmup?: number; targetMs?: number; minSamples?: number } = {},
): Promise<MicroResult> {
  const warmup = options.warmup ?? 100
  const targetMs = options.targetMs ?? 600
  const minSamples = options.minSamples ?? 100

  for (let i = 0; i < warmup; i++) {
    await fn()
  }

  // Calibrate batch size so each sample is comfortably above timer resolution
  const calStart = performance.now()
  const calCount = 20
  for (let i = 0; i < calCount; i++) {
    await fn()
  }
  const calPerOpMs = (performance.now() - calStart) / calCount
  const batchSize = calPerOpMs < 0.2 ? Math.max(1, Math.min(2000, Math.ceil(1.0 / Math.max(calPerOpMs, 0.0005)))) : 1

  const samplesUs: number[] = []
  const runStart = performance.now()
  let totalOps = 0

  while (samplesUs.length < minSamples || performance.now() - runStart < targetMs) {
    const t0 = performance.now()
    for (let i = 0; i < batchSize; i++) {
      await fn()
    }
    const elapsedMs = performance.now() - t0
    samplesUs.push((elapsedMs * 1000) / batchSize)
    totalOps += batchSize
    if (samplesUs.length >= 2000) break
  }

  const totalSec = (performance.now() - runStart) / 1000
  const sorted = [...samplesUs].sort((a, b) => a - b)
  const avgUs = samplesUs.reduce((a, b) => a + b, 0) / samplesUs.length

  return {
    name,
    opsPerSec: totalOps / totalSec,
    avgUs,
    p50Us: percentile(sorted, 50),
    p95Us: percentile(sorted, 95),
    p99Us: percentile(sorted, 99),
    samples: totalOps,
  }
}

function httpGet(url: URL, agent: http.Agent, headers?: Record<string, string>): Promise<{ status: number; bytes: number }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: 'GET',
        agent,
        headers,
      },
      (res) => {
        let bytes = 0
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length
        })
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, bytes })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

export async function benchHttp(
  name: string,
  urlString: string,
  options: {
    concurrency?: number
    durationMs?: number
    warmupRequests?: number
    expectedStatus?: number
    headers?: Record<string, string>
  } = {},
): Promise<HttpResult> {
  const concurrency = options.concurrency ?? 16
  const durationMs = options.durationMs ?? 2000
  const warmupRequests = options.warmupRequests ?? 200
  const expectedStatus = options.expectedStatus ?? 200
  const url = new URL(urlString)
  const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency })

  try {
    // Warmup
    let warmupDone = 0
    await Promise.all(
      Array.from({ length: Math.min(concurrency, 8) }, async () => {
        while (warmupDone < warmupRequests) {
          warmupDone++
          const res = await httpGet(url, agent, options.headers)
          if (res.status !== expectedStatus) {
            throw new Error(`Warmup failed for ${name}: expected status ${expectedStatus}, got ${res.status}`)
          }
        }
      }),
    )

    const latenciesMs: number[] = []
    let errors = 0
    const start = performance.now()
    const deadline = start + durationMs

    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (performance.now() < deadline) {
          const t0 = performance.now()
          try {
            const res = await httpGet(url, agent, options.headers)
            const dt = performance.now() - t0
            if (res.status !== expectedStatus) {
              errors++
            } else {
              latenciesMs.push(dt)
            }
          } catch {
            errors++
          }
        }
      }),
    )

    const elapsedSec = (performance.now() - start) / 1000
    const sorted = [...latenciesMs].sort((a, b) => a - b)
    const totalRequests = latenciesMs.length + errors
    const avgMs = latenciesMs.length ? latenciesMs.reduce((a, b) => a + b, 0) / latenciesMs.length : 0

    return {
      name,
      reqPerSec: latenciesMs.length / elapsedSec,
      avgMs,
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      p99Ms: percentile(sorted, 99),
      totalRequests,
      errors,
    }
  } finally {
    agent.destroy()
  }
}

export function formatNum(n: number, digits = 1): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

export function printHttpTable(title: string, results: HttpResult[]) {
  console.log(`\n### ${title}\n`)
  console.log('| Scenario | req/s | avg (ms) | p50 (ms) | p95 (ms) | p99 (ms) | errors |')
  console.log('|---|---:|---:|---:|---:|---:|---:|')
  for (const r of results) {
    console.log(
      `| ${r.name} | ${formatNum(r.reqPerSec, 0)} | ${formatNum(r.avgMs, 2)} | ${formatNum(r.p50Ms, 2)} | ${formatNum(r.p95Ms, 2)} | ${formatNum(r.p99Ms, 2)} | ${r.errors} |`,
    )
  }
}

export function printMicroTable(title: string, results: MicroResult[]) {
  console.log(`\n### ${title}\n`)
  console.log('| Benchmark | ops/s | avg (µs) | p50 (µs) | p95 (µs) | p99 (µs) |')
  console.log('|---|---:|---:|---:|---:|---:|')
  for (const r of results) {
    console.log(
      `| ${r.name} | ${formatNum(r.opsPerSec, 0)} | ${formatNum(r.avgUs, 2)} | ${formatNum(r.p50Us, 2)} | ${formatNum(r.p95Us, 2)} | ${formatNum(r.p99Us, 2)} |`,
    )
  }
}
