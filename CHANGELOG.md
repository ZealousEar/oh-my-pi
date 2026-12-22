# Profile layer changelog

Dated configuration decisions for the fork channels (`ompd` = profile daily-fork, `ompdev` = dev-fork) and for `agent/models.yml`, which all three profiles (stock, daily-fork, dev-fork) share through symlinks. Each entry records what changed and where, the owner decision, the evidence and the backups. Newest first.

`~/.omp/profiles/<profile>/agent/config.yml` is not in git: `launchers/install.sh` seeds it from `launchers/profile-seed/config.yml` only when it is missing. Entries therefore record its values. `fork-release` and `install.sh` never rewrite a profile `config.yml`, `models.yml` or `config/fork-overlay.yml`. The `launchers/fork/must-keep.json` probes make `fork-check` and `fork-release` fail when a new ompd stops honouring a setting listed there.

## 2026-12-22: skill installs ask first

Owner decision (2026-12-22): back the `skill-installs` rule with a check. New extension `agent/extensions/skill-install-guard.ts` asks before a `bash` or `eval` call runs a known skill or plugin installer, and blocks it when nobody can answer (subagents, `-p`). Claude Code runs the same file as a `PreToolUse` hook. Codex runs it with `--deny`, because its hooks cannot ask, and OpenCode imports it from a global plugin that turns the command into a permission prompt. `launchers/install.sh` links it into stock too. It does not catch installers started from a script, or files copied into a skills folder.

## 2026-12-22: third-party skills need approval

Owner decision (2026-12-22): agents read a third-party skill first and install it only after the owner approves the exact source. New rule `agent/rules/skill-installs.md`, always applied; `launchers/install.sh` links it into stock too. Reason: JFrog's LeaderboardCoup report on fake top-ranked skills on skills.sh.

## 2026-12-22: "show me" a file means Finder

Owner decision (2026-12-22): "show me" a file on the Mac means reveal it in Finder; PDFs open in a viewer, and code or text files are not opened unless asked. New rule `agent/rules/show-files.md`, always applied.

## 2026-12-22: usage data stays off public GitHub

Owner decision (2026-12-22): the public gate in `bin/code-sweep` blocks the folders `2026-09-token-economics/` and `ompd-usage-research/`. The public fork gets a clean `ompd/<ver>` branch instead of `fork/stack-<ver>` (`launchers/fork/STACK.md`).

## 2026-12-22: gitleaks skips what upstream already published

Owner decision (2026-12-22, first noted 2026-12-21): in `bin/code-sweep`, commits contained in release tags live on the public parent repo of a GitHub fork now skip gitleaks as well as the public-only checks. Its 6 hits on v19.8.7 were all in upstream's released commits and blocked every fork push. The fork's own commits are always scanned, the 50 MB limit and secret-looking paths still cover the whole range, and private pushes are scanned in full. `agent/rules/github.md` says the same. This replaces the gitleaks part of the 2026-12-21 entry below.

## 2026-12-22: evidence before recommendations

Owner decision (2026-12-22): agents recommend a method, workflow or architecture only with evidence the owner can check, and otherwise call it judgement and offer the smallest test. New rule `agent/rules/evidence-first.md`, always applied, subagents included. Routine code edits are exempt.

## 2026-12-21: the public gate exempts what upstream already published

Owner decision (2026-12-21): upstream now tracks `.omp/robo` and `.omp/skills`, so the public gate blocked every fork stack from v19.8.7 on. In `bin/code-sweep`, commits contained in release tags live on the public parent repo of a GitHub fork skip the public-only checks (blocked paths, 10 MB blobs, local paths). GitHub must confirm the parent and its visibility; otherwise nothing is exempt. gitleaks, the 50 MB limit and secret-looking paths still cover the whole range, and private repos are gated as before. The preview states how many commits are exempt.

## 2026-12-21: Bun 1.5.0 for fork builds

