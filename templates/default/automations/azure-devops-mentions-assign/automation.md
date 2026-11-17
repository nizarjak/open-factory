---
agent: foreman
triggers:
  - provider: azure_devops
    event: pull_request_mentioned
    filter:
      repos: [__AZURE_REPOS__]
  - provider: azure_devops
    event: work_item_mentioned
  - provider: azure_devops
    event: work_item_assigned
    filter:
      assigned_to_factory: [true]
---
The factory was mentioned on an Azure DevOps pull request or work item, or a
work item was assigned to it. Read what triggered this run and follow the
standard pipeline for what it asks. Reply where the request was made: say
what you understood and what happens next, and report the result there when
the work is done.
