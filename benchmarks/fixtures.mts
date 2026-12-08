import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NodeBuild } from '../packages/core/src/index.ts'

export interface BenchFixture {
  dir: string
  build: NodeBuild
}

export function createFixture(apiRouteCount: number, pageCount: number): BenchFixture {
  const dir = mkdtempSync(join(tmpdir(), 'cormi-bench-'))
  const apiDir = join(dir, 'server/api')
  const nodeApiDir = join(dir, 'dist/node/server/api')
  const pagesDir = join(dir, 'src/pages')
  const distStaticDir = join(dir, 'dist/static')
  mkdirSync(apiDir, { recursive: true })
  mkdirSync(nodeApiDir, { recursive: true })
  mkdirSync(pagesDir, { recursive: true })
  mkdirSync(distStaticDir, { recursive: true })

  const routes: { id: string; path: string; file: string }[] = []
  const files: Record<string, string> = {}

  const addApi = (id: string, routePath: string, relFile: string, code: string) => {
    const srcPath = join(dir, relFile)
    const builtRel = relFile
    const builtPath = join(dir, 'dist/node', builtRel)
    mkdirSync(join(srcPath, '..'), { recursive: true })
    mkdirSync(join(builtPath, '..'), { recursive: true })
    writeFileSync(srcPath, code)
    writeFileSync(builtPath, code)
    routes.push({ id, path: routePath, file: relFile })
    files[relFile] = builtRel
  }

  addApi('ping', '/api/ping', 'server/api/ping.mjs', `export function GET() { return { ok: true } }\n`)

  for (let i = 0; i < apiRouteCount; i++) {
    addApi(
      `v1/group${i}/index`,
      `/api/v1/group${i}`,
      `server/api/v1/group${i}/index.mjs`,
      `export function GET() { return { group: ${i} } }\n`,
    )
    addApi(
      `v1/group${i}/[id]`,
      `/api/v1/group${i}/:id`,
      `server/api/v1/group${i}/[id].mjs`,
      `export function GET(_req, { params }) { return { group: ${i}, id: params.id } }\n`,
    )
  }

  addApi(
    'v1/org/[org]/item/[id]',
    '/api/v1/org/:org/item/:id',
    'server/api/v1/org/[org]/item/[id].mjs',
    `export function GET(_req, { params }) { return { org: params.org, id: params.id } }\n`,
  )

  for (let i = 0; i < pageCount; i++) {
    const sectionDir = join(pagesDir, `section${i % 10}/sub${i}`)
    mkdirSync(sectionDir, { recursive: true })
    writeFileSync(
      join(sectionDir, 'index.tsx'),
      `export async function loader() { return { i: ${i} } }\nexport default function Page() { return null }\n`,
    )
    if (i % 5 === 0) {
      writeFileSync(
        join(sectionDir, '$id.tsx'),
        `export default function Detail() { return null }\n`,
      )
    }
  }

  writeFileSync(
    join(distStaticDir, 'app-abc123.js'),
    `// bench asset\n` + `export const payload = ${JSON.stringify('x'.repeat(4096))};\n`,
  )

  return {
    dir,
    build: {
      files,
      data: {
        server: {
          plugins: [],
          routes,
        },
      },
    },
  }
}
