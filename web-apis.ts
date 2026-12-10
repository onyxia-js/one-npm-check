const unsupportedElementMembers = new Set([
  'adoptedStyleSheets', 'appendChild', 'attachShadow', 'cloneNode', 'innerHTML',
  'insertAdjacentHTML', 'insertBefore', 'insertRule', 'outerHTML', 'removeChild',
  'replaceChild', 'replaceChildren', 'shadowRoot',
])

const unsupportedRangeMembers = new Set([
  'cloneContents', 'compareBoundaryPoints', 'comparePoint', 'createContextualFragment',
  'deleteContents', 'detach', 'extractContents', 'getBoundingClientRect', 'getClientRects',
  'insertNode', 'intersectsNode', 'isPointInRange', 'selectNode', 'setEndAfter',
  'setEndBefore', 'setStartAfter', 'setStartBefore', 'surroundContents',
])

const unsupportedSelectionMembers = new Set([
  'collapseToEnd', 'collapseToStart', 'containsNode', 'deleteFromDocument', 'empty',
  'modify', 'setPosition',
])

const elementQueries = new Set([
  'closest', 'elementFromPoint', 'getElementById', 'querySelector',
])
const canvasContexts = new Set(['2d', 'webgl', 'webgl2', 'experimental-webgl', 'bitmaprenderer'])

type Kind = 'document' | 'window' | 'element' | 'ref' | 'react' | 'useRef' |
  'react-dom' | 'range' | 'selection' | 'getSelection'

export type AstNode = {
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
  expression?: AstNode
  source?: AstNode
  specifiers?: AstNode[]
  imported?: AstNode
  importKind?: string
  local?: AstNode
  params?: AstNode[]
  id?: AstNode
  init?: AstNode
  properties?: AstNode[]
}

type Binding = Kind | 'portal' | undefined
type ReportApi = (code: string, offset: number, message: string) => void

function staticName(node: AstNode | undefined, computed = false) {
  if (!computed && (node?.type === 'Identifier' || node?.type === 'JSXIdentifier'))
    return node.name
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value
}

function member(node: AstNode) {
  return staticName(node.property, node.computed)
}

