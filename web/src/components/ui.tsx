/** Shared building blocks: page chrome, async states, tabs, small controls. */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { ApiError } from '../api/client';
import type { QueryState } from '../hooks/useApi';
import { useNow } from '../hooks/misc';
import { absoluteTime, prettyJson, relativeTime } from '../lib/format';
import { Icon, type IconName } from './Icon';

// ---------------------------------------------------------------- page chrome

export function Page({ children, fill, wide }: { children: ReactNode; fill?: boolean; wide?: boolean }) {
  return <div className={`page${fill ? ' page--fill' : ''}${wide ? ' page--wide' : ''}`}>{children}</div>;
}

export function PageHeader({
  title,
  eyebrow,
  meta,
  actions,
}: {
  title: ReactNode;
  /** Small context line above the title (e.g. the factory name). */
  eyebrow?: ReactNode;
  /** Pills and facts shown under the title. */
  meta?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="page-header">
      <div className="page-header__text">
        {eyebrow && <div className="eyebrow">{eyebrow}</div>}
        <h1 className="page-header__title">{title}</h1>
        {meta && <div className="page-header__meta">{meta}</div>}
      </div>
      {actions && <div className="page-header__actions">{actions}</div>}
    </header>
  );
}

export function Section({
  title,
  count,
  actions,
  children,
  flush,
  id,
}: {
  title: ReactNode;
  count?: number;
  actions?: ReactNode;
  children: ReactNode;
  /** Content runs edge to edge (tables, lists with their own row padding). */
  flush?: boolean;
  id?: string;
}) {
  return (
    <section className="panel" id={id}>
      <div className="panel__head">
        <h2 className="panel__title">
          {title}
          {count !== undefined && <span className="panel__count">{count}</span>}
        </h2>
        {actions && <div className="panel__actions">{actions}</div>}
      </div>
      <div className={flush ? 'panel__body panel__body--flush' : 'panel__body'}>{children}</div>
    </section>
  );
}

// ---------------------------------------------------------------- async states

export function Loading({ label = 'Loading' }: { label?: string }) {
  return (
    <div className="loading" role="status" aria-live="polite">
      <span className="loading__bar" aria-hidden="true" />
      <span>{label}…</span>
    </div>
  );
}

export function ErrorState({ error, onRetry, title }: { error: ApiError; onRetry?: () => void; title?: string }) {
  return (
    <div className="state state--error" role="alert">
      <Icon name="warning" size={20} />
      <div className="state__title">{title ?? (error.status === 404 ? 'Not found' : 'Could not load this')}</div>
      <p className="state__text">{error.message}</p>
      {error.code && <code className="state__code">{error.code}</code>}
      {onRetry && (
        <button type="button" className="btn btn--sm" onClick={onRetry}>
          <Icon name="refresh" size={14} /> Try again
        </button>
      )}
    </div>
  );
}

export function EmptyState({
  title,
  children,
  action,
  icon,
  compact,
}: {
  title: string;
  /** What to do next. */
  children?: ReactNode;
  action?: ReactNode;
  icon?: IconName;
  compact?: boolean;
}) {
  return (
    <div className={compact ? 'state state--compact' : 'state'}>
      {icon && !compact && <Icon name={icon} size={20} />}
      <div className="state__title">{title}</div>
      {children && <div className="state__text">{children}</div>}
      {action}
    </div>
  );
}

/** Renders a query: loader first, error if it failed with nothing to show, else the data. */
export function Async<T>({
  query,
  children,
  label,
}: {
  query: QueryState<T>;
  children: (data: T) => ReactNode;
  label?: string;
}) {
  if (query.data !== undefined) {
    return (
      <>
        {query.error && (
          <div className="banner banner--error" role="alert">
            <Icon name="warning" size={14} />
            <span>Showing the last data we got. Refresh failed: {query.error.message}</span>
            <button type="button" className="btn btn--sm btn--ghost" onClick={query.refetch}>
              Retry
            </button>
          </div>
        )}
        {children(query.data)}
      </>
    );
  }
  if (query.error) return <ErrorState error={query.error} onRetry={query.refetch} />;
  return <Loading label={label} />;
}

export function FormError({ error }: { error: ApiError | undefined | null }) {
  if (!error) return null;
  return (
    <p className="form-error" role="alert">
      {error.message}
    </p>
  );
}

// ---------------------------------------------------------------- tabs

export interface TabDef<T extends string> {
  id: T;
  label: string;
  count?: number;
}

export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
}: {
  tabs: TabDef<T>[];
  value: T;
  onChange: (id: T) => void;
  label: string;
}) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const i = tabs.findIndex((t) => t.id === value);
    const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    if (!next) return;
    e.preventDefault();
    onChange(next.id);
    const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons[tabs.indexOf(next)]?.focus();
  };
  return (
    <div className="tabs" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          aria-selected={t.id === value}
          tabIndex={t.id === value ? 0 : -1}
          className={t.id === value ? 'tab tab--active' : 'tab'}
          onClick={() => onChange(t.id)}
        >
          {t.label}
          {t.count !== undefined && <span className="tab__count">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- small controls

export function TimeAgo({ ts, prefix }: { ts: string | null | undefined; prefix?: string }) {
  const now = useNow();
  if (!ts) return <span className="muted">—</span>;
  return (
    <time dateTime={ts} title={absoluteTime(ts)} className="time">
      {prefix}
      {relativeTime(ts, now)}
    </time>
  );
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
      } finally {
        ta.remove();
      }
    }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };

  return (
    <button type="button" className="btn btn--sm btn--ghost" onClick={() => void copy()} title={text}>
      <Icon name={copied ? 'check' : 'copy'} size={14} />
      <span aria-live="polite">{copied ? 'Copied' : label}</span>
    </button>
  );
}

/** A destructive button that asks once more before acting. */
export function ConfirmButton({
  children,
  confirmLabel,
  onConfirm,
  busy,
  className = 'btn btn--sm',
  disabled,
}: {
  children: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  busy?: boolean;
  className?: string;
  disabled?: boolean;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);

  return (
    <button
      type="button"
      className={armed ? `${className} btn--danger` : className}
      disabled={disabled || busy}
      onClick={() => {
        if (armed) {
          setArmed(false);
          onConfirm();
        } else {
          setArmed(true);
        }
      }}
      onBlur={() => setArmed(false)}
    >
      {armed ? confirmLabel : children}
    </button>
  );
}

export function JsonBlock({ value, maxHeight }: { value: unknown; maxHeight?: number }) {
  return (
    <pre className="code-block" style={maxHeight ? { maxHeight } : undefined} tabIndex={0}>
      {prettyJson(value)}
    </pre>
  );
}

/** A definition list for dense key/value facts. */
export function Facts({ children }: { children: ReactNode }) {
  return <dl className="facts">{children}</dl>;
}

export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="facts__row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function TagList({ items, empty = 'None' }: { items: readonly string[] | undefined; empty?: string }) {
  if (!items || items.length === 0) return <span className="muted">{empty}</span>;
  return (
    <span className="tag-list">
      {items.map((item) => (
        <code key={item} className="tag">
          {item}
        </code>
      ))}
    </span>
  );
}

export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="ext-link" href={href} target="_blank" rel="noreferrer noopener">
      {children}
      <Icon name="external" size={12} />
    </a>
  );
}

/** Only http(s) URLs are ever turned into links. */
export function isSafeUrl(url: string | undefined | null): url is string {
  return !!url && /^https?:\/\//i.test(url);
}
