/** Factory dashboard: productivity, spending and scorer trends over a selectable date range. */
import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { DiagnosticsBanner } from '../components/Diagnostics';
import { Icon } from '../components/Icon';
import { Page, PageHeader, Tabs, type TabDef } from '../components/ui';
import { useNow, useTitle } from '../hooks/misc';
import { useUrlState } from '../hooks/useUrlState';
import { InsightsPanel } from './dashboard/Insights';
import { customRange, defaultCustomDates, isDate, PRESETS, presetRange } from './dashboard/range';
import { ProductivityTab, ScorersTab, SpendingTab } from './dashboard/tabs';
import { useDefinition, useFactory } from './FactoryLayout';

type TabId = 'productivity' | 'spending' | 'scorers';
const TABS: TabDef<TabId>[] = [
  { id: 'productivity', label: 'Productivity' },
  { id: 'spending', label: 'Spending' },
  { id: 'scorers', label: 'Scorers' },
];

export function FactoryDashboardPage() {
  const factory = useFactory();
  const { diagnostics } = useDefinition();
  useTitle(factory.name);
  const [params, update] = useUrlState();
  const tab = TABS.find((t) => t.id === params.get('tab'))?.id ?? 'productivity';

  // The range lives in the URL: `days` for a preset, `from` and `to` (inclusive dates) for a custom one.
  const from = params.get('from');
  const to = params.get('to');
  const custom = isDate(from) && isDate(to);
  const days = PRESETS.find((r) => String(r) === params.get('days')) ?? 30;
  // Only the calendar day matters, so the range (and every query keyed on it) changes at most once a day.
  const today = Math.floor(useNow() / 86_400_000);
  const range = useMemo(
    () => (custom ? customRange(from, to, today * 86_400_000) : presetRange(days, today * 86_400_000)),
    [custom, from, to, days, today],
  );

  return (
    <Page wide>
      <PageHeader
        eyebrow={factory.alias ? `@${factory.alias}` : 'Factory'}
        title={factory.name}
        meta={factory.description ? <span className="muted">{factory.description}</span> : undefined}
        actions={
          <Link to={`/new?factory=${encodeURIComponent(factory.uid)}`} className="btn btn--sm">
            <Icon name="plus" size={14} /> New request
          </Link>
        }
      />
      <DiagnosticsBanner factory={factory} diagnostics={diagnostics} />
      <InsightsPanel factoryUid={factory.uid} />
      <div className="toolbar">
        <div className="chips" role="group" aria-label="Date range">
          {PRESETS.map((r) => (
            <button
              key={r}
              type="button"
              className={!custom && r === days ? 'chip chip--active' : 'chip'}
              aria-pressed={!custom && r === days}
              onClick={() => update({ days: r === 30 ? null : String(r), from: null, to: null })}
            >
              Last {r} days
            </button>
          ))}
          <button
            type="button"
            className={custom ? 'chip chip--active' : 'chip'}
            aria-pressed={custom}
            onClick={() => {
              if (!custom) update({ ...defaultCustomDates(Date.now()), days: null });
            }}
          >
            Custom
          </button>
        </div>
        {custom && (
          <>
            <label className="toolbar__field">
              <span className="toolbar__label">From</span>
              <input type="date" className="input input--sm" value={from} max={to} onChange={(e) => e.target.value && update({ from: e.target.value })} />
            </label>
            <label className="toolbar__field">
              <span className="toolbar__label">To</span>
              <input type="date" className="input input--sm" value={to} min={from} onChange={(e) => e.target.value && update({ to: e.target.value })} />
            </label>
          </>
        )}
        <div className="toolbar__spacer" />
        <span className="muted">By {range.period}, in UTC</span>
      </div>
      {range.error && (
        <p className="form-error" role="alert">
          {range.error}
        </p>
      )}

      <Tabs tabs={TABS} value={tab} onChange={(id) => update({ tab: id === 'productivity' ? null : id })} label="Dashboard sections" />
      <div role="tabpanel" className="tab-panel">
        {tab === 'productivity' && <ProductivityTab factoryUid={factory.uid} range={range} />}
        {tab === 'spending' && <SpendingTab factoryUid={factory.uid} range={range} />}
        {tab === 'scorers' && <ScorersTab factoryUid={factory.uid} range={range} />}
      </div>
    </Page>
  );
}
