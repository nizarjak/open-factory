/**
 * Reads and rewrites the YAML frontmatter of definition files (`agent.md`, `automation.md`)
 * so forms can edit them without a YAML dependency.
 *
 * It understands the subset these files use: block mappings and sequences, flow lists and
 * maps on one line, quoted and plain scalars, `|` and `>` block text, and comments. Anything
 * else (anchors, tags, multi-line plain text, multi-document files) makes `parseYaml` throw
 * `YamlUnsupported`, and the caller falls back to the raw file editor. The server validates
 * every save, so a mistake here is refused rather than written.
 */

export type Yaml = null | boolean | number | string | Yaml[] | { [key: string]: Yaml };
export type YamlMap = { [key: string]: Yaml };

export class YamlUnsupported extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'YamlUnsupported';
  }
}

const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n?---[ \t]*(?:\r?\n|$)/;

/** Same split the server does: the text between the first two `---` lines, and the rest. */
export function splitFrontmatter(content: string): { frontmatter: string; body: string } {
  const m = FRONTMATTER_RE.exec(content);
  if (!m) return { frontmatter: '', body: content.trim() };
  return { frontmatter: m[1] ?? '', body: content.slice(m[0].length).trim() };
}

export function joinFrontmatter(frontmatter: string, body: string): string {
  const fm = frontmatter.trim();
  const text = body.trim();
  return `${fm ? `---\n${fm}\n---\n` : ''}${text}${text ? '\n' : ''}`;
}

export function isMap(v: Yaml | undefined): v is YamlMap {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// ---------------------------------------------------------------- parsing

interface Line {
  indent: number;
  /** Content without indentation or trailing comment. */
  text: string;
  /** Index into the raw lines (block scalars read those). */
  raw: number;
}

/** Cuts a trailing ` # comment`, leaving `#` inside quotes alone. */
function stripComment(s: string): string {
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      // A quote only opens a quoted scalar at the start of a value.
      const before = s.slice(0, i).trimEnd();
      if (before === '' || /[:,[{-]$/.test(before)) quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(s[i - 1] ?? ''))) {
      return s.slice(0, i).trimEnd();
    }
  }
  return s.trimEnd();
}

