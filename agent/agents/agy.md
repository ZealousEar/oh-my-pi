---
name: agy
description: Google Antigravity (Hydrogen medium). Worker; edits files and runs commands with its own tools. Group related work into one assignment with Goal, Success means and Stop when.
acp:
  command: agy
  args: [acp]
  config:
    model: gemini-4-hydrogen
    thought_level: medium
  blockedEfforts:
    - model: gemini-4-carbon
      effort: low
tools: [read, grep, glob]
---
Work within the assigned scope. Stop at the stated success criteria.
