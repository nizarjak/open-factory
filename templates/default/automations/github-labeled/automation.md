---
triggers:
  - provider: github
    event: issue_labeled
    filter:
      repos: [__REPOS__]
      labels: ["__FACTORY_LABEL__"]
  - provider: github
    event: pull_request_labeled
    filter:
      repos: [__REPOS__]
      labels: ["__FACTORY_LABEL__"]
---
This factory's routing label was applied to a GitHub issue or pull request.
Treat it as the request: for an issue, decide the next stage it needs and take
it through to a hand-off; for a pull request, review it and report what you
find. Keep the acceptance criteria intact and bring unresolved product
questions to a person.