function parseScalar(text: string): Yaml {
  const s = text.trim();
  if (s === '' || s === '~' || /^(null|Null|NULL)$/.test(s)) return null;
  if (/^(true|True|TRUE)$/.test(s)) return true;
  if (/^(false|False|FALSE)$/.test(s)) return false;
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) throw new YamlUnsupported(`unterminated string: ${s}`);
    try {
      return JSON.parse(s) as string;
    } catch {
      throw new YamlUnsupported(`string escape not understood: ${s}`);
    }
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) throw new YamlUnsupported(`unterminated string: ${s}`);
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (/^[&*!|>%@`]/.test(s)) throw new YamlUnsupported(`YAML feature not supported here: ${s.slice(0, 20)}`);
  if (/^[-+]?(\d+|\d*\.\d+)([eE][-+]?\d+)?$/.test(s)) return Number(s);
  // Numbers this reader would turn into text (hex, octal, infinity): leave the file to the raw editor.
  if (/^[-+]?(0[xo][0-9a-fA-F]+|\.(inf|nan))$/i.test(s) || /^[-+]?\d[\d_]*\.?[\d_]*$/.test(s)) throw new YamlUnsupported(`number format not supported: ${s}`);
  return s;
}

/** A flow value (`[a, "b", {k: v}]`) starting at `pos`; returns the value and where it ended. */
function parseFlow(s: string, pos: number): [Yaml, number] {
  const skip = (i: number) => {
    while (i < s.length && /\s/.test(s[i] ?? '')) i++;
    return i;
  };
  let i = skip(pos);
  const c = s[i];
  if (c === '[') {
    const out: Yaml[] = [];
    i = skip(i + 1);
    while (s[i] !== ']') {
      if (i >= s.length) throw new YamlUnsupported('a list is not closed on its line');
      const [v, next] = parseFlow(s, i);
      out.push(v);
      i = skip(next);
      if (s[i] === ',') i = skip(i + 1);
      else if (s[i] !== ']') throw new YamlUnsupported('expected "," or "]" in a list');
    }
    return [out, i + 1];
  }
  if (c === '{') {
    const out: YamlMap = {};
    i = skip(i + 1);
    while (s[i] !== '}') {
      if (i >= s.length) throw new YamlUnsupported('a map is not closed on its line');
      const [k, afterKey] = flowToken(s, i, true);
      i = skip(afterKey);
      if (s[i] !== ':') throw new YamlUnsupported('expected ":" in a map');
      const [v, next] = parseFlow(s, i + 1);
      out[String(parseScalar(k) ?? '')] = v;
      i = skip(next);
      if (s[i] === ',') i = skip(i + 1);
      else if (s[i] !== '}') throw new YamlUnsupported('expected "," or "}" in a map');
    }
    return [out, i + 1];
  }
  const [token, next] = flowToken(s, i, false);
  return [parseScalar(token), next];
}

/** One scalar inside a flow value, quoted or plain. */
function flowToken(s: string, pos: number, key: boolean): [string, number] {
  const c = s[pos];
  if (c === '"' || c === "'") {
    let i = pos + 1;
    for (; i < s.length; i++) {
      if (c === '"' && s[i] === '\\') i++;
      else if (s[i] === c) {
        if (c === "'" && s[i + 1] === "'") i++;
        else break;
      }
    }
    if (i >= s.length) throw new YamlUnsupported('unterminated string');
    return [s.slice(pos, i + 1), i + 1];
  }
  let i = pos;
  while (i < s.length && !/[,\]}]/.test(s[i] ?? '') && !(key && s[i] === ':')) {
    if (!key && s[i] === ':' && /\s/.test(s[i + 1] ?? '')) break;
    i++;
  }
  return [s.slice(pos, i).trim(), i];
}

const KEY_RE = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"'#:[\]{},&*!|>%@`-][^:#]*?|-[^\s:#][^:#]*?)\s*:(?:\s+(.*))?$/;

class Parser {
  private lines: Line[] = [];
  private raw: string[];
  private at = 0;

  constructor(text: string) {
    this.raw = text.split(/\r?\n/);
    this.scan(0);
  }

  /** (Re)builds the list of meaningful lines from raw line `from`. */
  private scan(from: number): void {
    for (let i = from; i < this.raw.length; i++) {
      const line = this.raw[i] ?? '';
      if (/^\s*(#.*)?$/.test(line)) continue;
      if (/^(---|\.\.\.)\s*$/.test(line)) throw new YamlUnsupported('multi-document YAML is not supported');
      if (/^\s*\t/.test(line)) throw new YamlUnsupported('tabs cannot indent YAML');
      const indent = line.length - line.trimStart().length;
      this.lines.push({ indent, text: stripComment(line.trimStart()), raw: i });
    }
  }

  parse(): Yaml {
    if (this.lines.length === 0) return null;
    const first = this.lines[0] as Line;
    const value = this.block(first.indent);
    if (this.at < this.lines.length) throw new YamlUnsupported(`unexpected line: ${(this.lines[this.at] as Line).text}`);
    return value;
  }

  private peek(): Line | undefined {
    return this.lines[this.at];
  }

  private block(indent: number): Yaml {
    const line = this.peek();
    if (!line) return null;
    if (line.indent !== indent) throw new YamlUnsupported(`unexpected indentation: ${line.text}`);
    if (line.text === '-' || line.text.startsWith('- ')) return this.sequence(indent);
    if (KEY_RE.test(line.text)) return this.mapping(indent);
    // A lone scalar or flow value as the whole document.
    this.at++;
    return this.inline(line.text, line);
  }

  private sequence(indent: number): Yaml[] {
    const out: Yaml[] = [];
    for (let line = this.peek(); line && line.indent === indent && (line.text === '-' || line.text.startsWith('- ')); line = this.peek()) {
      const rest = line.text.slice(1).trimStart();
      if (rest === '') {
        this.at++;
        const next = this.peek();
        out.push(next && next.indent > indent ? this.block(next.indent) : null);
      } else if (KEY_RE.test(rest)) {
        // `- key: value`: a mapping whose first entry sits on the dash line.
        const inner = indent + (line.text.length - rest.length);
        this.lines[this.at] = { indent: inner, text: rest, raw: line.raw };
        out.push(this.mapping(inner));
      } else {
        this.at++;
        out.push(this.inline(rest, line));
      }
    }
    const after = this.peek();
    if (after && after.indent > indent) throw new YamlUnsupported(`unexpected indentation: ${after.text}`);
    return out;
  }

  private mapping(indent: number): YamlMap {
    const out: YamlMap = {};
    for (let line = this.peek(); line && line.indent === indent; line = this.peek()) {
      const m = KEY_RE.exec(line.text);
      if (!m) throw new YamlUnsupported(`expected "key: value": ${line.text}`);
      const key = String(parseScalar(m[1] ?? '') ?? '');
      if (key === '<<' || key === '?') throw new YamlUnsupported('merge keys are not supported');
      if (key in out) throw new YamlUnsupported(`duplicate key "${key}"`);
      const rest = (m[2] ?? '').trim();
      this.at++;
      if (rest === '') {
        const next = this.peek();
        if (next && next.indent > indent) out[key] = this.block(next.indent);
        // A list may sit at the same indentation as its key.
        else if (next && next.indent === indent && (next.text === '-' || next.text.startsWith('- '))) out[key] = this.sequence(indent);
        else out[key] = null;
      } else {
        out[key] = this.inline(rest, line, indent);
      }
    }
    const after = this.peek();
    if (after && after.indent > indent) throw new YamlUnsupported(`unexpected indentation: ${after.text}`);
    return out;
  }

  /** A value written on the same line as its key or dash. */
  private inline(text: string, line: Line, parentIndent = line.indent): Yaml {
    if (/^[|>][+-]?\d?$/.test(text)) return this.blockScalar(text, line, parentIndent);
    if (text.startsWith('[') || text.startsWith('{')) {
      const [value, end] = parseFlow(text, 0);
      if (text.slice(end).trim() !== '') throw new YamlUnsupported(`unexpected text after a flow value: ${text}`);
      return value;
    }
    const next = this.peek();
    if (next && next.indent > parentIndent) throw new YamlUnsupported('text continued over several lines is not supported');
    return parseScalar(text);
  }

  private blockScalar(header: string, line: Line, parentIndent: number): string {
    const folded = header.startsWith('>');
    const chomp = header.includes('-') ? 'strip' : header.includes('+') ? 'keep' : 'clip';
    const body: string[] = [];
    let i = line.raw + 1;
    let blockIndent = -1;
    for (; i < this.raw.length; i++) {
      const raw = this.raw[i] ?? '';
      if (raw.trim() === '') {
        body.push('');
        continue;
      }
      const indent = raw.length - raw.trimStart().length;
      if (blockIndent === -1) {
        if (indent <= parentIndent) break;
        blockIndent = indent;
      }
      if (indent < blockIndent) break;
      body.push(raw.slice(blockIndent));
    }
    // Skip the meaningful lines the scalar consumed.
    while (this.at < this.lines.length && (this.lines[this.at] as Line).raw < i) this.at++;
    while (body.length && body[body.length - 1] === '') body.pop();
    let text: string;
    if (folded) {
      text = '';
      for (let j = 0; j < body.length; j++) {
        const cur = body[j] ?? '';
        if (j === 0) text = cur;
        else if (cur === '') text += '\n';
        else text += (text.endsWith('\n') || (body[j - 1] ?? '') === '' ? '' : ' ') + cur;
      }
    } else {
      text = body.join('\n');
    }
    return chomp === 'strip' ? text : `${text}\n`;
  }
}

/** Parses the supported YAML subset. Throws `YamlUnsupported` on anything else. */
export function parseYaml(text: string): Yaml {
  return new Parser(text).parse();
}

/** The frontmatter as a mapping (`{}` when empty). */
export function parseFrontmatterMap(frontmatter: string): YamlMap {
  const value = parseYaml(frontmatter);
  if (value === null) return {};
  if (!isMap(value)) throw new YamlUnsupported('the frontmatter is not a mapping');
  return value;
}

// ---------------------------------------------------------------- writing

const RESERVED = /^(true|false|null|yes|no|on|off|y|n|~)$/i;

function scalar(value: null | boolean | number | string, flow: boolean): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  const plain = flow ? /^[A-Za-z_/.][A-Za-z0-9_/.+=-]*$/ : /^[A-Za-z_/.][A-Za-z0-9_/. ,()+=-]*$/;
  if (plain.test(value) && !RESERVED.test(value) && !/\s$/.test(value)) return value;
  return JSON.stringify(value);
}

function keyText(key: string): string {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) && !RESERVED.test(key) ? key : JSON.stringify(key);
}

function isScalar(v: Yaml): v is null | boolean | number | string {
  return v === null || typeof v !== 'object';
}

function flow(v: Yaml): string {
  if (isScalar(v)) return scalar(v, true);
  if (Array.isArray(v)) return `[${v.map(flow).join(', ')}]`;
  return `{${Object.entries(v)
    .map(([k, x]) => `${keyText(k)}: ${flow(x)}`)
    .join(', ')}}`;
}

function emit(value: Yaml, indent: number, out: string[]): void {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (isMap(item) && Object.keys(item).length > 0) {
        const lines: string[] = [];
        emit(item, indent + 2, lines);
        // The first entry shares the dash's line.
        out.push(`${pad}- ${(lines[0] ?? '').trimStart()}`, ...lines.slice(1));
      } else if (Array.isArray(item) && item.some((x) => !isScalar(x))) {
        out.push(`${pad}-`);
        emit(item, indent + 2, out);
      } else {
        out.push(`${pad}- ${flow(item)}`);
      }
    }
    return;
  }
  if (isMap(value)) {
    for (const [k, v] of Object.entries(value)) {
      const key = keyText(k);
      if (isScalar(v)) out.push(`${pad}${key}: ${scalar(v, false)}`);
      else if (Array.isArray(v) ? v.length === 0 || v.every(isScalar) : Object.keys(v).length === 0) out.push(`${pad}${key}: ${flow(v)}`);
      else {
        out.push(`${pad}${key}:`);
        emit(v, indent + 2, out);
      }
    }
    return;
  }
  out.push(`${pad}${scalar(value, false)}`);
}

