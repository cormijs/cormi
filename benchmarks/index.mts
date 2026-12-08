import { runHttpBenchmarks } from './http.mts'
import { runMicroBenchmarks } from './micro.mts'
import { type HttpResult, type MicroResult, printHttpTable, printMicroTable } from './utils.mts'

const args = new Set(process.argv.slice(2))
const asJson = args.has('--json')
const runAll = !args.has('http') && !args.has('micro')
const runHttpSuite = runAll || args.has('http')
const runMicroSuite = runAll || args.has('micro')

async function main() {
  if (!asJson) {
    console.log(`Cormi Performance Benchmark (Node ${process.version}, ${process.platform} ${process.arch})`)
  }

  const output: { http?: HttpResult[]; micro?: MicroResult[] } = {}

  if (runHttpSuite) {
    output.http = await runHttpBenchmarks()
    if (!asJson) printHttpTable('HTTP Server Throughput & Latency (16 concurrent, keep-alive, 2s/case)', output.http)
  }

  if (runMicroSuite) {
    output.micro = await runMicroBenchmarks()
    if (!asJson) printMicroTable('Core & Runtime Microbenchmarks', output.micro)
  }

  if (asJson) {
    console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, ...output }, null, 2))
  }
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
