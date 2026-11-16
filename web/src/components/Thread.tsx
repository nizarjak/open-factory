/** The human-facing conversation of a work item. */
import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import type { ThreadMessage } from '../types';
import { parseTime } from '../lib/format';
import { Markdown } from './Markdown';
import { EmptyState, TimeAgo } from './ui';

const KIND_LABEL: Partial<Record<ThreadMessage['kind'], string>> = {
  update: 'Update',
  question: 'Question',
  handoff: 'Handoff',
};

function Message({ message }: { message: ThreadMessage }) {
  if (message.kind === 'event' || message.role === 'system') {
    return (
      <li className="msg msg--event">
        <span className="msg__event-text">{message.text}</span>
        <TimeAgo ts={message.ts} />
      </li>
    );
  }
  const kindLabel = KIND_LABEL[message.kind];
  return (
    <li className={`msg msg--${message.role} msg--kind-${message.kind}`}>
      <div className="msg__head">
        <span className="msg__author">{message.author || (message.role === 'human' ? 'You' : 'Agent')}</span>
        {kindLabel && <span className={`msg__kind msg__kind--${message.kind}`}>{kindLabel}</span>}
        <TimeAgo ts={message.ts} />
        {message.runId && (
          <Link className="msg__run" to={`/runs/${encodeURIComponent(message.runId)}`}>
            view run
          </Link>
        )}
      </div>
      <Markdown text={message.text} className="msg__body" />
    </li>
  );
}

export function Thread({ messages }: { messages: readonly ThreadMessage[] }) {
  const sorted = useMemo(
    () => messages.slice().sort((a, b) => (parseTime(a.ts) ?? 0) - (parseTime(b.ts) ?? 0)),
    [messages],
  );
  if (sorted.length === 0) {
    return (
      <EmptyState compact title="No messages yet">
        The foreman posts updates, questions and the final handoff here. You can send a follow-up below at any time.
      </EmptyState>
    );
  }
  return (
    <ol className="thread" aria-label="Conversation">
      {sorted.map((m) => (
        <Message key={m.id} message={m} />
      ))}
    </ol>
  );
}
