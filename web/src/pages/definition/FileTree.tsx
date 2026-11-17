/** The definition's files as a tree with collapsible folders, and search over paths and contents. */
import { Icon } from '../../components/Icon';

export interface TreeNode {
  name: string;
  path: string;
  children: TreeNode[];
  isFile: boolean;
}

export function buildTree(paths: readonly string[]): TreeNode[] {
  const root: TreeNode = { name: '', path: '', children: [], isFile: false };
  for (const path of paths) {
    const parts = path.split('/').filter(Boolean);
    let node = root;
    parts.forEach((part, i) => {
      const isFile = i === parts.length - 1;
      const childPath = parts.slice(0, i + 1).join('/');
      let child = node.children.find((c) => c.name === part && c.isFile === isFile);
      if (!child) {
        child = { name: part, path: childPath, children: [], isFile };
        node.children.push(child);
      }
      node = child;
    });
  }
  const sort = (nodes: TreeNode[]) => {
    // Folders first, then files; factory.yaml leads because everything hangs off it.
    nodes.sort((a, b) => {
      if (a.isFile !== b.isFile) return a.isFile ? 1 : -1;
      if (a.name === 'factory.yaml') return -1;
      if (b.name === 'factory.yaml') return 1;
      return a.name.localeCompare(b.name);
    });
    for (const n of nodes) sort(n.children);
  };
  sort(root.children);
  return root.children;
}

/** Every folder path of a tree (`agents`, `agents/foreman`, …). */
export function folderPaths(nodes: readonly TreeNode[]): string[] {
  return nodes.flatMap((n) => (n.isFile ? [] : [n.path, ...folderPaths(n.children)]));
}

/** The folders a file sits in, outermost first. */
export function ancestorsOf(path: string): string[] {
  const parts = path.split('/').filter(Boolean);
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
}

// ---------------------------------------------------------------- search

export interface SearchHit {
  /** The query occurs in the file's path. */
  pathMatch: boolean;
  /** Occurrences in the file's content. */
  count: number;
  /** First occurrence in the content: its 1-based line, the line's text around it, and where the match sits in that text. */
  line?: number;
  text?: string;
  textStart?: number;
  /** Character offset of the first occurrence in the content. */
  index?: number;
}

const SNIPPET_BEFORE = 24;
const SNIPPET_LEN = 90;

/**
 * Files whose path or content contains `query` (case-insensitive). Null when the query is
 * empty, so "not searching" and "nothing found" stay distinguishable.
 */
export function searchFiles(paths: readonly string[], contentOf: (path: string) => string, query: string): Map<string, SearchHit> | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const hits = new Map<string, SearchHit>();
  for (const path of paths) {
    const content = contentOf(path);
    const lower = content.toLowerCase();
    // Lower-casing can change a string's length for a few characters; offsets are only trusted when it did not.
    const aligned = lower.length === content.length;
    let count = 0;
    let first = -1;
    for (let i = lower.indexOf(q); i !== -1 && count < 999; i = lower.indexOf(q, i + q.length)) {
      if (first === -1) first = i;
      count += 1;
    }
    const pathMatch = path.toLowerCase().includes(q);
    if (!pathMatch && count === 0) continue;
    const hit: SearchHit = { pathMatch, count };
    if (first !== -1 && aligned) {
      const lineStart = content.lastIndexOf('\n', first - 1) + 1;
      const nextBreak = content.indexOf('\n', first);
      const lineEnd = nextBreak === -1 ? content.length : nextBreak;
      const from = Math.max(lineStart, first - SNIPPET_BEFORE);
      const lead = content.slice(from, first).replace(/^\s+/, '');
      hit.index = first;
      hit.line = content.slice(0, first).split('\n').length;
      hit.text = (from > lineStart && lead ? '…' : '') + lead + content.slice(first, Math.min(lineEnd, first + SNIPPET_LEN));
      hit.textStart = hit.text.length - (Math.min(lineEnd, first + SNIPPET_LEN) - first);
    }
    hits.set(path, hit);
  }
  return hits;
}

/** Keeps the files that matched, and the folders that still hold one. */
function prune(nodes: readonly TreeNode[], hits: Map<string, SearchHit>): TreeNode[] {
  const out: TreeNode[] = [];
  for (const n of nodes) {
    if (n.isFile) {
      if (hits.has(n.path)) out.push(n);
    } else {
      const children = prune(n.children, hits);
      if (children.length > 0) out.push({ ...n, children });
    }
  }
  return out;
}

function filesUnder(node: TreeNode): string[] {
  return node.isFile ? [node.path] : node.children.flatMap(filesUnder);
}

// ---------------------------------------------------------------- tree

type Severity = 'error' | 'warning' | undefined;

