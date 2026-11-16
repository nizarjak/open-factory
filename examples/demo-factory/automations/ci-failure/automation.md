---
agent: foreman
triggers:
  - provider: webhook
    event: received
    filter:
      webhook_ids: [ci]
      payload:
        status: [failed]
        branch:
          not_in: [main]
---
A CI run failed on a branch. Find out why, and if the failure comes from a change this factory
delivered, have it fixed on the same branch. Otherwise summarise the cause for a person.
