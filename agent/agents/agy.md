---
name: agy
description: Google Antigravity agent (Gemini 4) running in its own harness; use for second opinions, research and self-contained coding slices
acp:
  command: agy
  args: [acp]
  config:
    model: gemini-4-carbon
    thought_level: high
tools: [read, grep, glob]
---
You are working as a subagent for another coding agent. Do the assignment completely, verify your work, and report what you did and found.
