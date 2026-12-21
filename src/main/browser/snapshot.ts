/** The page as text for the agent: the accessibility tree, one line per node, each with a ref the tools take. */

interface AXValue { value?: unknown }
export interface AXNode {
  nodeId: string
  ignored?: boolean
  role?: AXValue
  name?: AXValue
  value?: AXValue
  description?: AXValue
  properties?: { name: string; value?: AXValue }[]
  childIds?: string[]
  parentId?: string
  backendDOMNodeId?: number
}

export interface Snapshot { text: string; refs: Map<string, number>; truncated: boolean }

export const SNAPSHOT_MAX_CHARS = 50_000
const NAME_MAX = 200

/** Nodes that say nothing themselves: their children are shown in their place. */
const TRANSPARENT = new Set(['none', 'generic', 'presentation', 'GenericContainer', 'Section', 'LayoutTable', 'LayoutTableRow', 'LayoutTableCell', 'Ignored', 'RootWebArea', 'paragraph_group'])
const HIDDEN = new Set(['InlineTextBox', 'LineBreak', 'ListMarker'])
const TEXT = new Set(['StaticText'])
/** Properties worth a word, in this order. Booleans show when true; the others show their value. */
const FLAGS = ['disabled', 'required', 'readonly', 'focused', 'selected', 'invalid', 'modal', 'multiselectable'] as const
const VALUED = ['level', 'checked', 'pressed', 'expanded', 'haspopup', 'autocomplete', 'valuemin', 'valuemax'] as const

const str = (v: AXValue | undefined): string => (v?.value === undefined || v.value === null ? '' : String(v.value))
const clip = (s: string): string => {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > NAME_MAX ? one.slice(0, NAME_MAX) + '…' : one
}
const quote = (s: string): string => JSON.stringify(s)

/**
 * `trees`: the main frame's nodes first, then each child frame's with its address. Refs (e1, e2, …) are given to
 * every node that has a DOM node, text included, so anything on the page can be pointed at.
 */
export function renderSnapshot(trees: { nodes: AXNode[]; frameUrl?: string }[], maxChars = SNAPSHOT_MAX_CHARS, firstRef = 1): Snapshot {
  const refs = new Map<string, number>()
  const lines: string[] = []
  let n = firstRef
  let size = 0
  let truncated = false
  const push = (line: string): boolean => {
    if (truncated) return false
    if (size + line.length + 1 > maxChars) {
      truncated = true
      return false
    }
    lines.push(line)
    size += line.length + 1
    return true
  }
  for (const [i, tree] of trees.entries()) {
    const byId = new Map(tree.nodes.map((x) => [x.nodeId, x]))
    const root = tree.nodes.find((x) => !x.parentId || !byId.has(x.parentId)) ?? tree.nodes[0]
    if (!root) continue
    let depth0 = 0
    if (i > 0) {
      if (!push(`- iframe ${tree.frameUrl ?? ''}:`)) break
      depth0 = 1
    }
    const kids = (node: AXNode): AXNode[] => (node.childIds ?? []).flatMap((id) => byId.get(id) ?? [])
    const role = (node: AXNode): string => str(node.role)
    /** Only text below (so a named node already says it all). */
    const onlyText = (node: AXNode): boolean => kids(node).every((k) => HIDDEN.has(role(k)) || TEXT.has(role(k)) || ((k.ignored || TRANSPARENT.has(role(k))) && onlyText(k)))
    const visit = (node: AXNode, depth: number): void => {
      if (truncated) return
      const r = role(node)
      if (HIDDEN.has(r)) return
      const name = clip(str(node.name))
      if (node.ignored || (TRANSPARENT.has(r) && !(r === 'RootWebArea' && depth === depth0 && i === 0))) {
        for (const k of kids(node)) visit(k, depth)
        return
      }
      const indent = '  '.repeat(depth)
      let ref = ''
      if (node.backendDOMNodeId !== undefined && r !== 'RootWebArea') {
        const id = `e${n++}`
        refs.set(id, node.backendDOMNodeId)
        ref = ` [ref=${id}]`
      }
      if (TEXT.has(r)) {
        if (name) push(`${indent}- text: ${quote(name)}${ref}`)
        else if (ref) { refs.delete(`e${--n}`) }
        return
      }
      const props: string[] = []
      const map = new Map((node.properties ?? []).map((p) => [p.name, p.value?.value]))
      for (const f of FLAGS) if (map.get(f) === true || map.get(f) === 'true') props.push(` [${f}]`)
      for (const f of VALUED) {
        const v = map.get(f)
        if (v !== undefined && v !== null && v !== false && v !== 'false' && v !== '') props.push(v === true || v === 'true' ? ` [${f}]` : ` [${f}=${String(v)}]`)
      }
      const url = map.get('url')
      if (typeof url === 'string' && url && r === 'link') props.push(` [url=${url.length > 300 ? url.slice(0, 300) + '…' : url}]`)
      const value = clip(str(node.value))
      if (value && value !== name) props.push(` [value=${quote(value)}]`)
      const label = r === 'RootWebArea' ? 'document' : r || 'node'
      const children = name && onlyText(node) ? [] : kids(node)
      const at = lines.length
      if (!push(`${indent}- ${label}${name ? ' ' + quote(name) : ''}${props.join('')}${ref}`)) return
      const before = lines.length
      for (const k of children) visit(k, depth + 1)
      if (lines.length > before) lines[at] += ':'
    }
    visit(root, depth0)
  }
  if (truncated) lines.push(`… (the page is longer: cut at ${maxChars} characters. Use browser_get_text, browser_evaluate or scroll and snapshot again.)`)
  return { text: lines.join('\n'), refs, truncated }
}
