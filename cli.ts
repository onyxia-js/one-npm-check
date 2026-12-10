#!/usr/bin/env bun
import { constants } from 'node:fs'
import { access, mkdtemp, readdir, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

let oneManifest: string
try {
  oneManifest = import.meta.resolve('one/package.json')
} catch {
  oneManifest = new URL('../one/package.json', import.meta.url).href
}
const checker = join(dirname(fileURLToPath(oneManifest)), 'dist-lib/packages/one/src/check')
const { checkStylesheet } = await import(join(checker, 'css.js'))
const { checkJavaScript, includesTarget, platformOf, sourceFile } =
  await import(join(checker, 'javascript.js'))

const { parseSync, visitorKeys } = await import(
  join(dirname(checker), '../../one-bundler/src/oxc.js')
)

type Report = (
  code: string,
  offset: number,
  message: string,
  hint?: string,
  fix?: { start: number; end: number; text: string },
) => void

const unsupportedElementMembers = new Set([
  'adoptedStyleSheets',
  'appendChild',
  'attachShadow',
  'cloneNode',
  'innerHTML',
  'insertAdjacentHTML',
  'insertBefore',
  'insertRule',
  'outerHTML',
  'removeChild',
  'replaceChild',
  'replaceChildren',
  'shadowRoot',
])

type AstNode = {
  type: string
  start: number
  name?: string
  value?: unknown
  computed?: boolean
  object?: AstNode
  property?: AstNode
  key?: AstNode
  callee?: AstNode
  arguments?: AstNode[]
}

function staticProperty(key: AstNode | undefined, computed: boolean | undefined) {
  if (key?.type === 'Identifier' && !computed) return key.name
  if (key?.type === 'Literal' && typeof key.value === 'string') return key.value
}

function checkElementApis(file: string, source: string, report: Report) {
  const { program } = parseSync(file, source, /\.[cm]?js$/.test(file) ? { lang: 'jsx' } : undefined)

  function visit(node: AstNode, parent?: AstNode) {
    let key: AstNode | undefined
    if (node.type === 'MemberExpression') key = node.property
    if (node.type === 'Property' && parent?.type === 'ObjectPattern') key = node.key
    const name = staticProperty(key, node.computed)
    if (key && name && unsupportedElementMembers.has(name)) {
      report(
        'element-api',
        node.start,
        `"${name}" requires a browser DOM when used on a DOM object.`,
      )
    }
    if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
      const method = staticProperty(node.callee.property, node.callee.computed)
      const context = node.arguments?.[0]
      if (
        method === 'getContext' &&
        context?.type === 'Literal' &&
        typeof context.value === 'string' &&
        ['2d', 'webgl', 'webgl2', 'experimental-webgl', 'bitmaprenderer'].includes(context.value)
      ) {
        report(
          'canvas-context',
          context.start,
          `Canvas context "${context.value}" is unavailable on One native canvas elements.`,
        )
      }
    }
    for (const key of visitorKeys[node.type] ?? []) {
      const children = Reflect.get(node, key)
      if (Array.isArray(children)) {
        for (const child of children) {
          if (child?.type) visit(child, node)
        }
      } else if (children?.type) {
        visit(children, node)
      }
    }
  }

  visit(program)
}

const skippedPackages = new Set(['react', 'react-dom'])

const usage = `Usage: bunx one-npm-check <npm-package> [version-or-tag] [--debug]

Scans declared ESM entry files across Bun's installed production dependency tree.
Falls back to default entry files. Includes installed peer and optional dependencies.
Skips react and react-dom subtrees and web-suffixed files. Internal imports are not followed.
Stock Bun relaunches through the installed One CLI when available.
Use --debug to print the installed dependency tree before scanning.
Finding colors show estimated replacement difficulty when known:
green for a direct replacement, yellow for an adapter, red for substantial changes.
Findings are static signals. Dynamic access and APIs outside One's rules may be missed.

Exit codes: 0 no findings, 1 compatibility findings, 2 install or scan incomplete.`

type ExportTarget = string | null | ExportTarget[] | { [key: string]: ExportTarget }
type PackageManifest = {
  exports?: ExportTarget
  module?: string
  main?: string
  version?: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}
const extensions = ['.js', '.mjs', '.cjs', '.ts', '.jsx', '.tsx']

function chooseExport(target: ExportTarget | undefined): string | undefined {
  if (typeof target === 'string') return target.startsWith('./') ? target : undefined
  if (!target) return
  if (Array.isArray(target)) return target.map(chooseExport).find(Boolean)
  for (const condition of ['import', 'module', 'default']) {
    const entry = chooseExport(target[condition])
    if (entry) return entry
  }
}