export function checkWebApis(
  program: AstNode,
  visitorKeys: Record<string, readonly string[]>,
  report: ReportApi,
) {
  const scopes: Map<string, Binding>[] = [new Map([
    ['document', 'document'], ['window', 'window'], ['self', 'window'], ['globalThis', 'window'],
    ['getSelection', 'getSelection'],
  ])]

  function lookup(name: string | undefined): Binding {
    if (!name) return
    for (let i = scopes.length - 1; i >= 0; i--) {
      const scope = scopes[i]!
      if (scope.has(name)) return scope.get(name)
    }
  }

  function infer(node: AstNode | undefined): Binding {
    if (!node) return
    switch (node.type) {
      case 'Identifier':
        return lookup(node.name)
      case 'ChainExpression':
      case 'ParenthesizedExpression':
      case 'TSAsExpression':
      case 'TSNonNullExpression':
        return infer(node.expression)
      case 'MemberExpression': {
        const receiver = infer(node.object)
        const name = member(node)
        if (receiver === 'ref' && name === 'current') return 'element'
        if (receiver === 'window' && name === 'document') return 'document'
        if (receiver === 'element' && name === 'ownerDocument') return 'document'
        if (receiver === 'document' && ['body', 'documentElement', 'activeElement'].includes(name ?? ''))
          return 'element'
        if (receiver === 'react' && ['useRef', 'createRef'].includes(name ?? '')) return 'useRef'
        if (receiver === 'react-dom' && name === 'createPortal') return 'portal'
        break
      }
      case 'CallExpression': {
        const callee = node.callee
        if (!callee) return
        const kind = infer(callee)
        if (kind === 'useRef') return 'ref'
        if (kind === 'getSelection') return 'selection'
        if (callee.type === 'Identifier' && callee.name === 'require') {
          const name = staticName(node.arguments?.[0], true)
          if (name === 'react') return 'react'
          if (name === 'react-dom') return 'react-dom'
        }
        if (callee.type !== 'MemberExpression') return
        const receiver = infer(callee.object)
        const name = member(callee)
        if (receiver === 'document' && (name === 'createElement' || name === 'createElementNS'))
          return 'element'
        if (name === 'createRange' && receiver === 'document') return 'range'
        if (name === 'getSelection' && (receiver === 'document' || receiver === 'window'))
          return 'selection'
        if (name === 'getRangeAt' && receiver === 'selection') return 'range'
        if (name && elementQueries.has(name) && (receiver === 'document' || receiver === 'element'))
          return 'element'
      }
    }
  }

  function bind(node: AstNode | undefined, kind?: Binding) {
    if (node?.type === 'Identifier' && node.name) scopes.at(-1)!.set(node.name, kind)
    if (node?.type === 'ObjectPattern') {
      for (const property of node.properties ?? []) {
        const name = staticName(property.key, property.computed)
        const value = Reflect.get(property, 'value') as AstNode | undefined
        const memberKind = kind === 'react-dom' && name === 'createPortal' ? 'portal' :
          kind === 'react' && (name === 'useRef' || name === 'createRef') ? 'useRef' :
          kind === 'ref' && name === 'current' ? 'element' : undefined
        bind(value, memberKind)
      }
    }
  }

  function checkMember(name: string, receiver: Binding, offset: number) {
    if (receiver === 'range' && unsupportedRangeMembers.has(name)) {
      report('range-api', offset, `"${name}" is unavailable on One native Range objects.`)
    } else if (receiver === 'selection' && unsupportedSelectionMembers.has(name)) {
      report('selection-api', offset, `"${name}" is unavailable on One native Selection objects.`)
    } else if (unsupportedElementMembers.has(name)) {
      if (receiver === 'element' || receiver === 'document') {
        report('element-api', offset, `"${name}" is unavailable on One native DOM objects.`)
      } else {
        report('possible-element-api', offset, `"${name}" is unavailable on One native DOM objects. Check the receiver type.`)
      }
    }
  }

  function portal(offset: number) {
    report('react-dom-portal', offset, 'React DOM createPortal requires a browser DOM.')
  }

  function visit(node: AstNode, parent?: AstNode, inRef = false, destructured?: Binding) {
    const isFunction = node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression' ||
      node.type === 'FunctionDeclaration'
    const isScope = isFunction || node.type === 'BlockStatement' || node.type === 'CatchClause'
    if (isScope) scopes.push(new Map())
    if (isFunction) {
      node.params?.forEach((param, index) => bind(param, inRef && index === 0 ? 'element' : undefined))
      inRef = false
    }
    if (node.type === 'ImportDeclaration') {
      if (node.importKind === 'type') return
      const source = staticName(node.source, true)
      for (const specifier of node.specifiers ?? []) {
        if (specifier.importKind === 'type') continue
        const imported = staticName(specifier.imported)
        let kind: Binding
        if (specifier.type !== 'ImportSpecifier') {
          if (source === 'react') kind = 'react'
          if (source === 'react-dom') kind = 'react-dom'
        } else if (source === 'react-dom' && imported === 'createPortal') {
          portal(specifier.start)
        } else if (source === 'react' && (imported === 'useRef' || imported === 'createRef')) {
          kind = 'useRef'
        }
        bind(specifier.local, kind)
      }
      return
    }
    if (node.type === 'VariableDeclarator') {
      destructured = infer(node.init)
      bind(node.id, destructured)
    }
    if (node.type === 'MemberExpression') {
      const name = member(node)
      if (name) checkMember(name, infer(node.object), node.start)
      if (infer(node) === 'portal') portal(node.start)
    }
    if (node.type === 'Property' && parent?.type === 'ObjectPattern') {
      const name = staticName(node.key, node.computed)
      if (name) checkMember(name, destructured, node.start)
      if (name === 'createPortal' && destructured === 'react-dom') portal(node.start)
    }
    if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
      const context = staticName(node.arguments?.[0], true)
      if (member(node.callee) === 'getContext' && context && canvasContexts.has(context)) {
        const known = infer(node.callee.object) === 'element'
        const message = `Canvas context "${context}" is unavailable on One native canvas elements.`
        report(
          known ? 'canvas-context' : 'possible-canvas-context',
          node.callee.start,
          known ? message : message + ' Check the receiver type.',
        )
      }
    }
    for (const key of visitorKeys[node.type] ?? []) {
      const children = Reflect.get(node, key)
      const refChild = inRef || (
        key === 'value' && (
          node.type === 'JSXAttribute' && staticName(Reflect.get(node, 'name')) === 'ref' ||
          node.type === 'Property' && staticName(node.key, node.computed) === 'ref'
        )
      )
      const patternKind =
        node.type === 'VariableDeclarator' && key === 'id' ||
        node.type === 'ObjectPattern' && key === 'properties'
          ? destructured
          : undefined
      if (Array.isArray(children)) {
        for (const child of children) {
          if (child?.type) visit(child, node, refChild, patternKind)
        }
      } else if (children?.type) {
        visit(children, node, refChild, patternKind)
      }
    }
    if (isScope) scopes.pop()
  }

  visit(program)
}
