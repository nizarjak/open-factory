/**
 * A deliberately small markdown renderer for agent-written text (specs,
 * questions, thread messages). Headings, lists, fenced code, quotes, inline
 * code, bold, italics and links. Everything is built as React nodes, so
 * agent output can never inject markup.
 */
import { Fragment, memo, type ReactNode } from 'react';

type Block =
  | { type: 'heading'; level: number; text: string }
  | { type: 'code'; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'quote'; text: string }
  | { type: 'rule' }
  | { type: 'para'; text: string };

const LIST_RE = /^\s*(?:[-*+]|(\d+)[.)])\s+(.*)$/;

function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = /^\s*(```+|~~~+)/.exec(line);
    if (fence) {
      const marker = fence[1] ?? '```';
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith(marker)) {
        body.push(lines[i] ?? '');
        i++;
      }
      i++;
      blocks.push({ type: 'code', text: body.join('\n') });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', level: (heading[1] ?? '#').length, text: (heading[2] ?? '').replace(/\s+#+\s*$/, '') });
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ type: 'rule' });
      i++;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i] ?? '')) {
        body.push((lines[i] ?? '').replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'quote', text: body.join('\n') });
      continue;
    }
    const first = LIST_RE.exec(line);
    if (first) {
      const ordered = first[1] !== undefined;
      const items: string[] = [];
      while (i < lines.length) {
        const current = lines[i] ?? '';
        const m = LIST_RE.exec(current);
        if (m) {
          items.push(m[2] ?? '');
        } else if (current.trim() && /^\s+/.test(current) && items.length > 0) {
          // Indented continuation of the previous item.
          items[items.length - 1] += ` ${current.trim()}`;
        } else {
          break;
        }
        i++;
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length) {
      const current = lines[i] ?? '';
      if (!current.trim() || /^\s*(```+|~~~+)/.test(current) || /^#{1,6}\s/.test(current) || LIST_RE.test(current) || /^\s*>/.test(current)) {
        break;
      }
      para.push(current);
      i++;
    }
    blocks.push({ type: 'para', text: para.join('\n') });
  }
  return blocks;
}

// Order matters: code first so its contents are never re-parsed.
const INLINE_RE = /(`[^`\n]+`)|(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])|(\*\*[^*\n]+\*\*)|(\*[^*\s][^*\n]*\*)/g;

function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    const index = m.index ?? 0;
    if (index > last) out.push(text.slice(last, index));
    const token = m[0];
    if (m[1]) {
      out.push(<code key={key++}>{token.slice(1, -1)}</code>);
    } else if (m[2]) {
      const parts = /^\[([^\]]+)\]\((.+)\)$/.exec(token);
      out.push(
        <a key={key++} href={parts?.[2]} target="_blank" rel="noreferrer noopener">
          {parts?.[1]}
        </a>,
      );
    } else if (m[3]) {
      out.push(
        <a key={key++} href={token} target="_blank" rel="noreferrer noopener">
          {token}
        </a>,
      );
    } else if (m[4]) {
      out.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else {
      out.push(<em key={key++}>{token.slice(1, -1)}</em>);
    }
    last = index + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function withBreaks(text: string): ReactNode {
  const lines = text.split('\n');
  return lines.map((line, i) => (
    <Fragment key={i}>
      {renderInline(line)}
      {i < lines.length - 1 && <br />}
    </Fragment>
  ));
}

export const Markdown = memo(function Markdown({ text, className }: { text: string | undefined | null; className?: string }) {
  if (!text || !text.trim()) return null;
  const blocks = parseBlocks(text);
  return (
    <div className={className ? `md ${className}` : 'md'}>
      {blocks.map((b, i) => {
        switch (b.type) {
          case 'heading': {
            // Agent text sits inside a page that already has h1/h2, so headings start at h3.
            const Tag = b.level <= 1 ? 'h3' : b.level === 2 ? 'h4' : 'h5';
            return <Tag key={i}>{renderInline(b.text)}</Tag>;
          }
          case 'code':
            return (
              <pre key={i} className="code-block" tabIndex={0}>
                {b.text}
              </pre>
            );
          case 'list': {
            const Tag = b.ordered ? 'ol' : 'ul';
            return (
              <Tag key={i}>
                {b.items.map((item, j) => (
                  <li key={j}>{renderInline(item)}</li>
                ))}
              </Tag>
            );
          }
          case 'quote':
            return <blockquote key={i}>{withBreaks(b.text)}</blockquote>;
          case 'rule':
            return <hr key={i} />;
          case 'para':
            return <p key={i}>{withBreaks(b.text)}</p>;
        }
      })}
    </div>
  );
});