Owner decision (2026-12-21): `launchers/fork/fork.conf` `BUN` moves from 1.4.4 to 1.5.0 (`~/.omp/toolchains/bun-1.5.0`, zip checked against the release's `SHASUMS256.txt`). Upstream v19.8.7 pins 1.5.0 for CI in `.bun-version` and dropped the suppressions on JavaScript text imports, so `bun check` 1.4.4 reports 8 false errors. `ompdev` stays on 1.4.4: upstream's floor is still `>=1.4.4`.

## 2026-12-21: agy agents are labelled as what they are; checkers lose their edit tools

Owner decision (2026-12-21): `agy` and `agy-neon` are described as workers that edit files. `agy-carbon` and `agy-carbon-med` start agy with `--agent omp-checker` (`launchers/agy/omp-checker.md`, linked into `~/.gemini/config/agents` by `launchers/agy/policy.py --install`), which has `read_file`, `run_command`, `manage_task` and `search_web` only. omp lends them no tools, because that agent has no MCP tool to reach them. Shell writes are still forbidden by instruction only.

Evidence (agy 1.6.1): the ACP `plan` mode ran no commands at all, and `--sandbox` still allowed workspace edits, so neither suits a checker. `call_mcp_tool` in the agent's `tools` list makes agy fail to start the turn.

Owner decision (2026-12-21): `task.isolation.enabled: true` in the daily-fork profile `config.yml`, so any subagent can be spawned with `isolated: true`. Nothing runs isolated unless the spawn asks for it. Merge stays `patch`, apply stays on.

## 2026-12-19: `/ompd-update` checks backup and publication instead of pushing

Owner decision (2026-12-19): the release confirmation in `/ompd-update` step 6 no longer implies a push. Step 8 used to push `fork/stack-<ver>` straight to `fork`, tag and force-push `main`, and push the layer; it now checks `fork/stack-<ver>` (local `rev-parse` against live `ls-remote --exit-code`) on `fork`, `backup` and each private backup remote, and `profile/daily-fork` on `origin` and each private backup remote of the layer, and reports each ref × remote as verified, mismatched, missing or unknown. For the fork ref only, `merge-base --is-ancestor` checks whether the local and remote tips include the installed `sourceCommit`. Exit 0 means yes, 1 means no, and anything else is unknown. It runs even when ompd is already current. GitHub pushes happen only on explicit request through `bin/code-sweep push`, with the public preview and a per-repo, per-branch confirmation. Rule: `agent/rules/github.md` § 2.

Later the same day (owner decision): private backup remotes are fed by a job outside this layer, not by hand. Step 8 never waits for that job or pushes to those remotes, and the live `ls-remote` check stays the only proof of a backup.

Owner decision (2026-12-20): machine-specific setup stays out of this public layer. Step 8 and `agent/rules/github.md` no longer name a private backup remote or its job; the owner's private rules do.

## 2026-12-19: capped ad-hoc gitleaks scans

Owner decision (2026-12-19), after an agent's `gitleaks dir` over the 7.2 GB CareerMode tree held ~810% CPU until its 300 s timeout: when agents run gitleaks themselves, they prefix it with `GOMAXPROCS=2` and scan only the outgoing range (`gitleaks git --log-opts "<ref> --not --remotes"`), or the staged changes before a commit (`--pre-commit --staged`). `gitleaks dir` on repos, working trees and home/vault folders is forbidden. The `code-sweep` gate keeps scanning the outgoing range and now runs gitleaks with `GOMAXPROCS=2` too (`GITLEAKS_ENV` in `bin/code-sweep`). Rule: `agent/rules/github.md` § 2 "Running gitleaks yourself".

## 2026-11-27: retired the 04:20 auto-push job

Owner decision (Option A, 2026-11-27): `ai.omp.profile-layer-sync` is unloaded and its LaunchAgent plist removed, because it ran `git add -A`, then commit and push to the PUBLIC `ZealousEar/oh-my-pi` without the public gate. `launchers/install.sh` now removes the job instead of installing it. `omp-channels` no longer counts the unloaded job as a failure and flags it if it is loaded again. Pushes now go through `bin/code-sweep push --allow-public --yes` after a PUBLIC PUSH PREVIEW.

## 2026-11-27: unpushed-work sweep, commit status, GitHub rule

Owner decisions (2026-11-27, after two "commit everything" requests left CareerMode `main` 2 commits ahead of origin):

- Commits never auto-push. Every commit report states `PUSHED` or `LOCAL ONLY: N commits …`. Pushing happens only on explicit request ("push to gh") and only through `bin/code-sweep push --yes`.
- Push gate: gitleaks over the full outgoing range, measured against remote branches and peeled remote tags; it fails closed. No blobs over 50 MB, no secret-looking paths.
- Sweep `--apply` pushes private repos only (`--include-public` opts in). Diverged refs go to `rescue/<checkout>/<branch>`. Detached worktree HEADs get `wt/<name>`. Dirty trees are reported only. Repos without a remote get a private repo only via `--create-remote PATH --apply --yes`.
- Worktree hygiene is a rule (`git worktree add -b wt/<name>`), with no code change.
- All GitHub-facing writing goes to the `pr-writing` agent on the `@pr-writing` role. PRs keep the strict template. READMEs, issues, release notes and repo docs use the style rules with per-kind shapes.

| What | Where |
|---|---|
| Rule: commit status, push gate, worktree branches, pr-writing delegation (stock, daily-fork, dev-fork) | `agent/rules/github.md` |
| PR vs document procedures | `agent/agents/pr-writing.md` |
| Sweep / gated push; reports in `~/.local/state/code-sweep/` (kept outside this public layer) | `bin/code-sweep` |
| Daily 18:30 dry-run + notification, never pushes | `bin/ai.omp.code-sweep.plist`, installed by `launchers/install.sh` |
| `commit` status line (`LOCAL ONLY`/`PUSHED`, `remote` in the result) | omp-fork `fork/stack-19.2.1`, ships with the next fork-release |

Dependency: `brew install gitleaks` (8.30.1).

## 2026-11-27: main compaction trigger 30 %

Owner decision 2026-11-27 ("keep it at 30% for now"): daily-fork `config.yml` `compaction.thresholdPercent` 25.6 → **30**, set by the owner at 2026-11-26 21:03:58Z. The rest is unchanged: `thresholdTokens: -1`, `thresholdMinContextWindow: 512000`, `keepRecentTokens: 48000`, per-agent `task` 150000 / `deep` 200000.

| Window | 25.6 % (2026-11-26) | 30 % (now) |
|---|---|---|
| 1,000,000 (Opus, Fable, Sonnet) | 256,000 | 300,000 |
| 1,050,000 | 268,800 | 315,000 |
| below 512K (Astra, Sol 6.1/6.2, Featherless, Haiku) | window − 15 % | unchanged |

Supersedes the 256K main trigger in the 2026-11-26 entry. Context: session `01a21995` (ChipzenBot-hc) compacted at 260,856 tokens (26.1 % of 1M) under 25.6 %, just before the change.

## 2026-11-26: compaction 256K/48K, role refresh, converge models, jev 1.14, effort ceilings, `deep` tier

Owner decisions: session `01a21311` (CareerMode): "go with 256k/48k", delete the Rust and Codex Only presets, add the tier ladder with escalation, converge on opencode-go without Kimi K3 (Qwen 4 Max instead), latest jev, the effort ceilings below, pr-writing on Opus low or medium using the pr-writing skill. A same-day review corrected the first implementation (see Fixed in review).

### Changed

| Setting | Before (effective) | After | File |
|---|---|---|---|
| Main compaction trigger | fixed `thresholdTokens: 200000` on every model | `thresholdPercent: 25.6`, `thresholdTokens: -1`, `thresholdMinContextWindow: 512000`: 256,000 on 1M windows; window − 15 % below 512K (Astra 272K → 231,200; Haiku 100K → 85,000) | daily-fork `config.yml` |
| Kept tail | 20,000 (default) | `keepRecentTokens: 48000` | daily-fork `config.yml` |
| Subagent compaction | none | `task.agentCompactionThresholdOverrides`: `task` 150000 (Sonnet 5.5, 1M), `deep` 200000 (Fable 5.2, 1M) | daily-fork `config.yml` |
| `slow`, `plan` | `claude-fable-5-1:medium` | `claude-fable-5-2:medium` | daily-fork `config.yml` |
| `commit` | default | `claude-sonnet-5-5` | daily-fork `config.yml` |
| `tiny` | `gpt-6-sol:low` | `gpt-6.2-sol:low` | daily-fork `config.yml` |
| `reviewer`, `researcher`, `advisor` roles | set | removed (no agent or code path reads them) | daily-fork `config.yml` |
| Presets | Rust, Codex Only, Opus-Fable, Opus-Fable-DS | Rust and Codex Only removed; Opus-Fable-DS mirrors the overlay roles (keep the two in sync) | daily-fork `config.yml` |
| `judge` | `typesafe/jev-1.13.0` | `typesafe/jev-1.14.0`, declared in `models.yml` | `config/fork-overlay.yml`, `agent/models.yml` |
| converge debaters | Astra 6.2 `xhigh`/`max`, Fable 5.2 `xhigh`/`max` | Astra 6.2 `medium`/`high`, Fable 5.2 `medium`/`high` (escalation = medium → high) | `config/fork-overlay.yml` |
| converge L3 judges | unset (panel failed closed, `e451ada`) | J1 seat `converge-judge-kimi` = `opencode-go/qwen4-max:high` (its top level; role and agent name kept because the orchestrator hard-codes them), J2 `converge-judge-glm` = `opencode-go/glm-5.3:max` | `config/fork-overlay.yml`, `agent/agents/converge-judge-*.md`, converge skill |
| `deep` | none | role `anthropic/claude-fable-5-2` (no suffix: `thinkingLevel: auto`), `agent/agents/deep.md`, tier/escalation rule `agent/rules/subagent-tiers.md` | `config/fork-overlay.yml`, layer |
| `pr-writing` | agent on `@commit` | role `anthropic/claude-opus-5-5:medium`; the agent must follow the `pr-writing` skill or yield `BLOCKED` | `config/fork-overlay.yml`, `agent/agents/pr-writing.md` |
| Effort ceilings | catalog ladders (up to `max`) | Fable 5 / 5.1 / 5.2 and Astra 6 / 6.2 (`openai-codex`) top out at `high`; Opus 5 / 5.5 at `xhigh`. Lift only by editing these lines for an explicit owner request. | `agent/models.yml` |

`judge`, `deep`, `pr-writing` and the converge roles live in the overlay so that ompd and ompdev both resolve them, since their agents are layer files shared by both. The profile `config.yml` keeps only roles that differ per profile, so dev-fork keeps its own `default`, `slow`, `plan`, `task` and `smol`.

### Fixed in review (same day, before landing)

- **Empty thinking on Fable and Opus 5.x.** A `models.yml` `thinking` override replaces the catalog's whole thinking object, keeping only `prefixBinding` (`packages/coding-agent/src/config/model-patch.ts`). The first clamps dropped `supportsDisplay: true`, so requests left out `display: "summarized"` and thinking came back empty (0 chars on fable-5-2 and opus-5-5 at `--thinking high`, against 241 on opus-4-8, which has no override). This hit stock omp too, because it shares `models.yml`. Each Anthropic clamp now restates `supportsDisplay: true`. Re-probed: fable-5-2 218 chars, opus-5-5 175, stock omp fable-5-2 243.
- **Fixed 256K trigger on small windows.** `thresholdTokens` is applied before the below-512K window rule, so `thresholdTokens: 256000` made 272K Astra/Sol models compact at 256,000 with 16K of headroom, above the ~253K Codex ceiling that rejected 250K in token-economics decision A1. 262K Featherless models got 6K of headroom. Replaced by `thresholdPercent: 25.6`, which gives the same 256K on 1M windows.
- **scout/sonic caps of 96000 removed.** Both run on `@smol` = Haiku 5.5 (100K window). An agent entry is a fixed trigger, so compaction would have fired at 96,000, later than the 85,000 the window rule gives. The 96K figure in token-economics B12 assumed scouts on a 1M model.
- Stale converge text updated: the judge failure row in `SKILL.md`, the example models in `references/panel.md`, and the `models.yml` header (the OpenRouter Kimi K3 / GLM-5.3 pins are no longer the judge routes).

### Effective compaction trigger by context window

| Window | Before (200000 fixed) | First implementation (256000 fixed) | Landed (25.6 %) |
|---|---|---|---|
| 1,000,000 (Opus, Fable, Sonnet) | 200,000 | 256,000 | 256,000 |
| 1,050,000 | 200,000 | 256,000 | 268,800 |
| 500,000 (Sol 6.1/6.2, `tiny`) | 200,000 | 256,000 | 425,000 |
| 272,000 (Astra 6/6.2, Sol 6 / 5.6) | 200,000 | 256,000 | 231,200 |
| 262,144 (Featherless, abliteration) | 200,000 | 256,000 | 222,823 |
| 100,000 (Haiku 5.5) | 83,616 | 83,616 | 85,000 |

Computed with `resolveThresholdTokens` from `packages/agent/src/compaction/compaction.ts` at fork source `8ed99e9bba`.

### Not changed, by owner choice

- The OpenRouter `openai/gpt-6-astra-pro` and `openai/gpt-6.2-astra-pro` models (and their `:batch` variants) keep `xhigh`/`max`.
- Stock omp's `openrouter/anthropic/claude-fable-5.2`, `claude-opus-5.5` and `openrouter/openai/gpt-6.2-astra` stay unclamped: only the `anthropic` and `openai-codex` providers are clamped.

### Superseded

- Token-economics A1 (main trigger 200K; `docs/investigations/2026-09-token-economics/06-proposed-changes.md`): 256K on 1M windows. The reason A1 rejected 250K (the Codex ceiling) still holds for 272K windows, which now compact at 231,200 as in `12-astra-context-policy.md`.
- `e451ada` (L3 judges unset, Claude/OpenAI-only routing): the judges run on opencode-go again with new models.
- The "Opus MRCR 93 % @256k" figure cited for 256K belongs to Opus 4.6, not Opus 5.x.

### Not yet done

- Doc 12's `keepRecentTokens: 48000` for the dev-fork and stock profiles and for `launchers/profile-seed/config.yml`. The seed also still has the old trigger and fable-5-1 roles.
- No full converge L3 run since the judge change. jev-1.14.0 answered a `judge_batch` call on 2026-11-26.

### Verification (2026-11-26, ompd 19.0.0 r33)

- `ompd config get modelRoles` and `ompdev config get modelRoles` both resolve `judge`, `deep`, `pr-writing` and the converge roles from the overlay. `compaction.*` and `task.agentCompactionThresholdOverrides` resolve to the values above.
- `fork-check --sections probes` passes on `--channel ompd` and `--channel ompdev`. That includes the new must-keep features "Effort ceilings" and "Thinking text survives the effort clamps".

### Backups (outside git)

- `~/.omp/profiles/daily-fork/agent/config.yml.bak-20261126-roles`
- `~/.omp/profiles/daily-fork/agent/models.yml.bak-20261126-caps`
- `~/.omp/implementation-2026-09-18/launchers/backup/2026-11-26-ompd-config/fork-overlay.yml.bak-20261126`