export interface FileTreeProps {
  nodes: TreeNode[];
  selected: string;
  dirty: Set<string>;
  added: Set<string>;
  deleted: Set<string>;
  problems: (path: string) => Severity;
  /** Folders the user closed. Ignored while searching: every folder with a match is open. */
  collapsed: Set<string>;
  onToggle: (folder: string) => void;
  /** Search results, or null when not searching. */
  hits: Map<string, SearchHit> | null;
  /** Length of the trimmed query, to mark the match inside a snippet. */
  queryLength: number;
  onSelect: (path: string) => void;
}

function ProblemDot({ severity }: { severity: Severity }) {
  if (!severity) return null;
  return (
    <span className={severity === 'error' ? 'warn-dot' : 'warn-dot warn-dot--warning'}>
      <span className="sr-only">has {severity}s</span>
    </span>
  );
}

function Level({ nodes, depth, ...rest }: FileTreeProps & { depth: number }) {
  const { selected, dirty, added, deleted, problems, collapsed, onToggle, hits, queryLength, onSelect } = rest;
  const pad = 8 + depth * 14;
  return (
    <ul className="tree" aria-label={depth === 0 ? 'Definition files' : undefined}>
      {nodes.map((node) => {
        if (!node.isFile) {
          const open = hits !== null || !collapsed.has(node.path);
          // A closed folder speaks for what is inside it.
          const inside = open ? [] : filesUnder(node);
          const severity: Severity = inside.some((p) => problems(p) === 'error') ? 'error' : inside.some((p) => problems(p) === 'warning') ? 'warning' : undefined;
          const changed = inside.filter((p) => dirty.has(p) || deleted.has(p)).length;
          return (
            <li key={`d:${node.path}`}>
              <button
                type="button"
                className="tree__dir"
                style={{ paddingLeft: pad }}
                title={node.path}
                // While searching, folders are held open so no match is hidden.
                disabled={hits !== null}
                aria-expanded={open}
                onClick={() => onToggle(node.path)}
              >
                <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
                <Icon name="folder" size={14} />
                <span className="tree__name">{node.name}</span>
                <ProblemDot severity={severity} />
                {changed > 0 && (
                  <span className="tree__status tree__status--modified" title={`${changed} unsaved change${changed === 1 ? '' : 's'} inside`}>
                    {changed}
                    <span className="sr-only"> unsaved inside</span>
                  </span>
                )}
                {!open && changed === 0 && (
                  <span className="tree__count" title={`${inside.length} file${inside.length === 1 ? '' : 's'}`}>
                    {inside.length}
                  </span>
                )}
              </button>
              {open && <Level nodes={node.children} depth={depth + 1} {...rest} />}
            </li>
          );
        }
        const isDeleted = deleted.has(node.path);
        const status = isDeleted ? 'deleted' : added.has(node.path) ? 'new' : dirty.has(node.path) ? 'modified' : '';
        const hit = hits?.get(node.path);
        const active = node.path === selected;
        const row = (
          <>
            <Icon name="file" size={14} />
            <span className="tree__name">{node.name}</span>
            <ProblemDot severity={problems(node.path)} />
            {hit && hit.count > 0 && (
              <span className="tree__matches" title={`${hit.count}${hit.count >= 999 ? '+' : ''} match${hit.count === 1 ? '' : 'es'} in the file`}>
                {hit.count >= 999 ? '999+' : hit.count}
                <span className="sr-only"> {hit.count === 1 ? 'match' : 'matches'}</span>
              </span>
            )}
            {status && (
              <span className={`tree__status tree__status--${status}`} title={status}>
                {status === 'new' ? 'N' : status === 'deleted' ? 'D' : 'M'}
                <span className="sr-only"> {status}</span>
              </span>
            )}
          </>
        );
        const snippet = hit?.text !== undefined && hit.textStart !== undefined;
        return (
          <li key={`f:${node.path}`}>
            <button
              type="button"
              aria-current={active ? 'true' : undefined}
              className={`tree__file${active ? ' tree__file--active' : ''}${isDeleted ? ' tree__file--deleted' : ''}${snippet ? ' tree__file--hit' : ''}`}
              style={{ paddingLeft: pad + 18 }}
              title={node.path}
              onClick={() => onSelect(node.path)}
            >
              {snippet ? (
                <>
                  <span className="tree__row">{row}</span>
                  <span className="tree__snippet">
                    <span className="tree__line">{hit.line}</span>
                    {hit.text!.slice(0, hit.textStart)}
                    <mark>{hit.text!.slice(hit.textStart!, hit.textStart! + queryLength)}</mark>
                    {hit.text!.slice(hit.textStart! + queryLength)}
                  </span>
                </>
              ) : (
                row
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function FileTree(props: FileTreeProps) {
  const nodes = props.hits ? prune(props.nodes, props.hits) : props.nodes;
  return <Level {...props} nodes={nodes} depth={0} />;
}
