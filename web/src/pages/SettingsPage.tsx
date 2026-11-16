/** Read-only facts about a factory and the server it runs on. */
import { Link } from 'react-router-dom';
import { api } from '../api/api';
import { definitionLink, DiagnosticsBanner } from '../components/Diagnostics';
import { Pill } from '../components/StatePill';
import { Async, CopyButton, EmptyState, ExternalLink, Fact, Facts, isSafeUrl, Page, PageHeader, Section, TagList, TimeAgo } from '../components/ui';
import { useTitle } from '../hooks/misc';
import { useApi } from '../hooks/useApi';
import { useFactory } from './FactoryLayout';

export function SettingsPage() {
  const factory = useFactory();
  useTitle(`Settings · ${factory.name}`);
  const info = useApi('info', (signal) => api.info(signal), { pollMs: 30_000 });

  return (
    <Page>
      <PageHeader
        eyebrow={factory.name}
        title="Settings"
        meta={
          <span className="muted">
            Read-only. A factory is configured by its files: edit them in <Link to={definitionLink(factory.uid)}>Definition</Link> or on disk.
          </span>
        }
      />
      <DiagnosticsBanner factory={factory} />

      <Section title="Identity">
        <Facts>
          <Fact label="Name">{factory.name}</Fact>
          <Fact label="Foreman handle">{factory.alias ? <code>@{factory.alias}</code> : <span className="muted">No alias set</span>}</Fact>
          <Fact label="Description">{factory.description || <span className="muted">None</span>}</Fact>
          <Fact label="Path on disk">
            <code>{factory.path}</code> <CopyButton text={factory.path} />
          </Fact>
          <Fact label="Factory ID">
            <code>{factory.uid}</code>
          </Fact>
          <Fact label="Definition">
            {factory.valid ? <Pill tone="ok">Valid</Pill> : <Pill tone="fail">Invalid on disk</Pill>} loaded <TimeAgo ts={factory.loadedAt} />
          </Fact>
        </Facts>
      </Section>

      <Section title="Repositories" count={factory.repositories.length} flush={factory.repositories.length > 0}>
        {factory.repositories.length === 0 ? (
          <EmptyState compact title="No repositories">
            Add the repositories agents may change under <code>repositories</code> in <code>factory.yaml</code>.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Repository</th>
                  <th scope="col">Forge</th>
                  <th scope="col">Local path</th>
                  <th scope="col">URL</th>
                </tr>
              </thead>
              <tbody>
                {factory.repositories.map((r) => (
                  <tr key={`${r.codeForge}:${r.owner}/${r.name}`}>
                    <td>
                      <code>
                        {r.owner}/{r.name}
                      </code>
                    </td>
                    <td>{r.codeForge}</td>
                    <td>{r.localPath ? <code>{r.localPath}</code> : <span className="muted">—</span>}</td>
                    <td>{isSafeUrl(r.url) ? <ExternalLink href={r.url}>{r.url}</ExternalLink> : r.url ? <code>{r.url}</code> : <span className="muted">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section title="Integrations" count={factory.integrations.length}>
        <TagList items={factory.integrations} empty="No integrations configured." />
      </Section>

      <Section title="Runners" count={factory.runners.length} flush={factory.runners.length > 0}>
        {factory.runners.length === 0 ? (
          <EmptyState compact title="No runners defined">
            Agents run in the server's default environment. Add <code>runners/&lt;name&gt;.yaml</code> to give them a specific image or machine shape.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Runner</th>
                  <th scope="col">Platform</th>
                  <th scope="col">Image</th>
                  <th scope="col">Shape</th>
                  <th scope="col">Setup</th>
                </tr>
              </thead>
              <tbody>
                {factory.runners.map((r) => (
                  <tr key={r.name}>
                    <td>
                      <code>{r.name}</code>
                      {r.description && <div className="muted">{r.description}</div>}
                    </td>
                    <td>
                      {r.os}/{r.arch}
                    </td>
                    <td>{r.dockerImage ? <code>{r.dockerImage}</code> : <span className="muted">—</span>}</td>
                    <td>{r.instanceShape ? `${r.instanceShape.vcpus} vCPU · ${r.instanceShape.memoryGb} GB` : <span className="muted">—</span>}</td>
                    <td>
                      {(r.setupCommands ?? []).length === 0 ? (
                        <span className="muted">—</span>
                      ) : (
                        <details>
                          <summary>{r.setupCommands.length} command{r.setupCommands.length === 1 ? '' : 's'}</summary>
                          <pre className="code-block">{r.setupCommands.join('\n')}</pre>
                        </details>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section title="Skills" count={factory.skills.length}>
        {factory.skills.length === 0 ? (
          <span className="muted">No skills in this factory.</span>
        ) : (
          <ul className="plain-list">
            {factory.skills.map((s) => (
              <li key={`${s.scope}:${s.name}`}>
                <Link to={definitionLink(factory.uid, s.file)}>
                  <code>{s.name}</code>
                </Link>{' '}
                <span className="type-tag">{s.scope}</span> {s.description && <span className="muted">{s.description}</span>}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Server">
        <Async query={info} label="Loading server info">
          {(server) => (
            <>
              <Facts>
                <Fact label="Version">
                  <code>{server.version}</code>
                </Fact>
                <Fact label="Mode">{server.mode}</Fact>
                <Fact label="Default harness">
                  <code>{server.defaultHarness}</code>
                </Fact>
                <Fact label="API key">{server.authRequired ? 'Required' : 'Not required'}</Fact>
              </Facts>
              <div className="eyebrow eyebrow--spaced">Workers</div>
              {(server.workers ?? []).length === 0 ? (
                <p className="muted">No workers are connected, so queued runs will not start.</p>
              ) : (
                <table className="table table--compact">
                  <thead>
                    <tr>
                      <th scope="col">Worker</th>
                      <th scope="col" className="num">
                        Active runs
                      </th>
                      <th scope="col">Last seen</th>
                    </tr>
                  </thead>
                  <tbody>
                    {server.workers.map((w) => (
                      <tr key={w.id}>
                        <td>
                          <code>{w.id}</code>
                        </td>
                        <td className="num">{w.active}</td>
                        <td>
                          <TimeAgo ts={w.lastSeenAt} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}
        </Async>
      </Section>
    </Page>
  );
}