function entryTargets(pkg: PackageManifest): string[] {
  const exports = pkg.exports
  if (exports === undefined) return [pkg.module || pkg.main || 'index.js']
  const entries =
    exports &&
    typeof exports === 'object' &&
    !Array.isArray(exports) &&
    Object.keys(exports).some((key) => key.startsWith('.'))
      ? Object.entries(exports)
          .filter(([key]) => key.startsWith('.'))
          .map(([, value]) => value)
      : [exports]
  return entries.map(chooseExport).filter((entry): entry is string => entry !== undefined)
}

async function printDependencyTree(directory: string, name: string) {
  const seen = new Set<string>()
  function style(line: string, peer: boolean, dim: boolean) {
    if (!Bun.enableANSIColors) return line
    const codes = [...(peer ? [90] : []), ...(peer || dim ? [2] : [])]
    return codes.length ? `\x1b[${codes.join(';')}m${line}\x1b[0m` : line
  }

  async function print(root: string, dependency: string, indent: string, peer = false) {
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(dependency)) return
    const skipped = skippedPackages.has(dependency)
    const peerLabel = peer ? ' (peer)' : ''
    for (let parent = root; ; parent = dirname(parent)) {
      const path = join(parent, 'node_modules', dependency)
      const manifest = Bun.file(join(path, 'package.json'))
      if (await manifest.exists()) {
        const pkg: PackageManifest = await manifest.json()
        const repeated = seen.has(path)
        if (!skipped) {
          const line = `${indent}- ${dependency}@${pkg.version ?? 'unknown'}${peerLabel}`
          console.log(style(repeated ? `${line} (already shown)` : line, peer, repeated))
        }
        if (repeated) return
        seen.add(path)
        const children = {
          ...pkg.dependencies,
          ...pkg.optionalDependencies,
          ...pkg.peerDependencies,
        }
        const childIndent = skipped ? indent : indent + '  '
        for (const child of Object.keys(children).sort())
          await print(path, child, childIndent, Object.hasOwn(pkg.peerDependencies ?? {}, child))
        return
      }
      if (parent === directory) break
    }
    if (!skipped) console.log(style(`${indent}- ${dependency}${peerLabel} (not installed)`, peer, true))
  }

  console.log('Dependency tree')
  await print(directory, name, '')
}

function findingColor(code: string, message: string, hasFix: boolean) {
  if (hasFix) return 32
  if (code === 'react-dom-client' || code === 'web-import' || code === 'canvas-context') return 31
  if (code !== 'browser-global') return
  const api = /^"([^"]+)"/.exec(message)?.[1]?.replace(/^(?:window|globalThis|self)\./, '')
  switch (api) {
    case 'document.defaultView':
      return 32
    case 'requestIdleCallback':
    case 'cancelIdleCallback':
      return 33
    case 'customElements':
      return 31
  }
}

