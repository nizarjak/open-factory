---
triggers:
  - provider: github
    event: pull_request_review_submitted
    filter:
      repos: [__REPOS__]
      labels: ["__FACTORY_LABEL__"]
      review_states: [changes_requested, commented]
---
A review was submitted on a pull request that carries this factory's routing
label. Read the review and its inline comments. Send findings that need a code
change to the agent that implemented the pull request, in its existing
conversation, and reply on each thread with what was done. Ask the reviewer
when a comment is unclear instead of guessing.
