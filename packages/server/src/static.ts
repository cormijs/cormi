import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'
import { Readable } from 'node:stream'
import type {} from '@cordisjs/plugin-server'
import { Context } from 'cordis'

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mov': 'video/quicktime',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
}

/** The media type of a file by its extension, if it is a known one. */
export function getContentType(path: string): string | undefined {
  return TYPES[extname(path).toLowerCase()]
}

/** Directories of the build output that are not served: the server entry of the pages, the Node code of the app. */
const PRIVATE = new Set(['server', 'node', '.vite'])

const MAX_CACHED_FILE_SIZE = 64 * 1024

interface StaticEntry {
  file: string
  contentType: string
  size: string
  cacheControl: string
  body?: Buffer
}

function scanStaticFiles(root: string, dir = root, urlPrefix = '', entries = new Map<string, StaticEntry>()): Map<string, StaticEntry> {
  if (!existsSync(dir)) return entries
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    if (dir === root && PRIVATE.has(dirent.name)) continue
    const file = join(dir, dirent.name)
    const urlPath = `${urlPrefix}/${dirent.name}`
    if (dirent.isDirectory()) {
      scanStaticFiles(root, file, urlPath, entries)
    } else if (dirent.isFile()) {
      const stats = statSync(file)
      const contentType = getContentType(file) ?? 'application/octet-stream'
      const cacheControl = urlPath.startsWith('/static/') ? 'public, max-age=31536000, immutable' : 'no-cache'
      entries.set(urlPath, {
        file,
        contentType,
        size: String(stats.size),
        cacheControl,
        body: stats.size <= MAX_CACHED_FILE_SIZE ? readFileSync(file) : undefined,
      })
    }
  }
  return entries
}

/**
 * Serve the build output (start mode). Hashed assets below `static/` are
 * cached forever; everything else is revalidated.
 */
export function Static(ctx: Context) {
  const root = ctx.bundler.outDir
  const prefix = ctx.bundler.config.publicPath.replace(/\/$/, '')
  const prefixSlash = prefix + '/'
  const files = scanStaticFiles(root)

  ctx.server.use(async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    if (!files.size) return next()
    const rawUrl = req.url
    const qIndex = rawUrl.indexOf('?')
    let pathname = qIndex < 0 ? rawUrl : rawUrl.slice(0, qIndex)
    if (!pathname.startsWith(prefixSlash)) return next()
    if (pathname.includes('%')) {
      try {
        pathname = decodeURIComponent(pathname)
      } catch {
        return next()
      }
    }
    const entry = files.get(pathname.slice(prefix.length))
    if (!entry) return next()
    res.status = 200
    res.headers.set('content-type', entry.contentType)
    res.headers.set('content-length', entry.size)
    res.headers.set('cache-control', entry.cacheControl)
    res.body = req.method === 'HEAD'
      ? null
      : entry.body ?? Readable.toWeb(createReadStream(entry.file)) as ReadableStream
  })
}

export namespace Static {
  export const inject = ['server', 'bundler']
}
