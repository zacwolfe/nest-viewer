# Phase 3 Plan — Monolith-Aware Research & Verification Ergonomics (`token-tightwad`)

**Parent plan:** `Token-Tightwad_ Autonomous Large-Task Decomposition & Epic Implementation Plan.md`  
**Target repository:** `/Users/zacwolfe/code/token-tightwad`  
**Phase:** 3  
**Prerequisites:** Phases 1–2 (spec ingestion and epic decomposition; can be developed independently but tuned after real epic runs)  
**Date:** 2026-12-25

---

## 1. Objective

Make milestones that edit large files (e.g. `nest-viewer`'s 122 KB `app.js` and 54 KB `index.html`) succeed on the first attempt with local workers by:

1. Having the `$0` local researcher return exact function/method names and line ranges for large files, and propagating those anchors into subtask specs.
2. Adding lightweight non-unit-test verification for JS/UI surfaces (syntax checks and optional project-defined smoke commands) to Gate 1 / consolidated verification.

---

## 2. Scope

### In scope

- Researcher prompt and node updates for large-file anchoring (> 400 lines).
- Passing `ResearchBrief` anchors/line ranges into orchestrator subtask specs.
- Orchestrator planning guidance for `ui` milestones in JS/HTML repositories.
- Optional project config `[verification] ui_smoke_cmd = [...]` support, appended to consolidated verification for UI milestones.
- Tests for anchoring output/consumption, syntax checks, and smoke command config/execution.

### Out of scope

- Changing worker sandbox/jailing behavior.
- Adding a bundled browser test framework dependency.
- UI presentation of smoke checks (Phase 4 only consumes existing run detail outputs).
- Full e2e browser automation built into `token-tightwad`.

---

## 3. Implementation Details

### 3.1 Large-file anchoring in local researcher

Files:

- `src/token_tightwad/nodes/researcher.py`
- `src/token_tightwad/prompts.py`

Update `RESEARCHER_SYSTEM_PROMPT`:

- When a candidate file exceeds **400 lines**, explicitly instruct the `$0` local researcher to return:
  - exact function/method/symbol names
  - exact 1-based line ranges or anchor snippets
  - example format: `app.js lines 1684-1740 for prepareFileListUploadInput`, `app.js lines 749-810 for createAnomalyMarkerPlugin`
  - where relevant, insertion points/adjacent anchors for new UI sections/canvases/chart creation.
- Keep the output within existing `ResearchBrief.candidate_files` schema; extend the schema only cleanly/backward-compatibly if structured anchor fields are added. Prefer structured anchor metadata if the schema already supports per-candidate notes; otherwise embed concise line ranges in the candidate description.

Update researcher node:

- Ensure deterministic candidate file size/line-count inspection is available (reuse Phase 2 monolith detection helper or local counting) without reading huge files into prompts.
- Include anchors in the research brief returned to the orchestrator.

### 3.2 Propagate anchors into subtask specs

Files:

- `src/token_tightwad/nodes/orchestrator.py`
- `src/token_tightwad/prompts.py`
- `src/token_tightwad/schemas.py` / `state.py` if needed

Behavior:

- Pass the `ResearchBrief` line ranges/anchors into orchestrator prompt context and require that `SubtaskSpec.goal` includes concrete anchor lines/symbols for edits to large files.
- Ensure workers receive these anchors in their subtask goal/context so they avoid 10–15 exploratory grep/read calls per worker turn.
- Preserve existing behavior for small files and unchanged schema consumers.

### 3.3 UI/syntax smoke checks

Files:

- `src/token_tightwad/nodes/orchestrator.py` (prompt/planning guidance)
- `src/token_tightwad/nodes/gate1.py`
- `src/token_tightwad/nodes/verify_integration.py` (consolidated verification)
- `src/token_tightwad/prompts.py`
- Config loading module (currently `src/token_tightwad/config.py`)

Requirements:

1. **Orchestrator planning guidance:** For `ui` milestones in JS/HTML repositories, always include syntax validation in `verify_cmd` / `integration_verify_cmd` alongside `npm test`, e.g.:
   - `node --check app.js` (only for files that exist)
   - `node --check dataWorker.js`
2. **Optional project-defined smoke command:**
   - Support `.token-tightwad/config.toml` under `[verification]`:
     ```toml
     [verification]
     ui_smoke_cmd = ["node", "scripts/ui-smoke.mjs"]
     ```
     (Accept both a single list/argv form and validate safely; document exact accepted TOML shapes in code/help.)
   - Load this config relative to `repo_root`; missing file/section yields no smoke command.
   - Automatically append `ui_smoke_cmd` to `consolidated_verify` **only** for milestones whose `kind == "ui"` (or equivalent milestone kind from Phase 2) when configured.
   - Run it deterministically with existing verification timeout/output capture, and include stdout/stderr on failure.
   - Treat non-zero exit as verification failure with clear labeling ("UI smoke check failed").
   - Must be opt-in: projects without config behave unchanged.
3. **Safety:**
   - Never execute arbitrary host paths outside repo; validate command entries are non-empty strings and resolve working dir to repo/worktree.
   - Do not invoke shell expansion unnecessarily; run argv directly where existing verification helpers use subprocess argv lists.

---

## 4. Tests

Add/extend tests (e.g. `tests/test_local_researcher.py`, `tests/test_nodes.py`, `tests/test_phase1_core.py` or new `tests/test_monolith_ergonomics.py`):

1. **Researcher anchoring:**
   - Given a > 400-line candidate file, researcher brief/prompt instructions request exact line ranges/symbols; scripted/mock gateway output preserves anchors.
   - Given a small file, no unnecessary line-range demand is added.
2. **Orchestrator anchor propagation:**
   - ResearchBrief anchors appear in the orchestrator user prompt/subtask goals for large files.
3. **UI verify command guidance:**
   - For `ui` milestone + JS repo containing `app.js`/`dataWorker.js`, planned `verify_cmd` includes `node --check ...` plus project test command.
   - For non-UI milestones, syntax smoke commands are not forced.
4. **Config loading:**
   - `.token-tightwad/config.toml` with `[verification] ui_smoke_cmd` parses to expected argv list.
   - Missing/invalid config produces clear warning/error without crashing unrelated runs.
5. **Gate 1 / consolidated verify execution:**
   - Configured smoke command is appended and executed for `ui` milestones; success continues, failure surfaces labeled error and blocks acceptance.
   - Smoke command is not run for non-UI milestones or when unconfigured.
6. **Model/setup agnostic:** `test_repository_is_model_and_setup_agnostic` remains green.

Run full `pytest` suite.

---

## 5. Acceptance Criteria

- Local researcher output for files > 400 lines includes concrete symbols and line ranges, and these flow into `SubtaskSpec.goal`/worker context.
- On a JS/HTML UI milestone, planned verification includes syntax check(s) and existing project tests.
- Optional `.token-tightwad/config.toml` `[verification] ui_smoke_cmd` is loaded, appended to consolidated verification only for UI milestones, executed, and reported clearly on failure.
- Projects without smoke config and non-UI tasks are unaffected.
- Existing tests and `test_repository_is_model_and_setup_agnostic` pass.

---

## 6. Guardrails and Notes

- **No model/setup coupling:** Keep all model/provider names and machine-specific paths out of source, prompts, and tests.
- **Token efficiency:** Anchors are intended to reduce exploratory reads; keep prompt additions concise and bounded.
- **Backward compatibility:** Preserve existing `ResearchBrief` and subtask/verification schema consumers; extend optionally rather than breaking.
- **Security:** Smoke commands are project-configured and must run strictly within the repo/worktree working directory with validated argv.
- **Suggested implementation routing (from parent plan):** gpt-6.1-terra or deepseek-flash; targeted prompt refinements and small verification/config hooks.
- **Tuning note:** Implement after observing real Phase 2 `nest-viewer` validation telemetry so anchor rules and smoke guidance address observed worker friction.
