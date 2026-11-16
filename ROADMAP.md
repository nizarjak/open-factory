# Roadmap: gaps against Warp Factories

What Warp Factories has that this project does not, as of 2026-11-16. The goal is a faithful
replica, so each item should be researched in Warp's own sources before it is designed.

Sources compared against:

- Public docs, OpenAPI spec, definition schemas and examples repo:
  - https://docs.warp.dev/_llms-txt/factories.txt
  - https://docs.warp.dev/openapi.json
  - https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1
  - https://github.com/warpdotdev/warp-factory-examples
- Material shared by the Warp Factories team: the one-pager, the 16-slide overview deck and the
  5:40 demo video. Only the video's visuals were reviewed; the narration has not been
  transcribed, so anything said but not shown is not in this list.

## Suggested order

1. **Align the API with Warp's OpenAPI spec.** Everything else builds on it, and it gets more
   expensive to change with every feature added.
2. **GitHub app**, then **Slack**, then **Jira/Linear**, then **Computer Use evidence**. This is
   the storyline of Warp's demo: a Slack thread becomes a ticket, the spec is approved in the
   thread, and a PR arrives with a screen recording.
3. **Sandboxed runs and cloud deployment**, before anyone other than the owner uses it.
4. Dashboards, UI editing, memory, more harnesses and enterprise controls, in whatever order
   the first real factories ask for.

## Still unverified in what exists

- [ ] Docker image has never been built or run.
- [ ] `wf worker --server` against a remote control plane over HTTP.
- [ ] GitHub webhook endpoint with real GitHub deliveries.
- [ ] The full default pipeline (triage, spec, implement, review) on a real repository with
      real models. Only two-agent runs, one benchmark trial and one self-improvement cycle were
      run for real.
- [ ] Several UI flows were only exercised against a mock API: scorer create/edit, dispatching a
      scorer from a run page, cancelling a benchmark, self-improvement "Run now".

## API and data model

- [ ] Request and response bodies follow Warp's spec (ours are our own camelCase shapes).
- [ ] UIDs instead of names as identifiers.
- [ ] Pagination on list endpoints.
- [ ] Rename work items to "tasks", as Warp calls them.
- [ ] Stages match Warp's: TRIAGE, SPEC, IMPLEMENT, REVIEW, COMPLETE, CANCELLED. Ours add INTAKE
      and HANDOFF.
- [ ] `/factory-inbox`, roles, costs and factory-branch endpoints.
- [ ] Definition versioning: tracked branches and PRs for definition changes, with rollback.
      Ours edits files in the workspace and applies them on approval, with no history.
- [ ] Definitions managed in GitHub, shown read-only in the UI ("Managed in GitHub").

## Intake and integrations

- [ ] **GitHub app**: bot account, `factory:<name>` label on PRs, attribution comment with
      "View run / View conversation" links, follow-up work by commenting `@<bot>` on the PR,
      approving the PR to approve the spec. Ours is a raw webhook, and agents open PRs with the
      operator's own `gh` login.
- [ ] **Slack**: mention the factory to start work, replies and spec approval in the thread,
      "View in factory" links.
- [ ] **Microsoft Teams**.
- [ ] **Jira and Linear**: ticket created, linked and kept up to date by the factory; issue
      events as automation triggers.
- [ ] **GitLab and Azure DevOps** as repository hosts and triggers.
- [ ] `pull_request_ready` and the other provider-specific automation triggers.
- [ ] **Factory MCP** for other coding agents: we expose 5 tools, Warp about 20.
- [ ] SDK.
- [ ] Mobile.

## Orchestration and human control

- [ ] **Verify** agent and stage; Warp's loop is triage, spec, implement, verify, ship, monitor.
- [ ] **Live steering** of a running agent. Ours only queues follow-up messages between turns.
- [ ] **Continue locally**: pull a cloud task down and finish it on your own machine.
- [ ] **Computer Use**: agents drive the app and attach screen recordings and screenshots to the
      PR as evidence.

## Compute

- [ ] **Per-run sandboxing** in Docker or Kubernetes. Ours runs agents unsandboxed on the
      worker's machine, with one workspace per work item.
