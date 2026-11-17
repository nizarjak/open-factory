# Roadmap: gaps against Warp Factories

What Warp Factories has that this project does not. The goal is a faithful replica, so each item
should be researched in Warp's own sources before it is designed. Written 2026-11-16; items are
ticked as they land, with a note where something is only partly there.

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

1. ~~**Align the API with Warp's OpenAPI spec.**~~ Done 2026-11-17.
2. ~~**GitHub app**~~, ~~**Slack**~~, ~~**Jira/Linear**~~ and ~~**Computer Use evidence**~~ (done 2026-11-17). This is
   the storyline of Warp's demo: a Slack thread becomes a ticket, the spec is approved in the
   thread, and a PR arrives with a screen recording.
3. **Sandboxed runs and cloud deployment**, before anyone other than the owner uses it.
4. Dashboards, UI editing, memory, more harnesses and enterprise controls, in whatever order
   the first real factories ask for.

## Still unverified in what exists

- [x] The image builds and `deploy/docker-compose.yml` runs (2026-11-17, Docker 28 on macOS):
      a control plane on Postgres 17 through `pg`, two `wf worker --server` workers over HTTP,
      sign-in with `WF_API_KEY`, a factory created over MCP that survived a restart, and a run
      claimed and executed by a remote worker. Running it found that workers were sent the
      control plane's public address, which they could not reach; they now use the address
      they claim jobs on.
- [ ] In that stack, a turn with a signed-in Claude Code: without a key the run stopped at
      "Not logged in", which shows the CLI starts in the image and nothing more.
- [ ] The Docker backend (a container per turn) has only been exercised with a stand-in for
      the docker client: real containers and the `--internal` network with the egress proxy
      are unproven.
- [ ] The Kubernetes backend against a real cluster: exercised with a stand-in for `kubectl`
      only. Unproven: `kubectl run --rm -i --overrides` with the container replaced, attach and
      exit codes, the shared ReadWriteMany volume, task pods reaching the worker's egress
      proxy, and `deploy/kubernetes.yaml` itself (build the image with
      `--build-arg INSTALL_KUBECTL=true`).
- [ ] The Postgres store under load or with more than one control-plane replica: the compose
      run above was one short run.
- [ ] The Codex harness against the real Codex CLI (tested against a stand-in that prints the
      event stream OpenAI documents): `-c` overrides before `resume`, `developer_instructions`,
      MCP over HTTP with `bearer_token_env_var`.
- [ ] The native harness against a real endpoint and a real open-weight model (tested against a
      stand-in for chat completions), and Claude Code against an `anthropic` custom endpoint,
      Bedrock or Vertex.
- [ ] A model router's classification with a real model (the test uses the scripted harness).
- [ ] Semantic memory recall through a real embeddings endpoint.
- [ ] A GitHub-managed definition against a real GitHub repository (tested against a local git
      remote only), including opening the pull request for an agent's proposal with `gh`.
- [ ] Linear and Jira against the real services (tested against stand-ins for their APIs only).
- [ ] Microsoft Teams against the real Bot Framework (token verification, the connector's
      reply call and the activity shape were tested against stand-ins only).
- [ ] GitLab and Azure DevOps against the real services: the webhook payloads the tests send are
      written from those services' documentation as I know it, not captured from them.
- [ ] Live steering with Claude Code (`--input-format stream-json`: messages and the interrupt
      control request written to a running session).
- [ ] Computer use with a real agent: the default browser MCP server
      (`npx @playwright/mcp`) has never been started from here, so its flags and where it saves
      captures are unconfirmed.
- [ ] The Slack integration against a real workspace (tested against a stand-in for Slack's
      Web API only).
- [ ] The GitHub App against real GitHub: creating it from the manifest, installation tokens,
      real webhook deliveries, labels, comments and check runs. Everything is tested against a
      stand-in for GitHub's API only.
- [ ] The full default pipeline (triage, spec, implement, review) on a real repository with
      real models. Only two-agent runs, one benchmark trial and one self-improvement cycle were
      run for real.
- [ ] UI built in the third pass and only simulated or not exercised: read-only states on a
      server that requires signing in (real 403s), a run that is waiting on its model router,
      a `custom:` model in the picker, the self-improvement insight fix, memories written by
      agents, narrow widths and the light theme.
- [ ] UI built in the second pass and not clicked through: agents and automations on a
      GitHub-managed (read-only) definition, any connected integration in the trigger editor,
      editing or removing a user, revoking a key, the team budget field, renewal of an expired
      evidence link, webhook triggers, rejecting a proposal, light theme and narrow widths.
