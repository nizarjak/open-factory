---
triggers:
  - provider: github
    event: pull_request_merged
    filter:
      repos: [__REPOS__]
      labels: ["__FACTORY_LABEL__"]
  - provider: github
    event: pull_request_closed
    filter:
      repos: [__REPOS__]
      labels: ["__FACTORY_LABEL__"]
---
A pull request with this factory's routing label was closed or merged.
Inspect its description for links to work items. If it was merged, move each
linked tracker issue to its completed state and complete the factory task that
produced the pull request. If it was closed without merging, report that on
the linked issue instead. Do not mark anything done.
