---
triggers:
  - provider: jira
    event: agent_session_created
---
Someone assigned or mentioned the factory on a Jira work item. Read the work
item and the triggering instruction, restate the deliverable, and coordinate
implementation through to a pull request. Post progress and the final link as
a work-item comment so it stays visible.
