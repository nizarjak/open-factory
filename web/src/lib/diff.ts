/** Parser for unified git diffs (the text returned by /artifacts/:id/diff). */

export interface DiffLine {
  type: 'add' | 'del' | 'ctx' | 'note';
  text: string;
  oldNo?: number;
  newNo?: number;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface DiffFile {
  oldPath?: string;
  newPath?: string;
  /** Display path: the new path, or the old one for deletions. */
  path: string;
  status: 'added' | 'deleted' | 'renamed' | 'modified' | 'binary';
  /** Extended header lines (mode changes, rename info, binary notice). */
  meta: string[];
  hunks: DiffHunk[];
  added: number;
  removed: number;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function stripPrefix(p: string): string | undefined {
  const path = p.split('\t')[0]?.trim() ?? '';
  if (!path || path === '/dev/null') return undefined;
  return path.replace(/^[ab]\//, '');
}

export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let hunk: DiffHunk | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  let oldNo = 0;
  let newNo = 0;

  const newFile = (): DiffFile => {
    const f: DiffFile = { path: '', status: 'modified', meta: [], hunks: [], added: 0, removed: 0 };
    files.push(f);
    return f;
  };

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();

  for (const line of lines) {
    // Inside a hunk the header's line counts decide what is content, so a
    // removed line that happens to start with "-- " is not mistaken for a header.
    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      const sign = line[0];
      if (sign === '+') {
        hunk.lines.push({ type: 'add', text: line.slice(1), newNo: newNo++ });
        newLeft--;
        if (file) file.added++;
        continue;
      }
      if (sign === '-') {
        hunk.lines.push({ type: 'del', text: line.slice(1), oldNo: oldNo++ });
        oldLeft--;
        if (file) file.removed++;
        continue;
      }
      if (sign === ' ' || line === '') {
        hunk.lines.push({ type: 'ctx', text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
        oldLeft--;
        newLeft--;
        continue;
      }
      if (sign === '\\') {
        hunk.lines.push({ type: 'note', text: line.slice(1).trim() });
        continue;
      }
      // Malformed hunk: fall through and treat the line as a header.
      oldLeft = 0;
      newLeft = 0;
    }

    if (line.startsWith('diff --git ')) {
      const f = newFile();
      file = f;
      hunk = undefined;
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (m) {
        f.oldPath = m[1];
        f.newPath = m[2];
        f.path = m[2] ?? '';
      }
      continue;
    }
    if (line.startsWith('--- ')) {
      // A bare unified diff (no `diff --git` line) starts a file here.
      let f = file;
      if (!f || f.hunks.length > 0) {
        f = newFile();
        file = f;
        hunk = undefined;
      }
      f.oldPath = stripPrefix(line.slice(4));
      if (!f.oldPath) f.status = 'added';
      continue;
    }
    if (line.startsWith('+++ ')) {
      const f = file ?? newFile();
      file = f;
      f.newPath = stripPrefix(line.slice(4));
      if (!f.newPath) f.status = 'deleted';
      f.path = f.newPath ?? f.oldPath ?? f.path;
      continue;
    }
    const m = HUNK_RE.exec(line);
    if (m) {
      const f = file ?? newFile();
      file = f;
      oldNo = Number(m[1]);
      oldLeft = m[2] === undefined ? 1 : Number(m[2]);
      newNo = Number(m[3]);
      newLeft = m[4] === undefined ? 1 : Number(m[4]);
      hunk = { header: line, lines: [] };
      f.hunks.push(hunk);
      continue;
    }
    if (line.startsWith('\\') && hunk) {
      hunk.lines.push({ type: 'note', text: line.slice(1).trim() });
      continue;
    }
    if (!file) {
      // Preamble before the first file (e.g. a commit message): ignore.
      continue;
    }
    if (line.startsWith('new file mode')) file.status = 'added';
    else if (line.startsWith('deleted file mode')) file.status = 'deleted';
    else if (line.startsWith('rename from ')) {
      file.status = 'renamed';
      file.oldPath = line.slice('rename from '.length);
    } else if (line.startsWith('rename to ')) {
      file.status = 'renamed';
      file.newPath = line.slice('rename to '.length);
      file.path = file.newPath;
    } else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      file.status = 'binary';
    }
    if (line.trim() && !line.startsWith('index ')) file.meta.push(line);
  }

  for (const f of files) {
    if (!f.path) f.path = f.newPath ?? f.oldPath ?? '(unknown file)';
  }
  return files;
}
