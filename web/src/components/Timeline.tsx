/**
 * A run's event stream. Tool calls are folded together with their results and
 * collapsed to one line; thinking is collapsed; while the run is active the view
 * follows the newest event unless the reader has scrolled up.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { RunEvent } from '../types';
import { absoluteTime, clockTime, plural, prettyJson } from '../lib/format';
import { buildTimeline, summarizeToolInput, type TimelineItem } from '../lib/runs';
import { Icon } from './Icon';
import { useMainScroll } from './Layout';
import { Markdown } from './Markdown';
import { Pill } from './StatePill';
import { EmptyState } from './ui';

/** Older events beyond this are hidden behind a button so long runs stay responsive. */
const WINDOW = 400;
const STICK_THRESHOLD_PX = 96;

function Stamp({ ts }: { ts: string }) {
  return (
    <time className="tl__time" dateTime={ts} title={absoluteTime(ts)}>
      {clockTime(ts)}
    </time>
  );
}

function ToolRow({ item, active }: { item: Extract<TimelineItem, { kind: 'tool' }>; active: boolean }) {
  const call = item.call.tool;
  const result = item.result?.tool;
  const output = result?.output ?? call?.output ?? item.result?.text;
  const isError = Boolean(result?.is_error ?? call?.is_error);
  const done = item.result !== undefined || call?.output !== undefined;
  const summary = summarizeToolInput(call?.input);
  return (
    <li className={isError ? 'tl tl--tool tl--tool-error' : 'tl tl--tool'}>
      <Stamp ts={item.call.ts} />
      <details className="tl__details">
        <summary className="tl__summary">
          <Icon name="chevronRight" size={12} className="tl__caret" />
          <span className="tl__tool-name">{call?.name ?? 'tool'}</span>
          <span className="tl__tool-input">{summary}</span>
          {isError ? (
            <Pill tone="fail">Error</Pill>
          ) : done ? (
            <span className="tl__tool-ok" title="Completed">
              <Icon name="check" size={12} />
              <span className="sr-only">Completed</span>
            </span>
          ) : active ? (
            <Pill tone="progress" pulse>
              Running
            </Pill>
          ) : (
            <span className="muted">no result</span>
          )}
        </summary>
        <div className="tl__tool-body">
          <div className="eyebrow">Input</div>
          <pre className="code-block" tabIndex={0}>
            {call?.input === undefined ? '(none)' : prettyJson(call.input)}
          </pre>
          <div className="eyebrow">{isError ? 'Error output' : 'Output'}</div>
          <pre className="code-block" tabIndex={0}>
            {output === undefined ? (done ? '(empty)' : '(no result yet)') : prettyJson(output)}
          </pre>
        </div>
      </details>
    </li>
  );
}

function EventRow({ event }: { event: RunEvent }) {
  const text = event.text ?? '';
  switch (event.type) {
    case 'user':
      return (
        <li className="tl tl--user">
          <Stamp ts={event.ts} />
          <div className="tl__content">
            <div className="tl__role">User</div>
            <Markdown text={text} />
          </div>
        </li>
      );
    case 'assistant':
      return (
        <li className="tl tl--assistant">
          <Stamp ts={event.ts} />
          <div className="tl__content">
            <div className="tl__role">Agent</div>
            <Markdown text={text} />
          </div>
        </li>
      );
    case 'thinking':
      return (
        <li className="tl tl--thinking">
          <Stamp ts={event.ts} />
          <details className="tl__details">
            <summary className="tl__summary">
              <Icon name="chevronRight" size={12} className="tl__caret" />
              <span className="tl__role">Thinking</span>
              <span className="tl__tool-input">{text.replace(/\s+/g, ' ').slice(0, 140)}</span>
            </summary>
            <div className="tl__thinking-body">{text}</div>
          </details>
        </li>
      );
    case 'error':
      return (
        <li className="tl tl--error" role="alert">
          <Stamp ts={event.ts} />
          <div className="tl__content">
            <div className="tl__role">Error</div>
            <div className="tl__pre">{text || event.tool?.output || 'Unknown error'}</div>
          </div>
        </li>
      );
    case 'tool_result':
      // A result with no matching call: show it rather than drop it.
      return (
        <li className="tl tl--tool">
          <Stamp ts={event.ts} />
          <details className="tl__details">
            <summary className="tl__summary">
              <Icon name="chevronRight" size={12} className="tl__caret" />
              <span className="tl__tool-name">{event.tool?.name ?? 'tool'}</span>
              <span className="tl__tool-input">result</span>
            </summary>
            <div className="tl__tool-body">
              <pre className="code-block" tabIndex={0}>
                {prettyJson(event.tool?.output ?? text)}
              </pre>
            </div>
          </details>
        </li>
      );
    default:
      return (
        <li className={`tl tl--note tl--${event.type}`}>
          <Stamp ts={event.ts} />
          <div className="tl__note">
            <span className="tl__note-kind">{event.type}</span>
            {text}
          </div>
        </li>
      );
  }
}

export function Timeline({ events, active }: { events: readonly RunEvent[]; active: boolean }) {
  const items = useMemo(() => buildTimeline(events), [events]);
  const [showAll, setShowAll] = useState(false);
  const hidden = showAll ? 0 : Math.max(0, items.length - WINDOW);
  const visible = hidden > 0 ? items.slice(hidden) : items;

  // Follow the tail while the run is active, until the reader scrolls away from it.
  const scroller = useMainScroll();
  const [following, setFollowing] = useState(true);
  const followingRef = useRef(true);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onScroll = () => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD_PX;
      if (atBottom !== followingRef.current) {
        followingRef.current = atBottom;
        setFollowing(atBottom);
      }
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [scroller]);

  const toBottom = () => {
    const el = scroller.current;
    if (el) el.scrollTo({ top: el.scrollHeight });
  };
  const count = events.length;
  useEffect(() => {
    if (active && followingRef.current) toBottom();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count, active]);

  if (items.length === 0) {
    return (
      <EmptyState compact title={active ? 'Waiting for the first event' : 'No events were recorded'}>
        {active ? 'Events appear here as the agent works.' : 'This run finished without emitting any events.'}
      </EmptyState>
    );
  }

  return (
    <div className="timeline">
      {hidden > 0 && (
        <button type="button" className="btn btn--sm timeline__more" onClick={() => setShowAll(true)}>
          Show {plural(hidden, 'earlier event')}
        </button>
      )}
      <ol className="timeline__list" aria-label="Run events">
        {visible.map((item) =>
          item.kind === 'tool' ? <ToolRow key={item.key} item={item} active={active} /> : <EventRow key={item.key} event={item.event} />,
        )}
      </ol>
      {active && !following && (
        <button
          type="button"
          className="btn btn--sm timeline__jump"
          onClick={() => {
            followingRef.current = true;
            setFollowing(true);
            toBottom();
          }}
        >
          <Icon name="chevronDown" size={12} /> Jump to latest
        </button>
      )}
    </div>
  );
}
