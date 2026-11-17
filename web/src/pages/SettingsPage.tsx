/** A factory's settings: facts from its definition, who has access, its integrations, and the server it runs on. */
import { Link } from 'react-router-dom';
import { definitionLink, DiagnosticsBanner } from '../components/Diagnostics';
import { Pill } from '../components/StatePill';
import { Async, CopyButton, EmptyState, ExternalLink, Fact, Facts, isSafeUrl, Page, PageHeader, Section, TimeAgo } from '../components/ui';
import { useTitle } from '../hooks/misc';
import { useServerInfo, useWorkers } from '../hooks/useServerInfo';
import { isManagedInGitHub } from '../state/factories';
import { useDefinition, useFactory } from './FactoryLayout';
import { Access } from './settings/Access';
import { Integrations } from './settings/Integrations';

export function SettingsPage() {
  const factory = useFactory();
  useTitle(`Settings · ${factory.name}`);
  const definition = useDefinition();
  const info = useServerInfo();
  const workers = useWorkers();
  const source = factory.x_wf.definition_source;
  const github = isManagedInGitHub(factory);

  return (
    <Page>
      <PageHeader
        eyebrow={factory.name}
        title="Settings"
        meta={
          <span className="muted">
A factory is configured by its files:{' '}
            {github ? (
              <>
                they live in <code>{source.repo ?? 'GitHub'}</code> and change by pull request. See them in <Link to={definitionLink(factory.uid)}>Definition</Link>.
              </>
            ) : (
              <>
                edit them in <Link to={definitionLink(factory.uid)}>Definition</Link> or on disk.
              </>
            )}
          </span>
        }
      />
      <DiagnosticsBanner factory={factory} diagnostics={definition.diagnostics} />

      <Section title="Identity">
        <Facts>
          <Fact label="Name">{factory.name}</Fact>
          <Fact label="Foreman handle">{factory.alias ? <code>@{factory.alias}</code> : <span className="muted">No alias set</span>}</Fact>
          <Fact label="Description">{factory.description || <span className="muted">None</span>}</Fact>
          <Fact label={github ? 'Checked out at' : 'Path on disk'}>
            <code>{definition.path}</code> <CopyButton text={definition.path} />
          </Fact>
          <Fact label="Definition source">
            {github ? (
              <>
                GitHub · <code>{source.repo ?? '—'}</code>
                {source.path ? (
                  <>
                    {' '}
                    / <code>{source.path}</code>
                  </>
                ) : null}{' '}
                @ <code>{source.branch}</code> {isSafeUrl(source.url) && <ExternalLink href={source.url}>open</ExternalLink>}
              </>
            ) : (
              <>
                Managed by this server · branch <code>{source.branch}</code>
              </>
            )}
            {source.head_sha && (
              <>
                {' '}
                · commit <code title={source.head_sha}>{source.head_sha.slice(0, 8)}</code>
              </>
            )}
          </Fact>
          <Fact label="Factory ID">
            <code>{factory.uid}</code>
          </Fact>
          <Fact label="Definition">
            {factory.x_wf.valid ? <Pill tone="ok">Valid</Pill> : <Pill tone="fail">Invalid</Pill>} loaded <TimeAgo ts={definition.loaded_at} />
          </Fact>
        </Facts>
      </Section>

      <Section title="Repositories" count={definition.repositories.length} flush={definition.repositories.length > 0}>
        {definition.repositories.length === 0 ? (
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
                {definition.repositories.map((r) => (
                  <tr key={`${r.code_forge}:${r.owner}/${r.repo}`}>
                    <td>
                      <code>
                        {r.owner}/{r.repo}
                      </code>
                    </td>
                    <td>{r.code_forge}</td>
                    <td>{r.local_path ? <code>{r.local_path}</code> : <span className="muted">—</span>}</td>
                    <td>{isSafeUrl(r.url) ? <ExternalLink href={r.url}>{r.url}</ExternalLink> : r.url ? <code>{r.url}</code> : <span className="muted">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Access factory={factory} />

      <Integrations factory={factory} />

      <Section title="Runners" count={definition.runners.length} flush={definition.runners.length > 0}>
        {definition.runners.length === 0 ? (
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
                {definition.runners.map((r) => (
                  <tr key={r.name}>
                    <td>
                      <code>{r.name}</code>
                      {r.description && <div className="muted">{r.description}</div>}
                    </td>
                    <td>
                      {r.os}/{r.arch}
                    </td>
                    <td>{r.docker_image ? <code>{r.docker_image}</code> : <span className="muted">—</span>}</td>
                    <td>{r.instance_shape ? `${r.instance_shape.vcpus} vCPU · ${r.instance_shape.memory_gb} GB` : <span className="muted">—</span>}</td>
                    <td>
                      {(r.setup_commands ?? []).length === 0 ? (
                        <span className="muted">—</span>
                      ) : (
                        <details>
                          <summary>{r.setup_commands.length} command{r.setup_commands.length === 1 ? '' : 's'}</summary>
                          <pre className="code-block">{r.setup_commands.join('\n')}</pre>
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

      <Section title="Skills" count={definition.skills.length}>
        {definition.skills.length === 0 ? (
          <span className="muted">No skills in this factory.</span>
        ) : (
          <ul className="plain-list">
            {definition.skills.map((s) => (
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
                  <code>{server.default_harness}</code>
                </Fact>
                <Fact label="API key">{server.auth_required ? 'Required' : 'Not required'}</Fact>
                {server.user?.display_name && <Fact label="Signed in as">{server.user.display_name}</Fact>}
              </Facts>
              <div className="eyebrow eyebrow--spaced">Workers</div>
              {workers.data === undefined ? (
                <p className="muted">{workers.error ? `Could not load workers: ${workers.error.message}` : 'Loading workers…'}</p>
              ) : workers.data.length === 0 ? (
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
                    {workers.data.map((w) => (
                      <tr key={w.worker_host}>
                        <td>
                          <code>{w.worker_host}</code>
                        </td>
                        <td className="num">{w.x_wf?.active_runs ?? 0}</td>
                        <td>
                          <TimeAgo ts={w.last_seen_at} />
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
