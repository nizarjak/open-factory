import { useState, type KeyboardEvent } from 'react';
import { useAction } from '../hooks/useAction';
import { Icon } from './Icon';
import { FormError } from './ui';

/** Message box with a send button. Ctrl/Cmd+Enter sends; the text survives a failed send. */
export function Composer({
  onSend,
  placeholder,
  label,
  sendLabel = 'Send',
  disabled,
  disabledReason,
  rows = 3,
}: {
  /** Reject to keep the draft and show the error. */
  onSend: (message: string) => Promise<unknown>;
  placeholder: string;
  /** Accessible name for the textarea. */
  label: string;
  sendLabel?: string;
  disabled?: boolean;
  disabledReason?: string;
  rows?: number;
}) {
  const [text, setText] = useState('');
  const send = useAction(async (message: string) => {
    await onSend(message);
    return true;
  });

  const submit = async () => {
    const message = text.trim();
    if (!message || send.busy || disabled) return;
    const ok = await send.run(message);
    if (ok) setText('');
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void submit();
    }
  };

  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <textarea
        className="input composer__input"
        aria-label={label}
        placeholder={disabled && disabledReason ? disabledReason : placeholder}
        rows={rows}
        value={text}
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
      />
      <div className="composer__foot">
        <FormError error={send.error} />
        <span className="composer__hint">
          <kbd>Ctrl</kbd>/<kbd>⌘</kbd> + <kbd>Enter</kbd> to send
        </span>
        <button type="submit" className="btn btn--primary btn--sm" disabled={disabled || send.busy || !text.trim()}>
          <Icon name="send" size={14} />
          {send.busy ? 'Sending…' : sendLabel}
        </button>
      </div>
    </form>
  );
}
