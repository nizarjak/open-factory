---
name: tests-run
description: Did the implement agent run the relevant checks before reporting?
agents:
  - implement
labels:
  - value: tests_run
    description: The transcript shows a test or check command and its result.
    score: 1
  - value: tests_skipped
    description: The agent reported without running any check.
    score: 0
passingScore: 1
samplingRate: 100
selfImprovement: true
model: claude-haiku-5-5
---
Decide whether the agent ran the repository's relevant tests or checks before finishing. Count a
check only if the transcript shows both the command and its outcome. Return exactly one label.