- [ ] UI flows that are wired but were never clicked through after the move to the new API:
      spec approve and request changes, closing without merging, undo/reopen, cancelling a task,
      stopping a run, follow-up messages, scorer create/edit/delete, suite create/settings/delete,
      benchmark task edit/delete, cancelling a benchmark, runs "Load more", the automations
      test-event form, self-improvement "Run now", the API-key prompt, narrow layouts. Checked in
      a browser against scripted agents: new request through review, mark as merged, answering a
      question, approve & merge of a definition change, scorer dispatch, benchmark launch, adding
      a benchmark task from a run, definition save and restore, the dashboard tabs.

## API and data model

Done 2026-11-17. `src/api/types.ts` is the contract; README "Fidelity to Warp Factories" lists
the remaining differences.

- [x] Request and response bodies follow Warp's spec, with RFC 7807 errors.
- [x] UIDs instead of names as identifiers.
- [x] Pagination on list endpoints (cursor, `page_info`).
- [x] Work items renamed to "tasks", as Warp's API calls them.
- [x] Stages match Warp's: TRIAGE, SPEC, IMPLEMENT, REVIEW, COMPLETE, CANCELLED.
- [x] `/factory-inbox`, roles, costs and factory-branch endpoints. Also metrics, pull requests,
      run conversation/timeline/transcript, models, agent identities, definition-file schemas.
- [x] Definition versioning: every save is a commit, agent proposals are branches merged on
      approval, history with rollback, tracked branches that runs can be dispatched against.
- [x] Definitions managed in GitHub (any git remote), read-only here, following the production
      branch.

Still open inside this area:

- [x] Warp's standalone endpoints, mapped onto factories: `POST /agent/runs` (and `/agent/run`)
      runs one agent of a factory with a prompt, with a per-run model or harness;
      `/agent/schedules` reads and writes automations that have a schedule trigger;
      `/agent/environments` lists runners with their factory's repositories (read-only).
      Not done: skills as the prompt, attachments, `parent_run_id`, per-run MCP servers and
      secrets, creating environments.
- [x] Creating, updating and deleting agents through `/agent/identities`: the agent's
      `agents/<name>/agent.md` is written, renamed or removed. Fields with no meaning here
      (environments, inference providers, memory attachments, `on_behalf_of`) are ignored.
- [x] The `all_agents` scorer scope, written as the factory's agents at the time (a definition
      file has no "every agent" form). `selected_stages` and blueprint factories are not done.
- [x] Pull requests people open by hand in a factory's repositories are counted in
      `autonomy_funnel.total_merged` (from GitHub's webhooks; nothing before the app was
      connected is known).

## Intake and integrations

- [x] **GitHub app**: bot account with installation tokens for the server and for agents,
      `factory:<alias>` label, attribution comment with "View run / View conversation" links,
      mention routing (labelled, or the only factory in the repository), replies on the thread,
      review feedback and merges reaching the task, approving the spec's PR to approve the spec,
      pull request facts for the metrics, the `warp/factory-config` check, and creating the app
      from a manifest. Not there: linking people's GitHub accounts to users (so
      `credentialStrategy: CREATOR`, follow-up restrictions and the "no accessible factory"
      routing by person are not applied), onboarding notices, removing labels when a repository
      is disconnected.
- [x] **Slack**: a Slack app per factory (created from a generated manifest), signed Events
      API endpoint, mentions and direct messages starting work with a 👀, progress and results in
      the thread with "View in factory" links, thread replies continuing the task and answering
      questions or approving the spec, every Slack trigger with its filters, Slack tools for
      agents, and the app's Home tab. Not there: Warp provisions and installs the app itself;
      Slack accounts are not linked to users; attached files are not read.
- [x] **Microsoft Teams**: a Bot Framework bot of the operator's own; mentions start work,
      answers and follow-ups stay in the thread, `app_mention` and `message_posted` with their
      filters. Not there: Warp's packaged app and admin approval flow, linking Microsoft
      accounts to users, attachments, Teams tools for agents, the channel picker.
- [x] **Jira and Linear**: assigning or mentioning the factory starts work, comments carry the
      conversation both ways, issue events trigger automations with the documented filters, and
      agents get tracker tools, so a ticket is created, linked and kept up to date by the
      factory. Not there: Linear's OAuth app with native agent-session activities, Jira's Forge
      app (Rovo agent, session status), linking tracker accounts to users.
- [x] **GitLab and Azure DevOps** as repository hosts and triggers: every documented event and
      filter, mentions and assignments starting work, replies on the thread, merges reaching the
      task, credentials for agents. Not there: Warp provisions a bot identity per factory; here
      one token per host serves every factory. No pull request facts for the metrics from these
      hosts, no inline review discussions, GitLab is not a definition host.
