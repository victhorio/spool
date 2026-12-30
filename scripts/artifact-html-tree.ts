import { html, parse, type Token, type TreeAdapter, type TreeAdapterTypeMap } from "parse5"

type NodeId = number
type Tree = TreeAdapterTypeMap<NodeId, NodeId, NodeId, NodeId, NodeId, NodeId, NodeId, NodeId, NodeId, NodeId>
type Attributes = Token.Attribute | Token.Attribute[]

const noChildren: NodeId[] = []
const noAttributes: Token.Attribute[] = []
const firstElement = 3
const documentTag = 0
const fragmentTag = 1
const doctypeTag = 2
const nodeWidth = 3
const tagColumn = 0
const parentColumn = 1
const locationColumn = 2

function integerTable() {
  const buffer = new ArrayBuffer(4096, { maxByteLength: 2 ** 31 })
  return {
    entries: new Uint32Array(buffer),
    reserve(length: number) {
      const bytes = length * Uint32Array.BYTES_PER_ELEMENT
      if (bytes > buffer.byteLength) buffer.resize(Math.max(bytes, buffer.byteLength * 2))
    },
  }
}

// parse5 still owns the tree-construction rules, including moving existing
// children. Keep its element topology but omit text, comments and end locations.
export function parseArtifactTree(source: string, locations: boolean, attributeNames: ReadonlyMap<string, readonly string[]>) {
  const nodes = integerTable()
  const offsets = integerTable()
  const tags: { name: string; namespace: html.NS }[] = []
  const tagIds = new Map<html.NS, Map<string, number>>()
  const children: (NodeId | NodeId[] | undefined)[] = []
  const attributes: (Attributes | undefined)[] = []
  const adoptedNames = new Map<NodeId, Set<string>>()
  const templates = new Map<NodeId, NodeId>()
  let mode = html.DOCUMENT_MODE.NO_QUIRKS
  let nodeCount = 1
  let offsetCount = 1
  let doctypeEnd = 0

  function create(tag: number) {
    const node = nodeCount++
    const row = node * nodeWidth
    nodes.reserve(row + nodeWidth)
    nodes.entries[row + tagColumn] = tag
    return node
  }

  function internTag(name: string, namespace: html.NS) {
    let names = tagIds.get(namespace)
    if (!names) tagIds.set(namespace, names = new Map())
    let tag = names.get(name)
    if (tag === undefined) {
      tag = firstElement + tags.length
      names.set(name, tag)
      tags.push({ name, namespace })
    }
    return tag
  }

  const tagId = (node: NodeId) => nodes.entries[node * nodeWidth + tagColumn]!
  const tag = (node: NodeId) => tags[tagId(node) - firstElement]
  const htmlTag = (node: NodeId) => {
    const element = tag(node)
    return element?.namespace === html.NS.HTML ? element.name : undefined
  }
  const parentOf = (node: NodeId) => nodes.entries[node * nodeWidth + parentColumn] || null
  const setParent = (node: NodeId, parent: NodeId) => { nodes.entries[node * nodeWidth + parentColumn] = parent }

  function childList(node: NodeId): NodeId[] {
    const entries = children[node]
    return Array.isArray(entries) ? entries : entries === undefined ? noChildren : [entries]
  }

  function attrList(node: NodeId): Token.Attribute[] {
    const entries = attributes[node]
    return Array.isArray(entries) ? entries : entries === undefined ? noAttributes : [entries]
  }

  function appendChild(parent: NodeId, child: NodeId) {
    if (!child) return
    const prior = children[parent]
    if (Array.isArray(prior)) prior.push(child)
    else children[parent] = prior === undefined ? child : [prior, child]
    setParent(child, parent)
  }

  function childIndex(entries: NodeId[], child: NodeId) {
    // Fostered children usually precede the last sibling. Adoption moves
    // children from the end.
    return entries[entries.length - 1] === child ? entries.length - 1 : entries.indexOf(child)
  }

  const adapter: TreeAdapter<Tree> = {
    createDocument: () => create(documentTag),
    createDocumentFragment: () => create(fragmentTag),
    createCommentNode: () => 0,
    createTextNode: () => 0,
    createElement(name, namespace, attrs) {
      const node = create(internTag(name, namespace))
      if (attrs.length) attributes[node] = attrs.length === 1 ? attrs[0]! : attrs
      return node
    },
    appendChild,
    insertBefore(parent, child, reference) {
      const siblings = children[parent]
      if (Array.isArray(siblings)) siblings.splice(childIndex(siblings, reference), 0, child)
      else children[parent] = [child, reference]
      setParent(child, parent)
    },
    detachNode(child) {
      const parent = parentOf(child)
      if (parent === null) return
      const siblings = children[parent]
      if (Array.isArray(siblings)) siblings.splice(childIndex(siblings, child), 1)
      else delete children[parent]
      setParent(child, 0)
    },
    insertText() {},
    insertTextBefore() {},
    getChildNodes: childList,
    getFirstChild: node => childList(node)[0] ?? null,
    getParentNode: parentOf,
    getTagName: node => tag(node)!.name,
    getNamespaceURI: node => tag(node)!.namespace,
    getAttrList: attrList,
    adoptAttributes(node, attrs) {
      if (!attrs.length) return
      let names = adoptedNames.get(node)
      let merged = attrList(node)
      if (!names) {
        merged = merged.slice()
        names = new Set(merged.map(({ name }) => name))
        adoptedNames.set(node, names)
        attributes[node] = merged
      }
      for (const attr of attrs) {
        if (names.has(attr.name)) continue
        names.add(attr.name)
        merged.push(attr)
      }
    },
    getTemplateContent: node => templates.get(node)!,
    setTemplateContent(node, content) { templates.set(node, content) },
    setDocumentType(document) { appendChild(document, create(doctypeTag)) },
    getDocumentMode: () => mode,
    setDocumentMode(_document, next) { mode = next },
    isElementNode: (node): node is NodeId => node > 0 && tagId(node) >= firstElement,
    isDocumentTypeNode: (node): node is NodeId => node > 0 && tagId(node) === doctypeTag,
    isCommentNode: (node): node is NodeId => node === 0,
    isTextNode: (_node): _node is NodeId => false,
    getCommentNodeContent: () => "",
    getTextNodeContent: () => "",
    getDocumentTypeNodeName: () => "",
    getDocumentTypeNodePublicId: () => "",
    getDocumentTypeNodeSystemId: () => "",
    getNodeSourceCodeLocation() { return undefined },
    updateNodeSourceCodeLocation() {},
    setNodeSourceCodeLocation(node, location) {
      if (!node || !location) return
      if (tagId(node) === doctypeTag) {
        doctypeEnd = location.endOffset
        return
      }
      // With no text nodes, parse5 may report a text location on the preceding
      // child. Only an opening tag location carries attributes.
      const ranges = location.attrs
      if (!ranges) return
      const name = htmlTag(node)
      const names = name === undefined ? undefined : attributeNames.get(name)
      if (!names?.some(name => ranges[name])) return
      nodes.entries[node * nodeWidth + locationColumn] = offsetCount
      offsets.reserve(offsetCount + 2 * names.length)
      for (const name of names) {
        const range = ranges[name]
        offsets.entries[offsetCount++] = range?.startOffset ?? 0
        offsets.entries[offsetCount++] = range?.endOffset ?? 0
      }
    },
  }

  const document = parse(source, { treeAdapter: adapter, sourceCodeLocationInfo: locations })
  function* elements() {
    // Walk the existing sibling lists without copying wide levels.
    const siblings = [childList(document)]
    const next = [0]
    while (siblings.length) {
      const level = siblings.length - 1
      const node = siblings[level]![next[level]!]
      if (node === undefined) {
        siblings.pop()
        next.pop()
        continue
      }
      next[level] = next[level]! + 1
      if (!adapter.isElementNode(node)) continue
      yield node
      // Template contents belong to a separate document fragment.
      const entries = childList(node)
      if (entries.length) {
        siblings.push(entries)
        next.push(0)
      }
    }
  }

  return {
    elements,
    htmlTag,
    parentOf,
    attrList,
    doctypeEnd,
    attributeRange(node: NodeId, name: string) {
      const row = nodes.entries[node * nodeWidth + locationColumn]!
      if (!row) return
      const attributeIndex = attributeNames.get(htmlTag(node)!)!.indexOf(name)
      if (attributeIndex === -1) return
      const startOffset = offsets.entries[row + attributeIndex * 2]!
      const endOffset = offsets.entries[row + attributeIndex * 2 + 1]!
      if (endOffset) return { startOffset, endOffset }
    },
  }
}
