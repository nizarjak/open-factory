---
agent: foreman
triggers:
  - provider: gitlab
    event: bot_mentioned
    filter:
      repos: [__GITLAB_REPOS__]
---
The factory was mentioned in a comment on a GitLab merge request or issue.
Read the thread that triggered this run and follow the standard pipeline for
what it asks. Reply on the thread: say what you understood and what happens
next, and report the result there when the work is done.