- [x] `pull_request_ready` and the other GitHub automation triggers, with `skip_bots: self`.
      Triggers of the other providers arrive with their integrations.
- [x] **Factory MCP** for other coding agents: Warp's 20 tools at `/api/v1/mcp/factory`. The
      onboarding tools (teams, funding, connections) answer truthfully that there is nothing to
      set up here. Notification routes only offer the inbox until chat integrations exist.
- [x] SDK: a TypeScript client (`src/sdk`). Not published; no Python client; Warp's own SDKs
      have not been tried against this server.
- [ ] Mobile.

## Orchestration and human control

- [x] **Verify** agent: an optional `verify` agent in the template (Warp's UI verification
      recipe), with a browser to drive. Its work shows under the REVIEW stage, as Warp's API has
      no VERIFY stage. The default foreman prompt does not dispatch it on its own; ship and
      monitor stages from the deck are not modelled.
- [x] **Live steering**: interrupting a turn without ending the run, and follow-ups reaching a
      turn in progress. Proven with scripted agents; for Claude Code it is behind
      `harness.claude.liveSteering` until tried with a real session.
- [x] **Continue locally**: `get_task` with `start_working=true` gives the commands for a local
      worktree; `send_task` with the task's ID hands the result back to the same task.
- [x] **Computer Use**: VERIFY agents get a browser to drive (an MCP server), every agent can
      attach screenshots, recordings and files to the task, the files are served through Warp's
      artifact endpoints with signed URLs, and the task's pull request gets a comment listing
      them (link or embed mode). Not there: Warp's own Computer Use tools and
      `computerUseModel` selecting a model for them; thumbnails for recordings.

## Compute

- [x] **Per-run sandboxing** in Docker: each turn and the setup commands run in a container
      that sees only the task's workspace; and in Kubernetes: a pod per turn started by a
      worker in the cluster (`WF_WORKER_BACKEND=kubernetes`, `deploy/kubernetes.yaml`).
- [x] Runner settings enforced: RAM and CPU (`instanceShape`), the image, and `networkPolicy`
      with Warp's semantics and built-in policy names, through an allowlisting egress proxy.
      Not done: disk limits, `credentialStrategy`, cloud federation, registry credentials for
      private images.
- [x] Customer-hosted worker pools: workers started with `--worker-host <id>` form a pool, and
      `workerHost` in a definition (or `config.worker_host` on a run) sends work only there. A
      runner that asks for macOS or Windows is only taken by a worker on that system. Not done:
      Windows has never been tried (the harnesses assume a POSIX shell); no autoscaling.
- [x] Container backend for running agents (the workspace is still prepared on the worker's
      host and mounted).

## Models and harnesses

- [x] **Codex** harness (`codex exec --json`), and a `native` harness of our own for
      OpenAI-compatible endpoints in place of the Warp Agent. Not done: the `pi` harness.
- [x] Open-weight and third-party models: `custom:<model>` on a configured inference endpoint
      (OpenAI or Anthropic protocol), with per-endpoint prices for cost and budgets.
- [x] Bring-your-own inference: harness credentials from a managed secret
      (`harness.auth.source: managedSecret`) or the worker's environment; Bedrock and Vertex
      through Claude Code's own environment switches. Endpoints are configured in the server's
      config file, not in an admin panel.
- [x] Model routing rules: `routers/<name>.yaml` (`complexity` and `prompt`). Not done: the
      "self-improving" router, and routing between models that need different harnesses.

## Memory

- [x] **Persistent Memory Store** shared across a factory's agents, with automatic recall at
      the start of a run, tools to search and record, team stores attachable per factory, and
      vectors kept in the server's own database. The default vectors are lexical (computed
      locally); semantic recall needs an embeddings endpoint. Memory page per factory in the UI.
      No dedicated vector database: search scans a factory's entries.

## Measure and improve

- [x] Scorers: pass-rate and daily judging-cost trends, total judging cost, per-result judging
      time and cost.
- [x] Judge as an agent: a scorer that declares secrets or MCP servers judges with tools (one
      agent turn, with read-only factory tools). It is not recorded as a run of its own, and a
      scorer's `runner` only selects the container image.