- [ ] Runner settings enforced: disk, RAM, CPU, `networkPolicy`, `credentialStrategy`, cloud
      federation. We parse them and ignore them.
- [ ] Mac, Linux and Windows runners; customer-hosted worker pools.
- [ ] Container backend for `prepareWorkspace` (the interface is there; only the direct backend
      is written).

## Models and harnesses

- [ ] **Codex** and **Warp Agent** harnesses. Ours has `claude` and `mock`.
- [ ] Open-weight and third-party models (the deck's example uses `glm-5.2-fireworks`).
- [ ] Bring-your-own inference: Bedrock, Vertex, own API keys.
- [ ] Model routing rules, including the "self-improving" router.

## Memory

- [ ] **Persistent Memory Store** shared across agents, with automatic memory, backed by a
      vector store, stored on the customer's infrastructure. Nothing exists here yet.

## Measure and improve

- [ ] Scorers: pass-rate and daily-cost trend charts, all-time scorer cost, per-result run time
      and cost.
- [ ] Judge as a full agent run rather than a single model call.
- [ ] Benchmarks: written run summary, scatter chart with selectable axes (overall, each
      scorer, average cost, average time, input tokens, cache-read tokens), trial retries,
      `referencePr`, `linearSeed`.
- [ ] Self-improvement: inbox split into "needs review" and "approved", Problem/Solution layout
      per proposal, failed-run count, approved/rejected/pending bar, Cost tab, Configure.
- [ ] Use Warp's own wording for the self-improvement prompt, the Correctness scorer and the
      "most efficient" recommendation, where it is published. Ours are written from scratch.
- [ ] **Insights** panel on the dashboard, including "Auto-fix PRs".

## Dashboards and observability

- [ ] Metrics derived from pull requests rather than work items.
- [ ] **Productivity** tab: human interactions per PR; median cycle time split into kickoff to
      PR, PR to first human review, first review to merge; PRs opened against merged; total runs
      by agent type.
- [ ] **Spending** tab: cost per PR split into compute, platform and inference.
- [ ] **Scorers** tab: pass-rate trend card per scorer.
- [ ] Activity view grouped by stage with filters by stage and creator.
- [ ] Run page: timeline chart of agents over time, Agents tab, Artifacts tab (issues, plans,
      PRs, screen captures), Metadata tab. Ours has an event list and sub-agent links; artifacts
      sit on the work item.
- [ ] Agent traces and audit trail.
- [ ] Credits and usage display.

## Editing in the UI

Ours is read-only apart from the raw definition file editor and the scorer form.

- [ ] Create agents from a menu (Triage, Spec, Code, Review, Custom).
- [ ] Agent detail: rich-text prompt editor; Automations tab listing what targets the agent;
      Settings tab for description, MCPs, secrets, harness, model, host, runner, "View defaults".
- [ ] "New chat" with an agent directly.
- [ ] Automation editor: Settings and Runs tabs, pause, trigger menu (scheduled with
      hourly/daily/weekly/custom cron, webhook, GitHub, Azure DevOps, GitLab, Linear, Slack,
      Teams, Jira), filters, "not connected" states.
- [ ] Definition file tree with search.
- [ ] Pin factories in the sidebar.

## Team and administration

- [ ] User accounts, teams, roles (RBAC) and per-user attribution. Ours is single-user with one
      optional API key.
- [ ] Pages: Inbox, MCPs and apps, Secrets, Integrations, Users.
- [ ] Secret store. Ours reads secrets from environment variables.
- [ ] Individual and team budget controls. Ours has one per-turn budget cap.
- [ ] Command allowlists and denylists; centralized agent permissions. Ours has one global tool
      allowlist.
- [ ] Model and provider controls.
- [ ] Secret redaction in transcripts.
- [ ] Zero data retention option.

## Cloud deployment

- [ ] Postgres implementation of `Store` (SQLite only today).
- [ ] Authentication beyond a single API key.
- [ ] Hosted worker pool.
- [ ] Public webhook ingress with signature verification per provider.
