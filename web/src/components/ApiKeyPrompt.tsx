/** Shown when the server answers 401: asks for the API key and stores it locally. */
import { useEffect, useRef, useState } from 'react';
import { auth, useAuth } from '../api/auth';
import { Icon } from './Icon';

export function ApiKeyPrompt() {
  const { needsKey, key } = useAuth();
  const [value, setValue] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (needsKey && !el.open) {
      setValue('');
      el.showModal();
    } else if (!needsKey && el.open) {
      el.close();
    }
  }, [needsKey]);

  return (
    <dialog ref={dialog} className="dialog" aria-labelledby="api-key-title" onCancel={() => auth.dismissPrompt()}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) auth.setKey(value);
        }}
      >
        <h2 id="api-key-title" className="dialog__title">
          <Icon name="key" /> API key
        </h2>
        <p className="dialog__text">
          Enter the API key for this server. It is kept in this browser only and sent with each request.
          {key ? ' Saving replaces the key stored now.' : ''}
        </p>
        <label className="field">
          <span className="field__label">API key</span>
          <input
            className="input input--mono"
            type="password"
            autoComplete="off"
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        </label>
        <div className="dialog__actions">
          <button type="button" className="btn btn--ghost" onClick={() => auth.dismissPrompt()}>
            Not now
          </button>
          <button type="submit" className="btn btn--primary" disabled={!value.trim()}>
            Save key
          </button>
        </div>
      </form>
    </dialog>
  );
}