- [x] Benchmarks: written run summary, trial retries (`attempt_count`, `retried_trial_count`),
      `referencePr`. Not done: `linearSeed` (needs Warp's Linear sandbox), cache-read tokens.
      The scatter chart is part of the UI work.
- [x] Self-improvement: "needs review" / "approved" / "rejected", Problem/Solution layout per
      proposal, failed-run count, approved/rejected/pending bar. Not done: Cost tab, Configure.
- [ ] Use Warp's own wording for the self-improvement prompt, the Correctness scorer and the
      "most efficient" recommendation, where it is published. Ours are written from scratch.
- [x] **Insights** with an auto-fix action (API). What Warp's panel computes is not published;
      the findings are our own. The panel is at the top of each factory's dashboard.

## Dashboards and observability

- [x] Metrics derived from pull requests rather than work items (API; see the open item above
      about pull request facts).
- [x] **Productivity** tab: autonomy; human interactions per PR; median cycle time split into
      kickoff to PR, PR to first human review, first review to merge; PRs opened against merged;
      total runs by agent type.
- [x] **Spending** tab: cost per PR split into compute, platform and inference; spend by agent
      and model; most expensive PRs. (Compute and platform are zero on your own hardware.)
- [x] **Scorers** tab: pass-rate trend card per scorer.
- [x] Tasks view grouped by stage with stage filter and title search. No creator filter yet
      (one user).
- [x] Run page: timeline chart of the run tree, Agents tab, Artifacts tab (pull requests,
      plans, branches, links, screenshots and recordings), Metadata tab, Interrupt.
- [x] Audit trail of changes made through the API (`/app/audit`). Agent traces are the run
      transcript and timeline. Audit page in the UI; no export to a SIEM.
- [x] Usage display: spend in US dollars on the Spending tab and against budgets on the Users
      page. Warp's credits do not exist here.

## Editing in the UI

- [x] Create agents from a menu (Triage, Spec, Code, Review, Verify, Custom).
- [x] Agent detail: Prompt, Automations and Settings tabs (description, harness, model, effort,
      runner, secrets, MCP servers, "View defaults"). The prompt editor is plain Markdown, not
      rich text; saving through a form drops comments in a file's frontmatter.
- [x] "New chat" with an agent directly.
- [x] Automation editor: Settings and Runs tabs, pause, run now, trigger menu (scheduled with
      hourly/daily/weekly/custom cron, webhook, GitHub, Slack, Linear, Jira; Teams, GitLab and
      Azure DevOps shown as not connected), filters.
- [x] Definition history with per-commit diff and "Restore this version"; commit message on
      save; read-only "Managed in GitHub" state.
- [x] Definition file tree with search over paths and contents.
- [x] Pin factories in the sidebar (per browser).

## Team and administration

- [x] User accounts, roles (RBAC) and per-user attribution: users and service accounts with
      their own API keys, Warp's Factory user / Editor / Admin roles enforced, work attributed to
      whoever asked, personal Home and inbox, `restrictFollowupsToStarter`. One team per server.
      Not done: a sign-in page, SSO, linking people's GitHub/Slack/tracker accounts.
- [x] Pages: Inbox, Secrets, Users (members, keys, team roles, budgets), and Access in each
      factory's settings. Integrations are a section of Settings (GitHub App, Slack app per
      factory, Linear and Jira status). Not done: an "MCPs and apps" page.
- [x] Secret store: raw-value team secrets, encrypted at rest (key in `WF_SECRETS_KEY` or a key
      file), rotation, the 128 KiB limit, and which agents and webhooks use each. The environment
      remains a fallback. Not done: AWS ECR credentials.
- [x] Individual and team budget controls: monthly limits in US dollars; when one is used up,
      new requests are refused with `budget_exceeded` and queued turns fail. (Warp's are in
      credits per billing cycle.)
- [x] Command allowlists and denylists as team policy, enforced on Claude Code (a hook on its
      Bash tool) and the native harness. Not enforceable on Codex. The Claude Code hook has
      been run on its own but never inside a real Claude Code session.
- [x] Model and harness controls as team policy (disable harnesses, allow and deny models).
- [x] Secret redaction: the values a run was handed (its secrets, its GitHub token, its own
      token) are replaced in everything it records and reports.
- [x] Retention policy: transcripts and evidence removed N days after a task ends. Provider-side
      zero data retention is outside what a self-hosted server can enforce.

## Cloud deployment

- [x] Postgres implementation of `Store` (`WF_DATABASE_URL`), tested on Postgres running
      in-process (PGlite) against the same contract as SQLite and with a factory end to end.
      Still one control-plane replica; no migration tool from SQLite to Postgres; evidence files
      and definition repositories stay on the control plane's disk (no object storage).
- [x] Authentication beyond a single API key: per-user and service-account keys (hashed). No
      SSO or browser sign-in.
- [x] Worker pools you host yourself (see Compute). There is no hosted compute to rent: that
      is Warp's service, not something a self-hosted server has.
- [x] Public webhook ingress with signature verification per provider (GitHub, Slack, Linear,
      Jira, and custom webhooks' signature schemes).
