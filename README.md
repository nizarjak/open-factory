# warp-factories

A self-hostable software factory: a team of AI agents that takes a request — a prompt, a labeled
issue, a webhook, a schedule — through triage, spec, implementation and review, and hands a person
a change to merge. People stay in charge at three gates: answering questions, approving specs, and
merging.

It is an independent implementation of the ideas behind [Warp Factories](https://docs.warp.dev/factories/)
and reads the same `v1alpha1` definition files, so a definition written for one loads in the other.
It is not affiliated with Warp, and it does not use Warp's services: agents run on
[Claude Code](https://code.claude.com/docs) on your own machine today, and on your own
infrastructure later.

## Quick start

Requires Node 24+ and git.

```bash
npm install
npm run dev          # control plane on :4400, web UI on :5173, demo factory, scripted "mock" agents
```

Open http://localhost:5173, click **New request**, and send something. The demo factory (a
working copy of `examples/demo-factory` under `.wf/`, so nothing you do while running touches the
example) runs on the **mock harness**: scripted agents that follow the real
workflow, call the real factory tools and make real commits in a throwaway repository
(`.wf/sandbox-repo`) — without calling a model. It exists so you can work on the factory itself for
free. Words in the request steer it: `spec` goes through spec approval, `ask me` asks a question
first, `fail` makes the implement step fail.

To run real agents instead of the script:

```bash
npm run dev:claude              # same as `npm run dev`, without forcing the mock harness
```

Agents then run on Claude Code using whatever login `claude` already has on this machine, and
cost real tokens. For a single built server without Vite: `npm run build && npm start`, then open
http://localhost:4400.

## Using it on your own repository

```bash
npm run wf -- init factory --name payments --repo acme/payments-service
```

That writes a definition with the default foreman, triage, spec, implement and review agents.
Tell the server where the repository lives in `wf.config.yaml`:

```yaml
definitions: [factory]
repositories:
  acme/payments-service:
    path: ../payments-service     # a local clone; each work item gets its own git worktree
    # url: git@github.com:acme/payments-service.git   # or clone it fresh per work item
```

Then `npm run wf -- dev`. Each work item gets a workspace under `.wf/workspaces/<id>` on a branch
`factory/<id>`. Agents commit there; if the repository has a remote they can push to, the implement
agent opens a pull request with your `gh`/git credentials, otherwise the result is a local branch
whose diff you review in the UI. The factory never merges.

> **Agents run commands on your machine.** With the default settings Claude Code may edit files in
> the workspace and run shell commands without asking (`permissionMode: acceptEdits`, `Bash`
> allowed). The workspace is a separate worktree, but the shell is not sandboxed. Tighten
> `harness.claude.allowedTools` / `permissionMode` in `wf.config.yaml`, or run the worker in a
> container, before pointing it at anything you care about.

## How it works

| Concept | What it is |
| --- | --- |
| **Work item** | One request. Moves through `INTAKE → TRIAGE → SPEC → IMPLEMENT → REVIEW → HANDOFF → COMPLETE` (or `CANCELLED`). The foreman may skip stages. |
| **Run** | One agent's conversation on a work item. The foreman's run is the root; agents it dispatches are child runs that report back when they finish and keep their context for revisions. |
| **Foreman** | The agent that owns the work item and is the only one that talks to you. |
| **Human gates** | Questions, spec approvals and the final handoff appear on **Home → Waiting on you**. The work item waits until you respond. |
| **Automation** | A trigger (GitHub event, custom webhook, schedule, stage change) plus a prompt, routed to an agent. |
| **Scorer** | An LLM judge that classifies finished runs against a rubric you write. |
| **Benchmark** | A suite of fixed tasks run under several configurations (models, harnesses) to compare them before changing the factory. |
| **Self-improvement** | A built-in agent that investigates repeated scorer failures and proposes a fix, to the code or to the factory's own definition. |

Agents act on the factory through a small set of tools served over MCP: `run_agents`,
`send_message`, `ask_human`, `request_spec_approval`, `handoff`, `report_artifact`, `post_update`,
`update_work_item`, `complete_work_item`, `get_work_item`, `get_run`. The server appends a
description of these to every agent's instructions, so your `agent.md` only has to say *what* the
agent should do.

## Measure and improve

**Scorers** check finished runs against criteria you write ("did the agent run the tests before
reporting?"). A scorer names the agents it judges (or `scope_mode: task` for a work item's whole
run tree), its labels with scores, a passing score and a sample rate. Sampled runs are judged
automatically when they finish; any run can be judged on demand, which ignores the sample rate
and replaces the previous result. Create and edit scorers on the **Scorers** page or as
`scorers/<name>/scorer.md`.

**Benchmarks** compare configurations of one agent on the same fixed tasks. A suite
(`benchmarks/<slug>/suite.yaml`) names the agent — or `scope_mode: task` to enter through the
foreman like real work — and its tasks; each task has a prompt and **success criteria**, and can
pin repositories to a starting commit. Launching a run executes every task under every
configuration, `repetitionCount` times; each execution is a *trial* in its own throwaway
workspace. Finished trials are judged by the built-in **Correctness** scorer against the task's
success criteria (it sees the transcript and the diff of what the trial changed) and by every
factory scorer that applies to the agent. A trial that stops at a human gate is *blocked* and is
still scored on what it produced; failed and cancelled trials are not scored. Results give each
configuration an overall score (the unweighted mean of its scorer means), pass rates, cost and
duration, and — when at least two configurations are comparable — a recommendation. The launch
settings are frozen on the run, so editing the suite later does not change past results. Turn a
finished run into a task from the suite's **Add task** dialog.

**Self-improvement** closes the loop. Turn it on per scorer (`selfImprovement: true`). When an
agent accumulates 25 failing runs (`selfImprovement.failedRunThreshold` in `factory.yaml`), or its
oldest unreviewed failure is a week old, the platform-managed self-improvement agent (configure
its model and add guidance in `self-improvement/agent.md`) gets those runs with the judges'
reasoning and proposes one fix. **Run now** on the Self-improvement page starts it for any agent
with at least one unreviewed failure. A fix to application code arrives as a normal handoff; a fix
to the factory itself arrives as a **definition change**: every workspace has the definition
checked out at `./factory-definition`, and whatever an agent edits there is validated when its
turn ends and shown to you as a diff. Nothing is applied until you approve it.

## Definition files

```
factory.yaml                         name, repositories, agentDefaults
agents/<name>/agent.md               frontmatter (agentType, model|harness, runner, secrets, …) + instructions
agents/<name>/skills/<skill>/SKILL.md
automations/<name>/automation.md     frontmatter (agent, triggers) + starting prompt
runners/<name>.yaml                  setupCommands, platform
scorers/<name>/scorer.md             labels, passingScore, samplingRate, model + rubric
webhooks/<name>.yaml                 authMode, secretName, deliveryIdHeader
skills/<skill>/SKILL.md              skills shared by every agent
```

`wf validate <dir>` checks a definition; `wf dev` reloads it on every change and keeps the last
valid version running if an edit breaks it. The **Definition** page edits the same files.

What this server does with the format:

| Area | Status |
| --- | --- |
| Agents, roles, `spawnableBy`, skills, per-agent model/harness/runner/secrets/MCP servers | Supported |
| Harnesses | `claude` (Claude Code) and `mock`. The platform harness `oz` and `model: auto` map to the server default (`claude` / `claude-opus-5-5`); `codex` is rejected at run time |
| Automations | `github`, `webhook`, `schedule` and `factory` providers. Slack, Linear, Jira, Teams, GitLab and Azure DevOps triggers validate but never fire |
| Webhooks | `token`, `url_token` and `signature` (github, stripe, sentry, vercel, pagerduty, standard_webhooks) |
| Runners | `setupCommands` run once per workspace. `platform` / `instanceShape` are recorded for container workers and ignored by the local one |
| Scorers | Automatic sampling, manual dispatch, `agents` or `scope_mode: task`, `scorerDefaults.model`. The judge is a single model call rather than an agent run with its own runner, secrets and MCP servers |
| Benchmarks | Suites, tasks, starting commits, configurations, repetitions, Correctness plus applicable scorers, results and recommendations. No retries of failed trials, no generated narrative, no `referencePr` or `linearSeed` |
| Self-improvement | Per-scorer opt-in, threshold and age triggers, manual run, `self-improvement/agent.md`. Reviewer assignment (`reviewerType`) does not apply to a single-user server |
| Secrets | Read from the environment: `NAME` or `WF_SECRET_NAME` (a `.env` file is loaded) |
| `networkPolicy`, `credentialStrategy`, follow-up restrictions, cloud identity federation | Accepted, not enforced (reported as warnings) |
| Model routers | Not implemented |

## Fidelity to Warp Factories

The goal is to behave like Warp Factories. Behaviour is taken from Warp's published sources: the
[documentation](https://docs.warp.dev/factories/), the Platform API's
[OpenAPI spec](https://docs.warp.dev/openapi.json) and the
[JSON Schemas](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1) for definition files.
Where this project knowingly differs:

- **API shape.** Endpoint paths follow Warp's (`/factory/{uid}/runs`, `/factory/{uid}/scorers`,
  `/factory/{uid}/benchmarks/{suite}/runs/{run}`, `/factory/{uid}/runs/{run}/scorer_dispatch`, …),
  but bodies use this project's camelCase views, names instead of UIDs, and no pagination. It is
  not wire-compatible with Warp's SDKs.
- **Stages.** Work items add `INTAKE` and `HANDOFF` to Warp's `TRIAGE`, `SPEC`, `IMPLEMENT`,
  `REVIEW`, `COMPLETE`, `CANCELLED`.
- **Definition changes.** Warp tracks an agent's change to the definition as a branch or pull
  request on the definition repository. Here the agent edits `./factory-definition` in its
  workspace and the edit becomes a reviewable proposal; there is no definition repository.
- **Not published by Warp, so written here:** the self-improvement agent's instructions, the
  Correctness judge's prompt, and what "most efficient" means in benchmark recommendations
  (quality per dollar).
- **Local-only additions:** the `mock` harness, and `wf.config.yaml`.

## Getting work in

- **Web UI** — New request.
- **CLI** — `wf run <factory> "Fix the flaky retry test"`.
- **REST** — `POST /api/v1/factory/<uid>/runs` with `{"prompt": "…"}`; follow up with
  `POST /api/v1/agent/runs/<id>/followups`.
- **GitHub** — point a repository webhook at `POST /api/v1/integrations/github/webhook`
  (set `WF_GITHUB_WEBHOOK_SECRET`). Events are matched against automations with the documented
  filters (`repos`, `labels`, `base_branches`, `paths`, `skip_bots`, …). An event about an issue
  or pull request the factory is already working on continues that work item.
- **Custom webhooks** — `POST /api/v1/webhooks/<factory>/<name>` with a JSON body; automations
  filter on the payload.
- **Schedules** — `provider: schedule` triggers (five-field UTC cron, `@daily`, `@every 1h`).
- **Another coding agent** — add `http://localhost:4400/api/v1/mcp` as an MCP server to send work
  in and check on it (`list_factories`, `dispatch_work`, `get_work_item`, `send_followup`).

While developing automations, the **Automations → Send test event** form posts a synthetic event
without needing GitHub.

## Architecture, and running it in the cloud

```
            REST · SSE · webhooks · MCP
                       │
              ┌────────▼────────┐        claim / events / finish        ┌──────────────┐
              │  control plane  │◄──────────────────────────────────────│    worker    │
              │  src/core       │   (in-process locally, HTTP remotely) │  src/worker  │
              │  src/server     │                                       │              │
              └────────┬────────┘                                       │  workspace   │
                       │ Store                                          │  harness ────┼──► Claude Code
                 SQLite (local)                                         └──────────────┘
```

- The **control plane** owns state and decisions and never runs an agent. All persistence goes
  through the `Store` interface (`src/core/store.ts`); SQLite is the only implementation so far.
- A **worker** claims self-contained tasks, prepares a workspace, runs one agent turn on a
  **harness**, and reports back. `wf dev` runs one in-process; `wf worker --server <url>` runs one
  anywhere that can reach the server. A task carries everything the worker needs.
- Configuration is entirely `wf.config.yaml` and/or `WF_*` environment variables (`wf --help`).

What exists for a cloud deployment: the `Dockerfile` (one image; `serve` or `worker`), API-key
auth (`WF_API_KEY`), a separate worker token (`WF_WORKER_TOKEN`), and the HTTP worker protocol.

What is still to do before it is a real multi-tenant service: a Postgres `Store` (and turning the
engine's in-process lock into transactions, so more than one control-plane replica can run); a
container/Kubernetes workspace backend so each run is sandboxed (remote workers currently clone
repositories by URL and run agents directly on the worker host); user accounts and per-user Home;
and a GitHub App in place of a shared webhook secret. The Docker image has not been built or run
yet.

## Development

```bash
npm test              # unit tests + end-to-end runs through the mock harness
npm run typecheck
npm run dev           # API with reload (tsx watch) + Vite dev server
```

```
src/definition   definition schema, loader, validation
src/core         engine, store, agent tools, automation matching, scorers, metrics
src/worker       worker loop, workspaces, harnesses (claude, mock)
src/server       HTTP API, SSE, MCP endpoint, webhooks, startup
src/cli.ts       the `wf` command
web/             React dashboard
templates/       what `wf init` writes
examples/        demo factory used by `npm run dev`
```

Local state lives in `.wf/` (database, workspaces, sandbox repository); delete it to start over.
