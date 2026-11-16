---
enabled: false
displayName: Weekly dependency audit
agent: foreman
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      name: monday-morning
      cron: "0 8 * * 1"
---
Audit the repository's dependencies for known vulnerabilities and outdated major versions. Open
one change per fix that is safe to make, and list the rest for a person to decide.
