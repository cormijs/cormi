import { readdirSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { isDirectory, winPath } from '../utils/path.ts'
import { defineRoutes, type DefineRoute } from './defineRoutes.ts'
import { byLongestFirst, createRouteId, isRouteModuleFile } from './utils.ts'

/**
 * Convention routes from a pages directory (`opts.base`):
 *
 * - `index.tsx` -> `/`, `users/index.tsx` -> `/users`
 * - `users.tsx` + `users/foo.tsx` -> `/users` layout with nested `foo`
 * - `$id.tsx` -> `:id`, `$.tsx` -> `*`, `not.nested.tsx` -> `not/nested`
 */
export function getConventionRoutes(opts: { base: string; prefix?: string; exclude?: RegExp[]; extensions?: string[] }) {
  const files: Record<string, string> = {}
  if (!isDirectory(opts.base)) return {}
  visitFiles({
    dir: opts.base,
    visitor: (file) => {
      const routeId = createRouteId(file)
      if (isRouteModuleFile({ file: winPath(file), exclude: opts.exclude, extensions: opts.extensions })) {
        files[routeId] = winPath(file)
      }
    },
  })

  const routeIds = Object.keys(files).sort(byLongestFirst)
  const routeIdSet = new Set(routeIds)
  const parentToChildrenMap = new Map<string, string[]>()
  for (const childId of routeIds) {
    let slash = childId.lastIndexOf('/')
    while (slash > 0) {
      const parentId = childId.slice(0, slash)
      if (routeIdSet.has(parentId)) {
        let list = parentToChildrenMap.get(parentId)
        if (!list) parentToChildrenMap.set(parentId, list = [])
        list.push(childId)
      }
      slash = childId.lastIndexOf('/', slash - 1)
    }
  }

  function defineNestedRoutes(defineRoute: DefineRoute, parentId?: string) {
    const childRouteIds = parentId ? parentToChildrenMap.get(parentId) || [] : routeIds
    // longest ids first: a nested route is first defined at an outer level,
    // then overwritten when its actual parent defines its children
    for (const routeId of childRouteIds) {
      const routePath = createRoutePath(parentId ? routeId.slice(parentId.length + 1) : routeId)
      defineRoute({
        path: routePath,
        file: `${opts.prefix || ''}${files[routeId]}`,
        children() {
          defineNestedRoutes(defineRoute, routeId)
        },
      })
    }
  }

  return defineRoutes(defineNestedRoutes)
}

function visitFiles(opts: { dir: string; visitor: (file: string) => void; baseDir?: string }): void {
  const baseDir = opts.baseDir || opts.dir
  for (const dirent of readdirSync(opts.dir, { withFileTypes: true })) {
    const file = resolve(opts.dir, dirent.name)
    if (dirent.isDirectory()) {
      visitFiles({ dir: file, visitor: opts.visitor, baseDir })
    } else if (dirent.isFile()) {
      opts.visitor(relative(baseDir, file))
    }
  }
}

export function createRoutePath(routeId: string): string {
  let path = routeId
    // routes/$ -> routes/*
    .replace(/^\$$/, '*')
    // routes/docs.$ -> routes/docs/*, routes/docs/$ -> routes/docs/*
    .replace(/(\/|\.)\$$/, '/*')
    // routes/$user -> routes/:user
    .replace(/\$/g, ':')
    // routes/not.nested -> routes/not/nested
    .replace(/\./g, '/')

  // only replace two `index` in the end of path: /index/index -> /index
  path = /(^|\/)index\/index$/.test(path) ? path.replace(/\/index$/, '') : path
  // e/index -> e, index -> '', e/:index -> e/:index
  path = /\b\/?(?<!:)index$/.test(path) ? path.replace(/\/?index$/, '') : path
  path = /\b\/?README$/.test(path) ? path.replace(/\/?README$/, '') : path

  return path
}
