/** A factory's agents: list on the left, the selected agent's settings and prompt on the right. */
import { Link } from 'react-router-dom';
import type { AgentView } from '../types';
import { definitionLink } from '../components/Diagnostics';
import { Icon } from '../components/Icon';
import { AgentTypeTag } from '../components/RunsTree';
import { EmptyState, Fact, Facts, Page, PageHeader, TagList, Tabs, type TabDef } from '../components/ui';
import { useTitle } from '../hooks/misc';
import { useUrlState } from '../hooks/useUrlState';
import { useFactory } from './FactoryLayout';

type TabId = 'settings' | 'prompt';
const TABS: TabDef<TabId>[] = [
  { id: 'settings', label: 'Settings' },
  { id: 'prompt', label: 'Prompt' },
];

/** Foreman first, then by name. */
function sortAgents(agents: readonly AgentView[]): AgentView[] {
  return agents.slice().sort((a, b) => {
    const fa = a.agentType === 'FOREMAN' ? 0 : 1;
    const fb = b.agentType === 'FOREMAN' ? 0 : 1;
    return fa - fb || a.name.localeCompare(b.name);
  });
}

/** Shows the value as written and, when the server will run something else, what it resolves to. */
function Resolved({ defined, resolved }: { defined: string; resolved: string }) {
  if (!defined && !resolved) return <span className="muted">—</span>;
  if (!resolved || defined === resolved) return <code>{defined || resolved}</code>;
  return (
    <span className="resolved">
      <code>{defined || 'inherited'}</code>
      <span className="muted">runs as</span>
      <code>{resolved}</code>
    </span>
  );
}

function AgentDetail({ agent, factoryUid }: { agent: AgentView; factoryUid: string }) {
  const [params, update] = useUrlState();
  const tab = TABS.find((t) => t.id === params.get('tab'))?.id ?? 'settings';

  return (
    <div className="detail">
      <div className="detail__head">
        <h2 className="detail__title">
          {agent.name} <AgentTypeTag type={agent.agentType} />
        </h2>
        {agent.description && <p className="detail__desc">{agent.description}</p>}
      </div>
      <Tabs tabs={TABS} value={tab} onChange={(id) => update({ tab: id === 'settings' ? null : id })} label="Agent sections" />
      <div role="tabpanel" className="tab-panel">
        {tab === 'settings' ? (
          <Facts>
            <Fact label="Harness">
              <Resolved defined={agent.harness} resolved={agent.resolvedHarness} />
            </Fact>
            <Fact label="Model">
              <Resolved defined={agent.model} resolved={agent.resolvedModel} />
            </Fact>
            <Fact label="Effort">{agent.effort ? <code>{agent.effort}</code> : <span className="muted">Default</span>}</Fact>
            <Fact label="Runner">
              {agent.runner ? (
                <Link to={`/f/${encodeURIComponent(factoryUid)}/settings`}>
                  <code>{agent.runner}</code>
                </Link>
              ) : (
                <span className="muted">Default</span>
              )}
            </Fact>
            <Fact label="Secrets">
              <TagList items={agent.secrets} />
            </Fact>
            <Fact label="MCP servers">
              <TagList items={agent.mcpServers} />
            </Fact>
            <Fact label="Skills">
              <TagList items={agent.skills} />
            </Fact>
            <Fact label="Spawnable by">
              <TagList items={agent.spawnableBy} empty={agent.agentType === 'FOREMAN' ? 'Started by requests and automations' : 'Not restricted'} />
            </Fact>
            <Fact label="File">
              <Link to={definitionLink(factoryUid, agent.file)}>
                <code>{agent.file}</code>
              </Link>
            </Fact>
          </Facts>
        ) : (
          <>
            <div className="detail__bar">
              <span className="muted">Instructions are read-only here.</span>
              <Link to={definitionLink(factoryUid, agent.file)} className="btn btn--sm">
                <Icon name="file" size={14} /> Edit in Definition
              </Link>
            </div>
            {agent.instructions?.trim() ? (
              <pre className="prose-block" tabIndex={0}>
                {agent.instructions}
              </pre>
            ) : (
              <EmptyState compact title="This agent has no instructions">
                Add them to the body of <code>{agent.file}</code>.
              </EmptyState>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export function AgentsPage() {
  const factory = useFactory();
  useTitle(`Agents · ${factory.name}`);
  const [params, update] = useUrlState();
  const agents = sortAgents(factory.agents);
  const selected = agents.find((a) => a.name === params.get('agent')) ?? agents[0];

  return (
    <Page wide>
      <PageHeader
        eyebrow={factory.name}
        title="Agents"
        meta={<span className="muted">The foreman coordinates; the others are started by it for one stage of the work.</span>}
      />
      {agents.length === 0 ? (
        <EmptyState
          icon="agent"
          title="This factory defines no agents"
          action={
            <Link to={definitionLink(factory.uid)} className="btn btn--sm">
              Open Definition
            </Link>
          }
        >
          Add one at <code>agents/&lt;name&gt;/agent.md</code>. A factory needs at least a foreman.
        </EmptyState>
      ) : (
        <div className="master-detail">
          <ul className="master" aria-label="Agents">
            {agents.map((a) => (
              <li key={a.name}>
                <button
                  type="button"
                  className={a.name === selected?.name ? 'master__item master__item--active' : 'master__item'}
                  aria-current={a.name === selected?.name ? 'true' : undefined}
                  onClick={() => update({ agent: a.name, tab: null }, { push: true })}
                >
                  <span className="master__top">
                    <span className="master__name">{a.name}</span>
                    <AgentTypeTag type={a.agentType} />
                  </span>
                  {a.description && <span className="master__desc">{a.description}</span>}
                  <span className="master__meta">
                    <code>{a.resolvedHarness || a.harness || '—'}</code>
                    <code>{a.resolvedModel || a.model || '—'}</code>
                    {a.runner && <span>runner {a.runner}</span>}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {selected && <AgentDetail key={selected.name} agent={selected} factoryUid={factory.uid} />}
        </div>
      )}
    </Page>
  );
}
