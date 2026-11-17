/** New request: pick a factory, describe the work, hand it to the foreman. */
import { useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { FactoryRunRequest } from '../types';
import { api } from '../api/api';
import { Icon } from '../components/Icon';
import { EmptyState, ErrorState, FormError, Loading, Page, PageHeader } from '../components/ui';
import { useAction } from '../hooks/useAction';
import { useTitle } from '../hooks/misc';
import { factoryHasProblems, useFactories } from '../state/factories';

export function NewRequestPage() {
  useTitle('New request');
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { factories, loading, error, refetch } = useFactories();

  const [factoryUid, setFactoryUid] = useState(params.get('factory') ?? '');
  const [prompt, setPrompt] = useState('');
  const [title, setTitle] = useState('');
  const [ticket, setTicket] = useState('');

  // Default to the requested factory, else the first one, once the list is in.
  useEffect(() => {
    if (factories.length === 0) return;
    if (!factories.some((f) => f.uid === factoryUid)) setFactoryUid(factories[0]?.uid ?? '');
  }, [factories, factoryUid]);

  const create = useAction((uid: string, body: FactoryRunRequest) => api.createRun(uid, body));
  const factory = factories.find((f) => f.uid === factoryUid);
  const canSubmit = Boolean(factory && prompt.trim() && !create.busy);

  const submit = async () => {
    if (!factory || !prompt.trim() || create.busy) return;
    const body: FactoryRunRequest = { prompt: prompt.trim() };
    if (title.trim()) body.title = title.trim();
    const ref = ticket.trim();
    if (ref) {
      // A pasted link is the ticket's URL; anything else is a reference like ABC-123.
      if (/^https?:\/\//i.test(ref)) body.ticket_url = ref;
      else body.ticket_ref = ref;
    }
    const res = await create.run(factory.uid, body);
    if (res?.x_wf?.task_uid) navigate(`/tasks/${encodeURIComponent(res.x_wf.task_uid)}`);
    else if (res?.run_id) navigate(`/runs/${encodeURIComponent(res.run_id)}`);
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submit();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void submit();
    }
  };

  let body;
  if (loading && factories.length === 0) {
    body = <Loading label="Loading factories" />;
  } else if (error && factories.length === 0) {
    body = <ErrorState error={error} onRetry={refetch} title="Could not load factories" />;
  } else if (factories.length === 0) {
    body = (
      <EmptyState icon="factory" title="There is no factory to send this to yet">
        <p>A factory is a folder of definition files. Create one and point the server at it:</p>
        <pre className="code-block">{'wf init ./my-factory\nwf dev --definition ./my-factory'}</pre>
        <p>It appears here as soon as the server has loaded it.</p>
      </EmptyState>
    );
  } else {
    body = (
      <form className="form new-request" onSubmit={onSubmit} onKeyDown={onKeyDown}>
        <label className="field">
          <span className="field__label">Factory</span>
          <select className="input" value={factoryUid} onChange={(e) => setFactoryUid(e.target.value)}>
            {factories.map((f) => (
              <option key={f.uid} value={f.uid}>
                {f.name}
                {f.alias ? ` (@${f.alias})` : ''}
              </option>
            ))}
          </select>
          {factory?.description && <span className="field__hint">{factory.description}</span>}
          {factory && factoryHasProblems(factory) && (
            <span className="field__hint field__hint--warn">
              This factory's definition has problems. Requests run on the last valid version.
            </span>
          )}
        </label>

        <label className="field">
          <span className="field__label">What should the factory do?</span>
          <textarea
            className="input new-request__prompt"
            rows={10}
            autoFocus
            required
            placeholder="Describe the change you want. Include what done looks like, and anything the agents should not touch."
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </label>

        <div className="form__row">
          <label className="field">
            <span className="field__label">
              Title <span className="field__optional">optional</span>
            </span>
            <input className="input" value={title} placeholder="Generated from the request if left empty" onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className="field">
            <span className="field__label">
              Ticket <span className="field__optional">optional</span>
            </span>
            <input className="input" value={ticket} placeholder="ABC-123 or a link" onChange={(e) => setTicket(e.target.value)} />
          </label>
        </div>

        <FormError error={create.error} />
        <div className="form__actions">
          <button type="submit" className="btn btn--primary" disabled={!canSubmit}>
            <Icon name="send" /> {create.busy ? 'Starting…' : 'Start request'}
          </button>
          <span className="composer__hint">
            <kbd>Ctrl</kbd>/<kbd>⌘</kbd> + <kbd>Enter</kbd>
          </span>
        </div>
      </form>
    );
  }

  return (
    <Page>
      <PageHeader title="New request" meta={<span className="muted">The foreman triages it, plans the work and reports back in the task.</span>} />
      {body}
    </Page>
  );
}
