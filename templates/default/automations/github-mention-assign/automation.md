---
triggers:
  - provider: github
    event: issue_mentioned
    filter:
      repos: [__REPOS__]
      mentioned: [__HANDLES__]
      labels: ["__FACTORY_LABEL__"]
  - provider: github
    event: pull_request_mentioned
    filter:
      repos: [__REPOS__]
      mentioned: [__HANDLES__]
      labels: ["__FACTORY_LABEL__"]
  - provider: github
    event: issue_assigned
    filter:
      repos: [__REPOS__]
      assignees: [__HANDLES__]
      labels: ["__FACTORY_LABEL__"]
  - provider: github
    event: pull_request_assigned
    filter:
      repos: [__REPOS__]
      assignees: [__HANDLES__]
      labels: ["__FACTORY_LABEL__"]
---
The factory was mentioned on or assigned to a GitHub issue or pull request
that carries this factory's routing label. Read the thread that triggered
this run, check that the request is for this factory, and follow the standard
lifecycle. Pull request mentions usually ask you to address review comments.
Dispatch implementation on the existing branch rather than opening new work.
