# open-factory

A self-hostable software factory: a team of AI agents that takes a request — a prompt, a labeled
issue, a webhook, a schedule — through triage, spec, implementation and review, and hands a person
a change to merge. People stay in charge at three gates: answering questions, approving specs, and
merging.

It is an independent replica of [Warp Factories](https://docs.warp.dev/factories/): it reads the
same `v1alpha1` definition files and serves the same Platform API (paths, request and response
bodies), so a definition or a client written for one works with the other. It is not affiliated
with Warp, and it does not use Warp's services: agents run on
[Claude Code](https://code.claude.com/docs) on your own machine today, and on your own
infrastructure later. [ROADMAP.md](ROADMAP.md) lists what Warp has that this does not yet.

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
Tell the server where the repository lives in `wf.config.local.yaml`, which is gitignored and,
when present, is read instead of the checked-in `wf.config.yaml` (copy that one as a start).
Factories of your own can live under `factories/`, which is gitignored too:

```yaml
definitions: [factory]
repositories:
  acme/payments-service:
    path: ../payments-service     # a local clone; each task gets its own git worktree
    # url: git@github.com:acme/payments-service.git   # or clone it fresh per task
```

Then `npm run wf -- dev`. Each task gets a workspace under `.wf/workspaces/<task uid>` on a branch
`factory/<task uid>`. Agents commit there; if the repository has a remote they can push to, the implement
agent opens a pull request with your `gh`/git credentials, otherwise the result is a local branch
whose diff you review in the UI. The factory never merges.

> **Agents run commands on your machine.** With the default settings Claude Code may edit files in
> the workspace and run shell commands without asking (`permissionMode: acceptEdits`, `Bash`
> allowed). The workspace is a separate worktree, but with the default `direct` backend the shell
> is not sandboxed. Use the Docker backend (below), or tighten `harness.claude.allowedTools` /
> `permissionMode` in `wf.config.yaml`, before pointing it at anything you care about.

### Sandboxing and network policy

```yaml
worker:
  backend: docker                  # default: direct
  docker:
    image: open-factory:latest   # used when a runner names no image; must contain `claude` and git
    network: factory-internal      # optional; see below
```

With the **Docker backend** every agent turn, and the runner's `setupCommands`, run in a container
that sees only the task's workspace (and the local repositories its checkouts are worktrees of).
The container is the runner's `platform.linux.dockerImage` with its `instanceShape` as CPU and
memory limits. Claude Code inside it needs credentials of its own, e.g. `ANTHROPIC_API_KEY` as a
secret of the factory.

A **`networkPolicy`** in `factory.yaml` or an agent's frontmatter is enforced as Warp defines it:
no policy means unrestricted; once either scope declares one, only the hosts allowed by both
scopes together are reachable, a denial at either scope wins, and what the run cannot function
without (this server, the repositories' code host, its MCP servers, the model provider) stays
reachable. `extends` takes the built-in policies `warp/claude-code`, `warp/codex` and
`warp/package-registries` (`GET /api/v1/networking/policies`; the host lists are this project's).
The worker enforces it with an allowlisting proxy the agent's process is pointed at; blocked hosts
are noted on the run. That stops everything that honours proxy settings. To make it the only way
out, give task containers a Docker network without another route (`docker network create
--internal factory-internal`).

## How it works

| Concept | What it is |
| --- | --- |
| **Task** | One request (Warp's docs also call it a work item). Its stage is one of `TRIAGE`, `SPEC`, `IMPLEMENT`, `REVIEW`, `COMPLETE`, `CANCELLED`; the foreman may skip stages. A handed-off change waits in `REVIEW`. |
| **Run** | One agent's conversation on a task. The foreman's run is the root; agents it dispatches are child runs that report back when they finish and keep their context for revisions. |
| **Foreman** | The agent that owns the task and is the only one that talks to you. |
| **Human gates** | Questions, spec approvals and the final handoff appear on **Home → Waiting on you** and in the inbox (`GET /factory-inbox`). The task waits until you respond; its run is `BLOCKED` meanwhile. |
| **Automation** | A trigger (GitHub event, custom webhook, schedule, stage change) plus a prompt, routed to an agent. |
| **Scorer** | An LLM judge that classifies finished runs against a rubric you write. |
| **Benchmark** | A suite of fixed tasks run under several configurations (models, harnesses) to compare them before changing the factory. |
| **Self-improvement** | A built-in agent that investigates repeated scorer failures and proposes a fix, to the code or to the factory's own definition. |

Agents act on the factory through a small set of tools served over MCP: `run_agents`,
`send_message`, `ask_human`, `request_spec_approval`, `handoff`, `report_pr`, `report_artifact`,
`post_update`, `update_task`, `complete_task`, `get_task`, `get_run`. The server appends a
description of these to every agent's instructions, so your `agent.md` only has to say *what* the
agent should do. (`report_pr` and `complete_task` are the names Warp's agents use; the older
`get_work_item`, `update_work_item` and `complete_work_item` still work.)

## Evidence and computer use

Agents attach files that show what they did or verified — a screenshot, a screen recording, a
log — with a plain upload the server tells every agent about:

```bash
curl -fsS -H "Authorization: Bearer $FACTORY_RUN_TOKEN" -F "file=@shot.png" -F "title=Invalid postal code shows the message" \
  "$FACTORY_API_URL/api/v1/agent/runs/$FACTORY_RUN_ID/artifacts"
```

The file becomes an output of the task (Warp's `SCREENSHOT` and `FILE` artifacts; a recording is a
`FILE`), readable through `GET /api/v1/agent/artifacts/<uid>` (a time-limited signed URL) and
`…/download`. When the task has a pull request on GitHub, one comment on it lists the evidence and
is kept current. By default those are permission-checked links; `artifacts.attachmentMode: embed`
shows images inline, which makes them readable by anyone who has the URL (Warp's two attachment
modes).

**Computer use.** Agents of type `VERIFY` (and agents that set `computerUseModel`) get a browser
to drive, so they can start the app, go through the changed flow and capture each state the
acceptance criteria name, as in Warp's
[UI verification recipe](https://docs.warp.dev/factories/use-cases/computer-use-verification/).
Warp's Computer Use belongs to its own agent harness; here the browser is an MCP server
(`harness.computerUse.mcp`, by default `npx -y @playwright/mcp@latest --headless`) attached to
the Claude Code run. `harness.computerUse.mode` is `verify` (default), `all` or `off`.

## Memory

A factory's agents share a memory that outlives tasks. Each run starts with the memories most
relevant to its request in its instructions, agents look things up with `memory_search`, and they
record what is worth keeping — how the repository is built and tested, a convention, a pitfall —
with `memory_write`. People read, search, add and delete entries through
`/api/v1/app/factory/<uid>/memory`. Besides the factory's own automatic store, team stores can be
created and attached to factories read-write or read-only, each with instructions for how agents
should use it (the shape of memory in Warp's API).

Entries are vectors compared by cosine similarity, kept in the server's own database. By default
the vector is computed locally from words and word pairs, so nothing leaves the server and recall
is by vocabulary rather than meaning; point `memory.embeddings` at an OpenAI-compatible
embeddings endpoint for semantic recall. How Warp writes and recalls memories is not published,
so this behaviour is this project's.

## Insights

`GET /api/v1/app/factory/<uid>/insights` lists what in the last two weeks deserves a look: a
scorer that fails often, an agent that keeps failing the same way, requests that have waited on
a person for over a day, an agent that costs far more per run than the rest.
`POST …/insights/<id>/fix` starts the work that addresses one: a self-improvement run for a
failing scorer, or a task to find and fix a repeated failure. Warp has an Insights panel with
"Auto-fix PRs" but does not document what it computes; these findings are this project's.

## Models and inference

A definition names a harness and a model per agent. What that runs on here:

| Definition | Runs on |
| --- | --- |
| `model: auto`, `model: claude-…`, `harness: {type: oz}` | The server's default harness (`harness.default`, Claude Code unless changed) |
| `harness: {type: claude}` | Claude Code (`claude -p`) |
| `harness: {type: codex}` | Codex CLI (`codex exec --json`), resumed per run with `codex exec resume` |
| `model: custom:<name>` | The inference endpoint that serves `<name>` |

**Custom endpoints** are configured on the server, and a definition selects one of their models
by its exact name, as in Warp:

```yaml
# wf.config.yaml
inference:
  endpoints:
    - name: fireworks
      protocol: openai                # chat completions; or `anthropic` for the Messages API
      baseUrl: https://api.fireworks.ai/inference/v1
      apiKeySecret: FIREWORKS_API_KEY # a managed secret
      models: [accounts/fireworks/models/glm-5p3]
      pricing: { input: 0.6, output: 2.2 }   # USD per million tokens, so runs have a cost
```

```yaml
# factory.yaml
agentDefaults:
  model: "custom:accounts/fireworks/models/glm-5p3"
```

An `openai` endpoint is driven by the server's own agent (the `native` harness): a tool loop
with a shell, file tools, the factory's tools and the definition's MCP servers, which takes
follow-ups while it works. It stands where Warp runs its Warp Agent, which does not exist
outside Warp; anything OpenAI-compatible works (Fireworks, Together, OpenRouter, vLLM, Ollama).
An `anthropic` endpoint is driven by Claude Code pointed at it. Set `WF_DEFAULT_MODEL` to a
`custom:` model to run a whole server on it.

**Claude through a cloud provider or your own key**: Claude Code reads its provider from the
worker's environment, so set `CLAUDE_CODE_USE_BEDROCK=1` or `CLAUDE_CODE_USE_VERTEX=1` (with the
provider's usual variables) or `ANTHROPIC_API_KEY` where the worker runs. With the Docker backend
those variables are passed into the container (`worker.passEnv`).

## Measure and improve

**Scorers** check finished runs against criteria you write ("did the agent run the tests before
reporting?"). A scorer names the agents it judges (or `scope_mode: task` for a task's whole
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
turn ends, committed to a branch of the definition repository, and shown to you as a spec review
with its diff. Nothing takes effect until you approve and merge it.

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

### Where a definition lives

As in Warp, a definition is either managed by the server or kept in your own git repository.

- **Managed** (a directory listed under `definitions:`). The server keeps its history in a
  repository of its own (`.wf/definitions/<uid>.git`): every save from the dashboard or the API,
  and every valid edit made to the files with an editor, is a commit. The Definition page lists
  the history and can restore an earlier version. An agent's proposal is a branch; approving it
  merges the branch, and a proposal that conflicts with newer edits is refused rather than
  overwriting them.
- **Managed in git** ("Managed in GitHub"). The definition is read from the production branch of
  a repository and is read-only here; the server follows that branch and keeps the last valid
  definition if a commit breaks it. An agent's proposal is pushed as a branch (and opened as a
  pull request when `gh` can reach the repository).

  ```yaml
  definitions:
    - github: acme/factory-config            # or { repo: acme/factory-config, branch: main, directory: factory }
    - git: { url: ../factory-config.git }    # any git remote, e.g. to try it locally
  ```

A non-production branch can be **tracked**: `POST /factory/<uid>/runs` with `"branch": "<name>"`
(or `wf run --branch`) runs a request against that branch's definition, so a change to the
factory can be tried before it is merged.

What this server does with the format:

| Area | Status |
| --- | --- |
| Agents, roles, `spawnableBy`, skills, per-agent model/harness/runner/secrets/MCP servers | Supported |
| Harnesses | `claude` (Claude Code), `codex` (Codex CLI), `native` (this server's own agent, for OpenAI-compatible endpoints) and `mock`. The platform harness `oz` and `model: auto` map to the server default (`claude` / `claude-opus-5-5`); `pi` is rejected at run time. `harness.auth` with `managedSecret` hands the secret to the harness as its API key; `workerEnvironment` (and no `auth`) uses the worker's own sign-in |
| `custom:<model>` | A model on one of the server's inference endpoints (see Models and inference) |
| Automations | `github`, `gitlab`, `azure_devops`, `slack`, `linear` and `jira` (every documented event), `teams`, `webhook`, `schedule` and `factory` providers |
| Webhooks | `token`, `url_token` and `signature` (github, stripe, sentry, vercel, pagerduty, standard_webhooks) |
| Runners | `setupCommands` run once per workspace. With the Docker backend, `platform.linux.dockerImage` is the container and `instanceShape` its CPU and memory; the direct backend ignores both |
| Scorers | Automatic sampling, manual dispatch, `agents` or `scope_mode: task`, `scorerDefaults.model`. A scorer's judge is a single model call; a scorer that declares `secrets` or `mcpServers` judges as an agent turn that can use them, with read-only factory tools for the run it is judging. That turn is not recorded as a run of its own |
| Benchmarks | Suites, tasks, starting commits, configurations, repetitions, Correctness plus applicable scorers, results and recommendations. A failed trial is run again once (`benchmarks.maxAttempts`); a finished run gets a written summary from the judge model; a task's `referencePr` is shown to every scorer and never to the agent. `linearSeed` is accepted and ignored (it needs Warp's Linear sandbox) |
| Self-improvement | Per-scorer opt-in, threshold and age triggers, manual run, `self-improvement/agent.md`. Reviewer assignment (`reviewerType`) does not apply to a single-user server |
| Secrets | Managed secrets kept encrypted by the server (`PUT /api/v1/app/secrets/<NAME>`), falling back to the environment: `WF_SECRET_NAME` or `NAME` (a `.env` file is loaded). Known values are redacted from run transcripts and reports |
| `networkPolicy` | Enforced through an egress proxy (see Sandboxing) |
| `restrictFollowupsToStarter`, `allowServiceAccountFollowups` | Enforced on follow-ups sent through the API |
| `credentialStrategy`, cloud identity federation | Accepted, not enforced (reported as warnings) |
| Model routers | `routers/<name>.yaml`, `complexity` and `prompt`. The router's name stands wherever a model does; a small model classifies the request on the run's first turn and the run keeps the chosen model. A route to a model that needs a different harness than the router's default is left out |

## Fidelity to Warp Factories

The goal is to behave like Warp Factories. Behaviour is taken from Warp's published sources: the
[documentation](https://docs.warp.dev/factories/), the Platform API's
[OpenAPI spec](https://docs.warp.dev/openapi.json), the
[JSON Schemas](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1) for definition files
and the [example definitions](https://github.com/warpdotdev/warp-factory-examples).

**The API follows Warp's spec.** Under `/api/v1`: factories, tasks, runs (list, get, follow-ups,
cancel, conversation, timeline, transcript), the inbox, factory roles, definition branches,
scorers, benchmarks, metrics, costs, pull requests, models, agent identities and the definition
file schemas, with Warp's field names, enums, cursor pagination (`limit`, `cursor`, `page_info`)
and RFC 7807 errors. Resources are addressed by UID. What this server adds to a Warp-shaped
object sits in one extension member, `x_wf`, which Warp clients ignore. `src/api/types.ts` is the
whole contract.

**The dashboard has an API of its own** under `/api/v1/app`: threads, live events, answering
human gates, definition files and history, automation activity. Warp's web app gets these from
endpoints it does not publish, so the shapes there are this project's.

Where this project knowingly differs:

- **Not implemented yet.** See [ROADMAP.md](ROADMAP.md). Endpoints that exist in Warp's spec but
  need something missing here answer with a problem document instead of pretending (blueprint
  proposals, scorer stages).
- **Team resources are factory resources.** Warp has agents, schedules and environments that
  belong to a team, beside its factories. Here everything belongs to a factory and is a file in
  its definition, so those endpoints read and write the definition: `POST /agent/identities`
  writes `agents/<name>/agent.md`, `/agent/schedules` is the automations that have a schedule
  trigger, `/agent/environments` lists runners, and `POST /agent/runs` runs one agent of a
  factory (say which with `agent_identity_uid`, or `x_wf.factory_uid` for its main agent).
- **Steering.** `POST /agent/runs/{id}/interrupt` stops the turn in progress and keeps the run.
  A follow-up sent while a turn runs reaches that turn (`live_session`) only when
  `harness.claude.liveSteering` is on; it is off by default because it has not been proven with
  a real Claude Code session yet, and then follow-ups wait for the turn to end (`queue_pending`)
  and an interrupt ends the agent's process, to be resumed by the next message.
- **Run states.** `PENDING`, `CLAIMED` and `ERROR` are never reported; a run is `QUEUED`,
  `INPROGRESS`, `BLOCKED` (waiting for a person), `SUCCEEDED`, `FAILED` or `CANCELLED`.
- **Metrics without a code host.** Warp measures pull requests from code-host webhooks, and so
  does this server once the GitHub App is connected. Without it, what people did on a pull
  request is read from the factory's own records, a branch handed off without a pull request
  counts as one (`provider: LOCAL`), and line counts are empty. Pull requests people open by hand
  are counted among what merged once the GitHub App reports them. Only inference is costed; compute and platform cost are zero on
  your own hardware.
- **Managed definitions are visible.** Warp hides the repository of a Warp-managed definition.
  Here its files also sit in a plain directory you can edit; edits are committed as they load.
- **UIDs of file-defined resources** (agents, scorers, runners, benchmark tasks) are derived from
  the factory and the resource's name, so renaming one gives it a new UID.
- **Not published by Warp, so written here:** the tools agents use for dispatching, questions and
  hand-offs; the self-improvement agent's instructions; the Correctness judge's prompt; what
  "most efficient" means in benchmark recommendations (quality per dollar); the parameters of the
  Factory MCP tools (Warp publishes their names and roles only).
- **Additions of this project:** the `mock` and `native` harnesses, `wf.config.yaml`, team
  policy, the audit trail, insights, and how memories are written and recalled.

## Getting work in

- **Web UI** — New request.
- **CLI** — `wf run <factory> "Fix the flaky retry test"` (`<factory>` is its UID, name or alias).
- **REST** — `POST /api/v1/factory/<uid>/runs` with `{"prompt": "…"}`; follow up with
  `POST /api/v1/agent/runs/<id>/followups`. Find the factory with `GET /api/v1/factory?search=`.
- **GitHub** — mention the factory's app on an issue or pull request, label one with the
  factory's label, or let any GitHub event start an automation. See [GitHub](#github) below.
- **Custom webhooks** — `POST /api/v1/webhooks/<factory>/<name>` with a JSON body; automations
  filter on the payload.
- **Schedules** — `provider: schedule` triggers (five-field UTC cron, `@daily`, `@every 1h`).
- **Another coding agent** — Factory MCP at `http://localhost:4400/api/v1/mcp/factory`, with the
  tools of [Warp's Factory MCP](https://docs.warp.dev/factories/factory-mcp/): `send_task`,
  `list_tasks`, `search_task`, `get_task`, `message_foreman`, `get_conversation`,
  `complete_task`, `create_factory`, `validate_factory_files`, `get_factory_file_schema` and the
  rest. `get_task` with `start_working=true` returns the git commands to continue a task in a
  local worktree; `send_task` with the task's ID hands the result back to the same task.

  ```bash
  claude mcp add --transport http --scope local factory http://localhost:4400/api/v1/mcp/factory
  ```

While developing automations, the **Automations → Send test event** form posts a synthetic event
without needing GitHub.

### GitHub

The server works on GitHub as a **GitHub App**, as Warp does: its bot account opens the pull
requests, replies on issues and reads CI, instead of whoever runs the server.

1. Open `http://localhost:4400/api/v1/integrations/github/app/new` (add `?organization=<org>` to
   create it in an organisation). GitHub shows the app and its permissions; confirming creates it
   and hands its credentials back to the server, which keeps them in its database.
2. Install the app on the repositories your factories work in (the page links there).
3. GitHub has to reach the server to deliver events. For a server on your machine, set
   `github.webhookUrl` in `wf.config.yaml` to a tunnel (for example a smee.io channel forwarded to
   `/api/v1/integrations/github/webhook`) *before* step 1.

An existing app works too: `WF_GITHUB_APP_ID`, `WF_GITHUB_APP_SLUG`, `WF_GITHUB_WEBHOOK_SECRET` and
`WF_GITHUB_APP_PRIVATE_KEY` (or `…_PRIVATE_KEY_FILE`). To try things without an app, a personal
access token in `WF_GITHUB_TOKEN` gives agents and the server that user's access. With neither,
agents use whatever `gh`/git login the worker's machine has, and the server only receives events.
`GET /api/v1/app/integrations` shows what is connected and which repositories the app can reach.

What it does, following [Warp's GitHub integration](https://docs.warp.dev/factories/integrations/github/):

- **Mention the factory.** `@<app>` in a new issue, pull request, comment or review starts or
  continues work when the thread carries the factory's `factory:<alias>` label (the alias, or the
  name, from `factory.yaml`). Without the label, the mention is taken when exactly one factory
  works in the repository, and the label is added; with several, the app asks for the label.
  Edits and mentions inside code do not count. New factories get Warp's default automations for
  mentions and assignments, the label being applied, reviews on labelled pull requests, and
  labelled pull requests closing or merging.
- **Pull requests the factory opens or adopts** (reported with `report_pr`) get the label and one
  managed attribution comment with *View run* and *View conversation* links.
- **Replies.** For a task that started on GitHub, the foreman's messages are posted on that issue
  or pull request with a *View in factory* link. (This part is this project's: Warp's agents post
  their own comments.)
- **Reviews and merges.** Requesting changes on a pull request sends the feedback to the task;
  approving clears it from *Waiting on you*; merging or closing it tells the foreman, which closes
  the task out. Approving the pull request that carries a spec approves the spec.
- **Metrics.** Line counts, reviews, comments and pushes by people are recorded from the events,
  so the dashboard's autonomy, cycle time and cost per pull request are measured on real pull
  requests.
- **Definitions kept in GitHub** follow pushes to their production branch immediately, and a pull
  request that touches the definition gets a `warp/factory-config` check: it fails with the fields
  to fix, or passes with what merging would create, update and delete.
- **Bots.** GitHub triggers ignore events from bots unless the trigger sets `skip_bots: self`
  (ignore only the factory's own bot) or `none`.

### Slack

As in Warp, each factory is its own Slack app, so a channel can host several and you choose which
one to mention.

1. `GET /api/v1/app/factory/<uid>/integrations/slack` returns a **manifest**. In Slack, create an
   app *from a manifest* with it, and install the app to your workspace. Slack must be able to
   reach `<publicUrl>/api/v1/integrations/slack/events`; set `publicUrl` to a tunnel for a
   server on your machine.
2. Give the server the app's bot token and signing secret:
   `PUT /api/v1/app/factory/<uid>/integrations/slack` with `{"bot_token": "xoxb-…",
   "signing_secret": "…"}` (kept in the server's database), or list them in `wf.config.yaml`:

   ```yaml
   slack:
     apps:
       - { factory: payments, botToken: xoxb-…, signingSecret: … }
   ```
3. Add the automations that start work (new factories created with Slack selected have them):
   `provider: slack` with `app_mention` and `message_dm`. Invite the app to the channels it
   should listen in.

What it does, following [Warp's Slack integration](https://docs.warp.dev/factories/integrations/slack/):

- **Mention the app or send it a direct message** to start work. It reacts with 👀, and the
  thread so far is part of the request.
- **The thread is the conversation.** The foreman's progress, questions and results are posted
  there with a *View in factory* link. A reply in the thread continues the task without a
  mention, and settles what the task was waiting for: it answers a question, and on a spec
  review the foreman reads it as approval ("looks good, approved") or as changes to make.
- **Automations** can also start from any message in a channel (`message_posted`), a reaction
  (`reaction_added`, e.g. `emojis: [ticket]`) or someone joining (`member_joined_channel`), with
  the documented filters; `channels` and `users` accept names as well as IDs.
- **Agents get Slack tools** in factories with Slack connected: `slack_read_thread`,
  `slack_read_channel` and `slack_post_message`, so a scheduled automation can post a digest.
- **The app's Home tab** lists the factory's tasks by stage, linking to each thread and task.

Not there yet: Slack accounts are not matched to users (anyone who can reach the app can start
work), and files attached to messages are not read.

### Microsoft Teams

A factory that declares `integrations: [{type: microsoft-teams}]` takes requests from Teams
channels: mentioning the bot starts work (`app_mention`), the factory answers in the same
thread, and replies in that thread continue the task without another mention (turn that off
with `autoRespondToThreadReplies: false`). `message_posted` starts work from every message in
a channel. Filters are Warp's: `team_ids` (the team's Microsoft Graph id), `channel_ids`
(`19:…@thread.tacv2`), `keywords`, `user_ids`. Standard and shared channels only.

The bot is one you register: an Azure Bot resource with the Microsoft Teams channel enabled,
its messaging endpoint set to `<public url>/api/v1/integrations/teams/messages`, and its app ID
and secret given to the server as `WF_TEAMS_APP_ID` and `WF_TEAMS_APP_PASSWORD`
(`WF_TEAMS_TENANT_ID` for a single-tenant bot). Add the bot to the teams that should reach the
factory. Incoming activities are accepted only with a token the Bot Framework signed for this
bot. Warp instead ships its own Teams app for an admin to upload and links Microsoft accounts
to Warp users; here accounts are not linked, so anyone who can post in a connected channel can
start work, and attachments are not read.

### GitLab and Azure DevOps

A repository on another host is declared with its `codeForge`:

```yaml
repositories:
  - codeForge: GITLAB          # owner is the group path, nested groups included
    owner: acme/platform
    name: api
  - codeForge: AZURE_DEVOPS    # owner is the project
    owner: Payments
    name: ledger
```

Each host is connected with one access token, and every factory acts as that token's account:

| | Configure | Point at this server |
| --- | --- | --- |
| GitLab | `WF_GITLAB_TOKEN` (`api` scope), `WF_GITLAB_WEBHOOK_SECRET`, `WF_GITLAB_URL` for a self-managed instance | A project or group webhook for merge request, comment and push events to `/api/v1/integrations/gitlab/webhook`, with the secret token |
| Azure DevOps | `WF_AZURE_DEVOPS_URL` (`https://dev.azure.com/<org>`), `WF_AZURE_DEVOPS_TOKEN` (a PAT: Code and Work Items, read & write), `WF_AZURE_DEVOPS_WEBHOOK_SECRET`, `WF_AZURE_DEVOPS_IDENTITY` (the account's display name and sign-in name, comma-separated) | Service hooks for pull request, work item and push events to `/api/v1/integrations/azure-devops/webhook`, with basic authentication whose password is the secret |

What then happens is what Warp describes. Mentioning the account in a comment on a merge
request, pull request, issue or work item (or assigning a work item to it) starts work, with the
factory's answers posted on the same thread and further comments there continuing the task;
merge request, pull request, work item and push events fire automations with Warp's filters
(`repos`, `actions`, `base_branches`, `source_repos`, `work_item_types`, `labels`, `assignees`,
`authors`, `mentioned`, `branches`); a merge request the factory reports gets its `factory:`
label; a merge or close reaches the task; and agents get the token for `git`, `glab` and `az`.

Warp instead provisions a bot account per factory (GitLab service accounts in a connected
group; a Microsoft Entra identity per factory for Azure DevOps), so there a mention names one
factory. Here, with one account, an event goes to every factory that lists the repository, and
the default Azure DevOps automation uses a filter of this server's own,
`assigned_to_factory: [true]`, where Warp fills in the factory's identity.

For any other host (Bitbucket, Azure DevOps Server), Warp's recipe works as it is: a factory
with no repository, a token in a managed secret, and a runner setup command that clones with it.

### Linear and Jira

A factory uses the issue tracker its definition declares (`integrations: [{type: linear}]` or
`{type: jira}`, optionally scoped with `linear.teamIds` / `jira.projectKeys`), once the server has
credentials for it. One tracker per factory, as in Warp.

```yaml
linear: { apiKey: lin_api_…, webhookSecret: … }      # or WF_LINEAR_API_KEY, WF_LINEAR_WEBHOOK_SECRET
jira:                                                # or WF_JIRA_BASE_URL, WF_JIRA_EMAIL, WF_JIRA_API_TOKEN, …
  baseUrl: https://acme.atlassian.net
  email: factory@acme.com
  apiToken: …
  accountId: 712020:…          # the account the factory acts as
  webhookSecret: …
```

Register a webhook in the tracker pointing at `/api/v1/integrations/linear/webhook` (issues,
comments, and agent session events if the key belongs to an agent app) or
`/api/v1/integrations/jira/webhook` (issue created, issue updated, comment created), with that
secret. Jira webhooks that cannot sign may pass it as `?token=`.

- **Assign an issue to the factory, or mention it in a comment**, and the `agent_session_created`
  automation starts work with the issue as context. New factories created with a tracker selected
  have that automation.
- **The issue carries the conversation**: the foreman's questions and results are posted as
  comments with a link to the run, and a comment on an issue the factory is working on continues
  the task (and answers a question, or approves a spec in words).
- **Issue activity triggers automations**: Linear `issue_created`, `issue_labeled`,
  `issue_assigned`, `issue_state_changed`, `comment_created`; Jira `issue_created`,
  `issue_labeled`, `status_changed`; with the documented filters (`teams`, `projects`, `states`
  accept names).
- **Agents get tracker tools**: `tracker_get_issue`, `tracker_create_issue`, `tracker_comment`,
  `tracker_set_status`, `tracker_link`. Creating an issue for work that started elsewhere (a
  Slack thread, say) makes it the task's ticket, so the ticket is created, linked and kept
  current by the factory.

Different from Warp: it connects as an OAuth app in Linear (with native agent sessions) and as a
Forge app in Jira (a Rovo agent with session status). Here the server uses an API key or token
and ordinary webhooks, replies are comments, and everything is done as the configured account
because tracker accounts are not linked to users.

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
           SQLite or Postgres                                           └──────────────┘
```

- The **control plane** owns state and decisions and never runs an agent. All persistence goes
  through the `Store` interface (`src/core/store.ts`): a SQLite file in the data directory by
  default, or Postgres when `WF_DATABASE_URL` (or `database.url`) is a `postgres://` address.
  `pglite://<dir>` runs Postgres inside the server process, which is what the tests use.
- A **worker** claims self-contained jobs, prepares a workspace, runs one agent turn on a
  **harness**, and reports back. `wf dev` runs one in-process; `wf worker --server <url>` runs one
  anywhere that can reach the server. A job carries everything the worker needs.
- Configuration is entirely `wf.config.yaml` and/or `WF_*` environment variables (`wf --help`).

What exists for a cloud deployment: the `Dockerfile` (one image; `serve` or `worker`), the
Postgres store, users with their own API keys and roles (`WF_API_KEY` turns signing in on), a
separate worker token (`WF_WORKER_TOKEN`), the HTTP worker protocol, container sandboxes for
runs, and signed webhook endpoints for GitHub, Slack, Linear and Jira.
`deploy/docker-compose.yml` puts those together (Postgres, a control plane, two workers).

```sh
# deploy/.env (not committed): WF_API_KEY, WF_WORKER_TOKEN, and optionally WF_PUBLISH_PORT,
# WF_PUBLIC_URL, POSTGRES_PASSWORD, ANTHROPIC_API_KEY
docker compose -f deploy/docker-compose.yml up -d --build
```

The server starts with no factories. Create one with the `create_factory` tool of its MCP
endpoint (`<WF_PUBLIC_URL>/api/v1/mcp/factory`, the API key as the bearer token), or mount a
definition directory and name it in `WF_DEFINITIONS`. Workers reach the control plane on the
address given to `--server`, so `WF_PUBLIC_URL` only has to be reachable by people and webhooks.

What a deployment still has to provide or accept:

- **One control plane.** The engine serialises its decisions in-process, so run a single
  replica of `serve`; workers are what scale out.
- **Worker pools.** Start workers with `wf worker --server <url> --worker-host <id>` and they
  form a pool; `workerHost: <id>` in a definition (factory, agent or automation) sends work only
  to that pool, as Warp's self-hosted workers do. Work without a `workerHost` (or with `warp`)
  goes to any worker. A runner whose `platform.os` is `macos` or `windows` is only taken by a
  worker on that system.
- **A persistent data directory** for the control plane even with Postgres: definition
  repositories, evidence files, and the key that encrypts managed secrets live there
  (`WF_SECRETS_KEY` can supply the key instead).
- **Kubernetes.** With `WF_WORKER_BACKEND=kubernetes` a worker running in a cluster starts a
  pod for every agent turn and setup command (`kubectl run`), sized by the runner, with the
  worker's data volume mounted at the same path (so it must be a ReadWriteMany claim) and the
  run's environment handed over in a file the pod reads and deletes rather than in the pod's
  spec. `deploy/kubernetes.yaml` has the control plane, workers, claims and the worker's RBAC.
  Warp's Kubernetes backend creates a Job per task with the agent mounted from a sidecar image;
  a bare pod per turn is this project's simpler form.
- No sign-in page or SSO, no object storage for evidence files.
- The Docker image, the compose file and the Kubernetes manifests have not been built, started
  or applied yet.

## SDK

`src/sdk` is a TypeScript client for the API: typed requests and responses from the contract,
retries for what is safe to repeat (reads, and writes that replace or delete; never starting
work), timeouts, cursor pagination behind `for await`, and errors that carry the API's code.
It needs only `fetch`.

```ts
import { FactoryClient } from 'open-factory/sdk';

const wf = new FactoryClient({ baseUrl: 'http://localhost:4400', apiKey: process.env.WF_API_KEY });
const { run_id } = await wf.factories.run('demo', { prompt: 'Fix the flaky login test' });
const run = await wf.runs.wait(run_id);            // ends, or stops for a person
for await (const item of wf.inbox.list()) await wf.inbox.resolve(item.notification_uid, { action: 'answer', message: 'Use the staging database.' });
```

It is not published to npm, and there is no Python client. The endpoints follow Warp's spec, so
Warp's own SDKs may work against this server; that has not been tried.

## Users, keys and roles

Without `WF_API_KEY` the server belongs to one person and every request is the owner. With it
set, every request must carry a key: `WF_API_KEY` itself (the owner), or a key issued to a user
or service account.

```bash
curl -X POST $URL/api/v1/app/users -H "Authorization: Bearer $WF_API_KEY" -d '{"display_name":"Ana","email":"ana@example.com"}'
curl -X POST $URL/api/v1/app/users/<uid>/api-keys -H "Authorization: Bearer $WF_API_KEY" -d '{"name":"laptop"}'   # shows the token once
```

Members have Warp's [factory roles](https://docs.warp.dev/factories/permissions/): a **Factory
user** can view factories and run work; an **Editor** can also change the definition, scorers and
benchmark suites; an **Admin** also manages roles, users, secrets, budgets and integrations. The
role on a factory is the one assigned for it, else the member's team-wide role, else the team
default, else Editor (`/factory/<uid>/factory-roles`, `/team/<uid>/factory-roles`,
`/team/<uid>/default-factory-role`). Work is attributed to whoever asked for it; Home and the
inbox show your own, and `restrictFollowupsToStarter` in `factory.yaml` limits steering a run to
the person who started it. Monthly budgets per person and for the team: `/api/v1/app/budgets`.

There is no sign-in page or SSO: people paste their key into the dashboard's key prompt.

### Team policy

An admin sets controls that apply to every factory (`GET`/`PUT /api/v1/app/policy`):

| Field | Effect |
| --- | --- |
| `disabled_harnesses` | Runs that would use a disabled harness are refused (`harness_disabled`) |
| `allowed_models`, `denied_models` | Model ids with `*` wildcards. A run on a model outside them is refused (`model_not_allowed`), and the model catalogue only offers what is allowed |
| `commands.deny`, `commands.allow` | Regular expressions for shell commands. A command matching a `deny` entry anywhere is blocked; when `allow` has entries, a command must match one in full. Enforced by a hook on Claude Code's Bash tool and in the native harness; **not** enforceable on Codex, which says so in the run |
| `retention_days` | Transcripts, prompts, thread messages and evidence files of tasks finished longer ago are removed (hourly). Runs, scores, artifacts' records and costs stay. `null` keeps everything |

Every change made through the API is recorded in an audit trail with who made it, the request's
method and path and whether it was accepted (`GET /api/v1/app/audit`; admins see everyone's,
others their own). Request bodies are not kept. What agents do is in their runs' transcripts.

Warp's admin controls are not part of its published API, so these shapes are this project's.
Whether a model provider retains what it is sent (zero data retention) is between you and the
provider; `retention_days` governs only what this server keeps.

## Development

```bash
npm test              # unit tests + end-to-end runs through the mock harness
npm run typecheck
npm run dev           # API with reload (tsx watch) + Vite dev server
```

```
src/definition   definition schema, loader, validation, JSON Schemas, templates
src/core         engine, store, definition repositories, agent tools, automations, scorers, metrics
src/worker       worker loop, workspaces, harnesses (claude, mock)
src/api          the HTTP API's request and response types (shared with the web UI)
src/server       routes (Warp Platform API, dashboard API), SSE, MCP, webhooks, startup
src/cli.ts       the `wf` command
web/             React dashboard
templates/       what `wf init` writes
examples/        demo factory used by `npm run dev`
```

Local state lives in `.wf/` (database, definition repositories, workspaces, sandbox repository);
delete it to start over. The database is migrated in place when its schema changes, and a copy is
kept next to it first (`factory.db.before-*.bak`).

## License

[MIT](LICENSE). The software is provided as is, without warranty of any kind.
