---
enabled: true
agent: foreman
triggers:
  - provider: github
    event: issue_labeled
    filter:
      repos: [demo/sandbox]
      labels: [factory-ready]
---
An issue was labeled as ready for the factory. Treat the issue as the request: decide the next
stage it needs and take it through to a handoff. Keep the issue's acceptance criteria intact and
bring unresolved product questions to a person.
