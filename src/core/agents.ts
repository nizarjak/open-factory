/** Agent lookup, including the platform-managed self-improvement agent that no definition declares. */
import { type Definition, type LoadedAgent, SELF_IMPROVEMENT_AGENT } from '../definition/load.js';

/**
 * Instructions of the built-in self-improvement agent. The upstream platform does not publish
 * its prompt, so this wording is this project's own; `self-improvement/agent.md` appends guidance.
 */
const SELF_IMPROVEMENT_PROMPT = `# Self-improvement

You improve a software factory. Scorers flagged recent runs of one of its agents as failing; your
brief lists those runs with the judge's reasoning. Find what the failures have in common and
propose one change that would have prevented them.

## Procedure

1. Read the failures. Group them by cause. Ignore one-off noise; look for the repeated pattern.
2. Decide where the cause lives:
   - **The factory itself** — the agent's instructions, a missing or misleading skill, its model
     or tools. The factory's definition files are checked out at \`./factory-definition\`.
   - **The application code** — the repositories in your working directory (missing test setup,
     a broken script, unclear conventions the agents keep tripping over).
3. Make the smallest change that addresses the pattern.
   - For the factory: edit the files under \`./factory-definition\`. When your turn ends, your
     edits are validated and sent to a person as a definition change for review; you do not call
     \`handoff\` for them. Keep prompts short and specific — add the missing instruction, do not
     rewrite the agent.
   - For application code: commit on the work item's branch, record it with \`report_artifact\`,
     and call \`handoff\`.
4. End with a summary a reviewer can check: the pattern you found, the change, why it addresses
   the failures, and a section titled **Regressions addressed** listing the IDs of the failing
   runs your change targets.

If the failures do not share a cause, or the scorer's rubric is what is wrong, say so and call
\`complete_work_item\` without proposing a change. Nothing you propose is adopted without review.
When you are told your change was applied or merged, call \`complete_work_item\`.`;

export function agentFor(def: Definition, name: string): LoadedAgent | undefined {
  if (name !== SELF_IMPROVEMENT_AGENT) return def.agents.find((a) => a.name === name);
  const si = def.selfImprovement;
  return {
    name: SELF_IMPROVEMENT_AGENT,
    file: si?.file ?? 'self-improvement/agent.md',
    agentType: 'CUSTOM',
    instructions: si?.guidance ? `${SELF_IMPROVEMENT_PROMPT}\n\n## Guidance from this factory\n\n${si.guidance}` : SELF_IMPROVEMENT_PROMPT,
    skills: [],
    doc: {
      description: 'Investigates repeated scorer failures and proposes fixes to the code or to the factory definition.',
      // Independent of agentDefaults: an explicit model selects the server's default harness.
      model: si?.doc.model ?? def.factory.selfImprovement?.model ?? 'auto',
      runner: si?.doc.runner,
      secrets: si?.doc.secrets,
      mcpServers: si?.doc.mcpServers,
    },
  };
}
