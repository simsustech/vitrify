import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, normalize, resolve, sep } from 'node:path'
import { globSync } from 'glob'

/**
 * "Which spec files cover the file that just changed?" — the question the review loop could not
 * answer while e2e lived outside it: the reviewer annotates a page, the agent edits it, and then
 * either runs the whole suite or guesses.
 *
 * No Playwright feature answers it. `--only-changed` compares *test* files against git, and an
 * import graph maps nothing here, because an e2e spec never imports the page it exercises — it
 * navigates to its URL. The mapping is the app's own route table, read as data: `path: 'employee'`
 * … `component: () => import('../pages/employee/KennelLayout.vue')` says which module renders which
 * URL; a spec's `page.goto('/employee/kennellayout')` says which URL it exercises.
 *
 * Three rules, and every answer carries the rule that produced it, because a guess labelled as a
 * fact is what makes an agent run the wrong suite twice. The scanner is deliberately narrow and
 * hand-written (vitrify has no AST dependency and one is not earned for a route table): anything it
 * cannot pair — a template path, a spread — is reported in `unparsed`, never guessed at.
 */

export interface RouteEntry {
  /** The route's own segment, as written (`employee`, `kennellayout`, `''`). */
  path: string
  /** The full URL, parent segments joined (`/employee/kennellayout`). */
  full: string
  /** The module that renders it, relative to the app root, or null for a parent/redirect route. */
  module: string | null
  /** Bracket depth at the declaration — internal, used to recover nesting without a parser. */
  depth: number
  /** Where the declaration starts in the source — internal, so an import finds the route before it. */
  at: number
}

export interface RoutesIndex {
  routes: RouteEntry[]
  /** Declarations the scanner refused to pair, as text, so a human can see what to fix. */
  unparsed: string[]
}

export interface SpecEntry {
  /** Relative to the app root. */
  file: string
  /** URLs this spec navigates to: literals, and template literals' static prefix. */
  paths: string[]
}

export interface SpecsIndex {
  specs: SpecEntry[]
}

export type Rule = 'override' | 'route' | 'name'

export interface Target {
  file: string
  rule: Rule
}

export interface Targets {
  changed: string[]
  tests: Target[]
  /** Changed files no spec covers — a finding, and the reason silence is not an acceptable answer. */
  unmapped: string[]
}

export interface TargetOverrides {
  /** A path glob: `src/pages/employee/**`. */
  from: string
  /** Spec files it covers, relative to the app root. */
  tests: string[]
}

/** The spec-file count of the last index read, so an add or a delete is noticed. */
let specCount = -1

/**
 * Routes declared with a *static* import: `import BuildingsPage from '../pages/…'` and later
 * `component: BuildingsPage`, or `components: { default: BuildingsPage }`. The dynamic-import pass
 * above only sees `import('…')`, so a page wired this way came back `unmapped` — a page that has
 * specs reported as having none is worse than no answer at all.
 */
function staticImports(source: string, baseDir: string): Map<string, string> {
  const names = new Map<string, string>()
  for (const match of source.matchAll(
    /import\s+([A-Za-z_$][\w$]*)\s+from\s*(?:'([^']*)'|"([^"]*)"|`([^`]*)`)/g
  )) {
    const target = match[2] ?? match[3] ?? match[4] ?? ''
    if (!target || target.includes('${')) continue
    names.set(
      match[1],
      baseDir
        ? normalize(join(baseDir, target)).split(sep).join('/')
        : toPosix(target)
    )
  }
  for (const match of source.matchAll(
    /import\s*\{([^}]*)\}\s*from\s*(?:'([^']*)'|"([^"]*)"|`([^`]*)`)/g
  )) {
    const target = match[2] ?? match[3] ?? match[4] ?? ''
    if (!target || target.includes('${')) continue
    for (const part of match[1].split(',')) {
      const name = part
        .trim()
        .split(/\s+as\s+/)
        .pop()
        ?.trim()
      if (!name) continue
      names.set(
        name,
        baseDir
          ? normalize(join(baseDir, target)).split(sep).join('/')
          : toPosix(target)
      )
    }
  }
  return names
}

const PATH_TOKEN = /\bpath:\s*(?:'([^']*)'|"([^"]*)"|`([^`]*)`)/g
const IMPORT_TOKEN = /\bimport\(\s*(?:'([^']*)'|"([^"]*)"|`([^`]*)`)/g
const GOTO_TOKEN =
  /\b(?:page|frame|context)\.(?:goto|waitForURL)\(\s*(?:'([^']*)'|"([^"]*)"|`([^`]*)`)/g

/** Bracket depth at an index: how nesting is recovered without a parser. Cheap for a route table. */
function depthAt(source: string, index: number): number {
  let depth = 0
  for (let i = 0; i < index; i++) {
    const ch = source[i]
    if (ch === '{' || ch === '[') depth++
    else if (ch === '}' || ch === ']') depth--
  }
  return depth
}