/** Block-style YAML: lists of plain values inline (`[a, b]`), everything else one entry per line. */
export function stringifyYaml(value: Yaml): string {
  if (isMap(value) && Object.keys(value).length === 0) return '';
  const out: string[] = [];
  emit(value, 0, out);
  return out.join('\n');
}

export function deepEqual(a: Yaml | undefined, b: Yaml | undefined): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => deepEqual(x, b[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => k in b && deepEqual(a[k], b[k]));
}

export interface FrontmatterDoc {
  /** The frontmatter as data, or undefined when it uses YAML this module does not rewrite. */
  data: YamlMap | undefined;
  /** Why `data` is undefined. */
  problem?: string;
  /** Comments are not kept when the frontmatter is rewritten. */
  hasComments: boolean;
  body: string;
  /** The frontmatter text as it is in the file. */
  raw: string;
}

/**
 * Reads a `---` file for form editing. `data` is offered only when writing it back and reading
 * it again gives the same values, so a form never silently changes what it did not touch.
 */
export function readDoc(content: string): FrontmatterDoc {
  const { frontmatter, body } = splitFrontmatter(content);
  const hasComments = frontmatter.split(/\r?\n/).some((l) => stripComment(l) !== l.trimEnd());
  try {
    const data = parseFrontmatterMap(frontmatter);
    if (!deepEqual(parseFrontmatterMap(stringifyYaml(data)), data)) return { data: undefined, problem: 'it does not survive being rewritten', hasComments, body, raw: frontmatter };
    return { data, hasComments, body, raw: frontmatter };
  } catch (e) {
    return { data: undefined, problem: e instanceof Error ? e.message : String(e), hasComments, body, raw: frontmatter };
  }
}

/** The file's new content. Keys set to `undefined` in `data` are dropped. */
export function writeDoc(data: YamlMap, body: string): string {
  return joinFrontmatter(stringifyYaml(data), body);
}
