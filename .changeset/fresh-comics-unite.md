---
'@mastra/factory': minor
---

Added an experimental workflow implementation of the Factory Work board. The intake, triage, planning, and build stages now have an equivalent expressed as a Mastra workflow, where each stage suspends while it waits on an agent run or a human release instead of holding the process open. A stage that is waiting now survives a restart, and any replica can resume it from the work item alone. This runs alongside the existing rules engine and is not yet enabled.