/** `employee` + `kennellayout` → `/employee/kennellayout`; a root segment collapses to `/`. */
function joinPath(chain: string[], own: string): string {
  const parts = [...chain, own]
    .map((p) => p.replace(/^\/|\/$/g, ''))
    .filter((p) => p !== '')
  return parts.length ? `/${parts.join('/')}` : '/'
}

/** A URL reduced to what two of them can be compared by: no trailing slash, no query or hash. */
function asPath(value: string): string {
  const cut = value
    .replace(/[?#].*$/, '')
    .replace(/^\//, '')
    .replace(/\/$/, '')
  return cut === '' ? '/' : `/${cut}`
}

const toPosix = (value: string) =>
  value
    .split(sep)
    .join('/')
    .replace(/^\.?\//, '')

/** `*` is one segment, `**` is any number — a glob is a claim about paths, not a regex. */
export function matchGlob(pattern: string, file: string): boolean {
  const source = toPosix(pattern)
  const target = toPosix(file)
  const regex = source
    .split('**')
    .map((part) =>
      part
        .split('*')
        .map((piece) => piece.replace(/[.+?^$(){}|[\]\\]/g, '\\$&'))
        .join('[^/]*')
    )
    .join('.*')
  return new RegExp(`^${regex}$`).test(target)
}

/**
 * Read a vue-router-style route table as data.
 *
 * `baseDir` is the app-root-relative directory of the route file, so `import('../pages/x.vue')`
 * resolves to `src/pages/x.vue` and a changed *page file* can match its route.
 */
export function indexRoutes(source: string, baseDir = ''): RoutesIndex {
  const routes: RouteEntry[] = []
  const unparsed: string[] = []
  const open: RouteEntry[] = []

  for (const match of source.matchAll(PATH_TOKEN)) {
    const own = match[1] ?? match[2] ?? match[3] ?? ''
    const index = match.index ?? 0
    if (own.includes('${')) {
      unparsed.push(`path: ${own}`)
      continue
    }
    const depth = depthAt(source, index)
    while (open.length && open[open.length - 1].depth >= depth) open.pop()
    const entry: RouteEntry = {
      path: own,
      full: joinPath(
        open.map((route) => route.path),
        own
      ),
      module: null,
      depth,
      at: index
    }
    routes.push(entry)
    open.push(entry)
  }

  for (const match of source.matchAll(IMPORT_TOKEN)) {
    const target = match[1] ?? match[2] ?? match[3] ?? ''
    const index = match.index ?? 0
    if (target.includes('${')) {
      unparsed.push(`import: ${target}`)
      continue
    }
    // The import belongs to the innermost route declared *before* it — the object it sits in.
    // Position matters as much as depth: the paths are collected in an earlier pass, so without
    // `at` the owner of the first child's import would be its later sibling.
    const depth = depthAt(source, index)
    const owner = routes
      .filter((route) => route.at <= index && route.depth <= depth)
      .pop()
    if (!owner) {
      unparsed.push(`import: ${target}`)
      continue
    }
    owner.module = baseDir
      ? normalize(join(baseDir, target)).split(sep).join('/')
      : toPosix(target)
  }

  // Static-import wiring: the name declared in the route resolves to the module it was imported from.
  const names = staticImports(source, baseDir)
  const ordered = routes.slice().sort((a, b) => a.at - b.at)
  for (let i = 0; i < ordered.length; i++) {
    const route = ordered[i]
    if (route.module) continue
    const slice = source.slice(route.at, ordered[i + 1]?.at ?? source.length)
    const wiring = /(?:component|default)\s*:\s*([A-Za-z_$][\w$]*)/.exec(slice)
    const module = wiring ? names.get(wiring[1]) : undefined
    if (module) route.module = module
  }

  if (/\.\.\.\s*[A-Za-z_][A-Za-z0-9_]*/.test(source)) {
    unparsed.push('spread: a route group (its paths are not in this file)')
  }

  return { routes: routes.filter((route) => route.module), unparsed }
}

/** The URL-shaped literals a spec navigates to. A concatenated or templated goto is not one. */
export function specPaths(source: string): string[] {
  const paths: string[] = []
  for (const match of source.matchAll(GOTO_TOKEN)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim()
    // `'/x/' + id` is a URL built at runtime: taking `\x` would attribute a page to a spec that
    // navigates somewhere else. A template literal is kept only as its static prefix.
    const end = (match.index ?? 0) + match[0].length
    if (match[3] === undefined && source.slice(end).trimStart().startsWith('+'))
      continue
    const literal = raw.includes('${') ? raw.slice(0, raw.indexOf('${')) : raw
    if (!literal.startsWith('/')) continue
    paths.push(asPath(literal))
  }
  return paths
}

export function indexSpecs(
  entries: { file: string; source: string }[]
): SpecsIndex {
  return {
    specs: entries.map((entry) => ({
      file: toPosix(entry.file),
      paths: specPaths(entry.source)
    }))
  }
}

/**
 * The answer: which spec files cover these changed files, and by which rule.
 *
 * `changed` and the spec files are relative to the app root. Overrides always win — they are the
 * authored answer, for an app whose router is not a literal table or whose spec names no URL.
 */
export function resolveTargets({
  changed,
  routes,
  specs,
  overrides = []
}: {
  changed: string[]
  routes: RoutesIndex
  specs: SpecsIndex
  overrides?: TargetOverrides[]
}): Targets {
  const tests = new Map<string, Rule>()
  const unmapped: string[] = []
  const add = (file: string, rule: Rule) => {
    if (!tests.has(file) || rule === 'override') tests.set(file, rule)
  }

  for (const raw of changed) {
    const file = toPosix(raw)
    let answered = false

    for (const override of overrides) {
      if (!matchGlob(override.from, file)) continue
      for (const test of override.tests) add(toPosix(test), 'override')
      answered = true
    }
    if (answered) continue

    const route = routes.routes.find(
      (entry) =>
        entry.module &&
        (file === entry.module || file.endsWith(`/${entry.module}`))
    )
    if (route) {
      // A route with parameters is a URL *prefix*: `/employee/agenda/:date?` is exercised by
      // `/employee/agenda/2024-01-01`, and comparing the whole pattern would match nothing.
      const prefix = route.full
        .split('/')
        .filter((segment) => segment && !segment.startsWith(':'))
        .join('/')
      const scoped = prefix ? `/${prefix}` : '/'
      // An index route (`path: ''`) renders a parent URL — `/employee` — and every spec that visits
      // any child page navigates *through* it. Prefix-matching there would name the whole suite,
      // which is the same as naming nothing, so it matches only exactly.
      const isIndex = route.path.trim() === ''
      const covered = specs.specs.filter((spec) =>
        spec.paths.some(
          (path) =>
            path === scoped || (!isIndex && path.startsWith(`${scoped}/`))
        )
      )
      for (const spec of covered) add(spec.file, 'route')
      // A route that named its specs is exact; widening it would undo the exactness.
      if (covered.length) continue
    }

    // The module's own name, as a candidate: a component with no route of its own, or specs that
    // navigate to a URL the router builds at runtime, still deserve a lead rather than silence.
    const stem = file.replace(/^.*\//, '').replace(/\.(vue|tsx|jsx|ts|js)$/, '')
    const named = specs.specs.filter((spec) =>
      spec.file.toLowerCase().includes(stem.toLowerCase())
    )
    for (const spec of named) add(spec.file, 'name')
    if (named.length) continue

    unmapped.push(file)
  }

  return {
    changed: changed.map(toPosix),
    tests: [...tests].map(([file, rule]) => ({ file, rule })),
    unmapped
  }
}

/**
 * The index the plugin keeps hot: read once, answer per change. Rebuilt only when the route table or
 * a spec file changes — a directory read a few times an hour, not one per keystroke.
 */
/**
 * Whether the index must be read again: the route table was edited, or a spec file was added,
 * removed or touched. A dev server's watcher only covers its own root, and a monorepo puts the
 * specs beside the app rather than under it — so the index checks its inputs instead of trusting an
 * event it may never receive.
 */
export function indexStale({
  root,
  routesFile,
  specsGlob,
  builtAt
}: {
  root: string
  routesFile: string
  specsGlob: string
  builtAt: number
}): boolean {
  try {
    if (statSync(resolve(root, routesFile)).mtimeMs > builtAt) return true
  } catch {
    // A missing route table is not staleness: a build with no table answers `missing` and stays.
  }
  const files = globSync(specsGlob, {
    cwd: root,
    nodir: true,
    ignore: ['**/node_modules/**']
  })
  if (files.length !== specCount) return true
  for (const file of files) {
    try {
      if (statSync(join(root, file)).mtimeMs > builtAt) return true
    } catch {
      return true
    }
  }
  return false
}

export function buildIndex({
  root,
  routesFile,
  specsGlob
}: {
  root: string
  routesFile: string
  specsGlob: string
}): { routes: RoutesIndex; specs: SpecsIndex; missing: string[] } {
  const missing: string[] = []
  const routesPath = resolve(root, routesFile)
  let routes: RoutesIndex = { routes: [], unparsed: [] }
  if (existsSync(routesPath)) {
    routes = indexRoutes(
      readFileSync(routesPath, 'utf8'),
      dirname(routesFile).split(sep).join('/')
    )
  } else {
    missing.push(routesFile)
  }
  const files = globSync(specsGlob, {
    cwd: root,
    nodir: true,
    ignore: ['**/node_modules/**']
  })
  const entries = files.map((file) => ({
    file,
    source: readFileSync(join(root, file), 'utf8')
  }))
  specCount = files.length
  return { routes, specs: indexSpecs(entries), missing }
}