async function main(args: string[]) {
  if (args.length === 1 && ['-h', '--help'].includes(args[0]!)) {
    console.log(usage)
    return 0
  }
  const debug = args.includes('--debug')
  const positional = args.filter((arg) => arg !== '--debug')
  const [name, version = 'latest'] = positional
  if (
    !name ||
    positional.length > 2 ||
    !/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(name) ||
    !/^[a-z0-9][a-z0-9.+-]*$/i.test(version)
  ) {
    console.error(usage)
    return 2
  }

  let cssScannerAvailable = true
  try {
    checkStylesheet('a { color: red }', 0, () => {}, true)
  } catch {
    cssScannerAvailable = false
  }
  if (!cssScannerAvailable && process.env.ONE_NPM_CHECK_RELAUNCHED !== '1') {
    const cli = join(process.env.ONE_CLI_PREFIX || join(homedir(), '.local'), 'bin', 'one')
    const executable = await access(cli, constants.X_OK).then(() => true, () => false)
    if (executable) {
      const child = Bun.spawn([cli, import.meta.path, ...args], {
        env: { ...process.env, BUN_BE_BUN: '1', ONE_NPM_CHECK_RELAUNCHED: '1' },
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
      })
      return await child.exited
    }
  }

  const directory = await mkdtemp(join(tmpdir(), 'one-npm-check-'))
  try {
    await Bun.write(
      join(directory, 'package.json'),
      JSON.stringify({ private: true, dependencies: { [name]: version } }),
    )
    const install = Bun.spawn(
      [process.execPath, 'install', '--production', '--ignore-scripts', '--linker=hoisted'],
      { cwd: directory, stdout: 'inherit', stderr: 'inherit' },
    )
    if ((await install.exited) !== 0) return 2
    if (debug) await printDependencyTree(directory, name)

    let scanned = 0
    let findings = 0
    let incomplete = 0
    async function scanFile(file: string) {
      if (/\.d\.[cm]?ts$/.test(file)) return
      const css = file.endsWith('.css')
      if (!css && !sourceFile.test(file)) return
      const platform = platformOf(css ? basename(file, '.css') : file)
      if (!includesTarget('native', platform)) return

      const label = relative(directory, file)
      const source = await Bun.file(file).text()
      scanned++
      const reportFinding = (
        code: string,
        offset: number | undefined,
        message: string,
        fix?: Parameters<Report>[4],
      ) => {
        if (code.startsWith('perf-')) return
        console.log()
        if (code === 'parse' || code === 'css-syntax' || code === 'css-scan') incomplete++
        else findings++
        let location = file
        if (offset !== undefined) {
          const before = source.slice(0, offset)
          const lines = before.split(/\r\n|[\r\n\f]/)
          location += `:${lines.length}:${lines.at(-1)!.length + 1}`
        }
        const color = Bun.enableANSIColors ? findingColor(code, message, Boolean(fix)) : undefined
        const description = color ? `\x1b[${color}m${message}\x1b[39m` : message
        console.log(`[${code}] ${description}\n${location}`)
      }
      const reportedOffsets = new Set<number>()
      const report: Report = (code, offset, message, _hint, fix) => {
        if (code === 'browser-global') reportedOffsets.add(offset)
        reportFinding(code, offset, message, fix)
      }
      if (css) {
        if (!cssScannerAvailable) {
          reportFinding(
            'css-scan',
            undefined,
            'CSS scanning requires One’s Bun runtime. Install the One CLI or set ONE_CLI_PREFIX to its installation prefix.',
          )
          return
        }
        try {
          checkStylesheet(source, 0, report, true)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          reportFinding('css-scan', undefined, `CSS scanner failed without a source location: ${message}`)
        }
        return
      }
      const info = checkJavaScript(label, source, 'native', report, platform)
      if (!info || info.browser || info.boundary === 'server') return
      checkElementApis(label, source, (code, offset, message) => {
        if (!reportedOffsets.has(offset)) report(code, offset, message)
      })
      for (const edge of info.imports) {
        if (edge.scope !== 'server' && /^react-dom\/client(?:\.js)?$/.test(edge.name)) {
          report('react-dom-client', edge.start, 'React DOM client roots require a browser DOM.')
        }
      }
    }

    async function scanPackages(path: string) {
      const entries = await readdir(path, { withFileTypes: true }).catch((error) => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (
          !entry.isDirectory() ||
          entry.name.startsWith('.') ||
          skippedPackages.has(entry.name)
        )
          continue
        const root = join(path, entry.name)
        if (entry.name.startsWith('@')) {
          await scanPackages(root)
          continue
        }
        const manifest = Bun.file(join(root, 'package.json'))
        if (!(await manifest.exists())) continue
        const pkg: PackageManifest = await manifest.json()
        const files = new Set<string>()
        for (const target of entryTargets(pkg)) {
          const file = resolve(root, target)
          const subpath = relative(root, file)
          if (
            !subpath || subpath === '..' || subpath.startsWith('..' + sep) || isAbsolute(subpath)
          )
            continue
          if (subpath.includes('*')) {
            const pattern = subpath.split('*').map((part) => part.replace(/([?{}\[\]\\])/g, '\\$1')).join('**')
            const matcher = new RegExp('^' + subpath.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.*)') + '$')
            for await (const match of new Bun.Glob(pattern).scan({ cwd: root })) {
              if (matcher.test(match) && !match.split(sep).includes('node_modules'))
                files.add(join(root, match))
            }
            continue
          }
          const candidates = [
            file,
            ...extensions.map((ext) => file + ext),
            ...extensions.map((ext) => join(file, 'index' + ext)),
          ]
          for (const candidate of candidates) {
            if ((await Bun.file(candidate).stat().catch(() => null))?.isFile()) {
              files.add(candidate)
              break
            }
          }
        }
        for (const file of [...files].sort()) await scanFile(file)
        await scanPackages(join(root, 'node_modules'))
      }
    }

    await scanPackages(join(directory, 'node_modules'))
    console.log()
    console.log(`Scanned ${scanned} files. ${findings} findings, ${incomplete} parse diagnostics.`)
    return incomplete ? 2 : findings ? 1 : 0
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

try {
  process.exitCode = await main(Bun.argv.slice(2))
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 2
}
