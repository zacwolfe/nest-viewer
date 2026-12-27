# Phase 4 Plan — Mission Control UI Epic Support (`token-tightwad-ui`)

**Parent plan:** `Token-Tightwad_ Autonomous Large-Task Decomposition & Epic Implementation Plan.md`  
**Target repository:** `/Users/zacwolfe/code/token-tightwad-ui`  
**Phase:** 4  
**Prerequisites:** Phases 1–2 (epic CLI/store/API semantics) — UI calls/exposes epic commands and/or reads epic state  
**Date:** 2026-12-25

---

## 1. Objective

Provide a seamless one-click workflow in `token-tightwad-ui` Mission Control to:

1. Drop/attach a spec/design document and choose Single Run vs Auto-Decompose (Epic).
2. Review, edit, reorder, drop, and approve decomposed milestones before execution.
3. Watch milestones run sequentially with real-time status, aggregate cost/progress, and normal per-run detail views.
4. Pause/resume/land the epic and collapse milestone runs under an Epic card.

---

## 2. Scope

### In scope

- Backend: epic metadata linkage in `runs_index.sqlite`, epic index/discovery, `EpicSupervisor` lifecycle methods, fleet SSE epic events, `/api/epics/*` endpoints.
- Frontend: spec attachment + Epic mode toggle in `NewTaskModal`; epic approval modal/inline view; collapsible Epic groups/cards in `Sidebar`; Epic Overview with roadmap, aggregate diff/cost, and Resume/Pause/Land All controls.
- Tests for backend endpoints/migrations/events and frontend components.

### Out of scope

- Implementing decomposition/execution logic itself (Phase 2 CLI/coordinator owns it; UI invokes or supervises it).
- New core verification/researcher behavior (Phase 3).
- Multi-user/auth features.

---

## 3. Backend Implementation (`src/token_tightwad_ui/`)

### 3.1 Registry linkage — `run_registry.py` / `epic_registry.py`

- Add `epic_id TEXT` and `milestone_id TEXT` columns to `runs_index.sqlite` runs table via **idempotent `ALTER TABLE` migration** (check `PRAGMA table_info` first; safe on existing DBs).
- Persist `epic_id`/`milestone_id` in `upsert_run_summary` and return them in `list_runs`/`get_run_summary`/`_row_to_summary`.
- Add an `epics` index table (or proxy discovery of `<repo>/.token-tightwad/epics.sqlite`) storing/reading:
  - `epic_id`, `repo_root`, `title`/summary, `status`, `prompt`, spec metadata/path
  - `milestones` JSON/summary (id, title, kind, status, run_id, budget, spend)
  - aggregate spend/budget, `is_landed`, `created_at`, `updated_at`, `error_message`
- Keep discovery tolerant if the local repo's `epics.sqlite` schema is unavailable/older: degrade gracefully with clear error and no UI crash.
- Ensure tests use temporary DB paths; never touch host files.

### 3.2 Supervisor — `supervisor.py`

Add `EpicSupervisor` methods (or extend `RunSupervisor` consistently with existing patterns):

- `start_epic(repo_root, prompt, spec_paths, spec_content, budget_cap_usd, apply_mode, apply_each, auto_approve, single_tier, ...)`
  - Support pasted markdown `spec_content` (write to a safe temp/snapshot input or pass via coordinator/CLI-supported mechanism) **or** local `spec_paths`.
  - Run planning via token-tightwad epic machinery/CLI; register epic + milestone linkage.
- `approve_and_run_epic(epic_id, updated_milestones=None)`
  - Accept optional edited objectives, reordered milestones, removed/skipped milestones, adjusted budgets (within epic cap).
- `resume_epic(epic_id, ...)`
- `pause_epic(epic_id)` / `abort_epic(epic_id)`
- `apply_epic(epic_id, mode)`
- Start/continue milestone runs through existing run pipeline with `epic_id`/`milestone_id` linkage and single-flight/concurrency safety.
- Emit fleet SSE events so UI updates in real time:
  - `EPIC_UPDATED`
  - `EPIC_AWAITING_APPROVAL`
  - `EPIC_FINISHED`
  - (plus existing `RUN_UPDATED` for individual milestone runs)

Concurrency/state requirements:

- Avoid duplicate concurrent milestone launches for the same epic.
- Guard approval/resume against invalid status transitions (e.g. approving an already running/completed epic) with clear 4xx errors.
- Keep long-running work off the request loop (consistent with existing supervisor/thread patterns).
- Ensure `pause`/`abort` are consistent with existing run interruption mechanisms and persist state.

### 3.3 Server routes — `server.py`

Add Pydantic request models and endpoints:

- `GET /api/epics` — list epics with milestone summaries, aggregate spend/budget/progress.
- `POST /api/epics` — create & decompose an epic; supports pasted markdown `spec_content` OR local `spec_paths`; request fields include prompt, spec source, budget cap, apply mode, apply-each, auto-approve, single-tier, max milestones.
- `GET /api/epics/{epic_id}` — full epic detail: `EpicPlan`, milestone statuses, linked `run_id`s, aggregate spend, landing status, error info.
- `POST /api/epics/{epic_id}/approve` — approve with optional edited/reordered/removed milestones and start execution.
- `POST /api/epics/{epic_id}/resume`
- `POST /api/epics/{epic_id}/pause`
- `POST /api/epics/{epic_id}/apply` — land final integration branch in requested mode.
- Optionally `POST /api/epics/{epic_id}/abort`.
- Extend `/api/events` fleet stream to forward epic SSE events; preserve existing run event contract.

Request/response shapes should be explicit in `types/api.ts` mirroring backend models. Handle missing epic/run IDs with 404 and invalid transitions with 400/409 as appropriate.

---

## 4. Frontend Implementation (`ui/src/`)

Files/components:

- `components/NewTaskModal/NewTaskModal.tsx`
- New `components/Epic/EpicApprovalModal.tsx` (or inline card in `ExecutionStream`)
- New `components/Sidebar/EpicCard.tsx`
- `components/Sidebar/Sidebar.tsx`
- `components/LeftPane/ExecutionStream.tsx` / `RightPane/RightPane.tsx` (routing/integration as needed)
- `types/api.ts`
- `utils/cliCommands.ts` / `utils/formatTime.ts` as needed for epic CLI previews/timestamps

### 4.1 `NewTaskModal.tsx`

- Add **"Attach Spec / Design Doc"** section:
  - paste markdown textarea
  - pick local file path input
  - drag-and-drop a `.md` file (read contents client-side for paste/upload or provide local path depending on backend support)
- Add mode toggle: **Single Run** vs **Auto-Decompose (Epic)**.
- Default to Auto-Decompose automatically when an attached spec is > ~1,500 chars, with checkbox "Review milestones before starting".
- Pass new epic fields to `POST /api/epics` when Epic mode is selected; preserve existing Single Run flow and payloads.

### 4.2 `EpicApprovalModal.tsx` / approval view

- Displays decomposed milestones with:
  - title, id, kind, complexity, budget preview
  - objective editing
  - drag/reorder
  - remove/skip toggle
  - acceptance criteria/verify hints preview
- **Approve & Start Epic** button → `POST /api/epics/{id}/approve` with edited milestones.
- Clear error handling and loading state; works for both pasted-spec and local-path epics.
- Option to cancel/close while epic stays `awaiting_approval`.

### 4.3 Sidebar epic grouping

- Render epics as collapsible groups containing nested milestone `RunCard`s:
  - header: Epic Title/summary, progress pill (`2/5 milestones`), aggregate cost (`$0.48 / $8.00`), status badge.
  - collapsed/expanded persistence optional but nice.
  - milestones ordered by ordinal; clicking a milestone card opens its normal `ExecutionStream` / `RightPane` (DAG, Diff, Gate 2, Logs) with full existing tooling.
  - clicking Epic header shows Epic Overview.
- Keep flat runs (non-epic) rendering unchanged.

### 4.4 Epic Overview

- Milestone roadmap with statuses, linked run IDs, budgets/spend, acceptance criteria, plan rationale.
- Aggregate diff/cost summary.
- Controls: **Resume**, **Pause**, **Land All** (apply mode selector), plus abort if supported.
- Live-update from fleet SSE events (`EPIC_UPDATED`, `EPIC_AWAITING_APPROVAL`, `EPIC_FINISHED`, `RUN_UPDATED`) without full page reload.
- When epic is `awaiting_approval`, surface the approval modal/button.
- When a milestone is interrupted, surface clear link to that milestone run's human-intervention controls and resume flow.

---

## 5. Tests

### Backend (`tests/`)

- **Migration test:** existing `runs_index.sqlite` without new columns upgrades idempotently; subsequent runs store/return `epic_id`/`milestone_id`.
- **Supervisor lifecycle test:** start/plan → awaiting approval → approve → milestone statuses/spend update → finish; invalid transitions rejected.
- **API tests:** `GET/POST /api/epics`, `GET /api/epics/{id}`, approve/resume/pause/apply happy paths and 404/4xx error cases (use mocked supervisor/epic backend).
- **SSE test:** epic events appear on `/api/events` stream and include correct epic payloads.
- **Spec input test:** pasted `spec_content` and local `spec_paths` both reach the epic starter correctly and safely.

### Frontend (`ui/src/__tests__/`)

- `NewTaskModal`: spec attachment enables auto-decompose default at threshold; Epic vs Single Run submission payloads.
- `EpicApprovalModal`: edit/reorder/remove milestone and approve calls correct endpoint/payload.
- `Sidebar`/`EpicCard`: groups milestone runs under epic, shows progress/cost, selects milestone and epic overview.
- Epic overview controls render by status and invoke resume/pause/apply endpoints.
- Existing tests remain green (`human_intervention`, `gate2_progress_and_timestamps`, `run_id_and_cli_preview`, `backend_contract_alignments`).

Run backend `pytest` and frontend test suite (e.g. `npm test` / project's configured runner).

---

## 6. Acceptance Criteria

- User can paste, drop, or path-attach a spec in Mission Control and choose Single Run or Auto-Decompose.
- Epic plan appears for review/editing/reordering/removal; Approve & Start launches execution and links milestone runs.
- Sidebar groups milestone runs under a collapsible Epic card with live progress and aggregate cost.
- Each milestone run still opens full existing ExecutionStream/RightPane tooling.
- Epic Overview offers Resume, Pause, and Land All (apply mode), and reflects live SSE updates.
- Backend migration is idempotent on existing SQLite DBs; API validation/error handling is explicit; no host files are touched outside allowed repo/UI store paths.
- All backend and frontend tests pass, including existing suites and Phase 1–2 repository invariants.

---

## 7. Guardrails and Notes

- **Model/setup agnostic:** Keep provider/model names and machine-specific paths out of committed source, prompts, and tests.
- **Reuse existing run tooling:** Do not duplicate DAG/diff/log/gate views for milestones; link to existing run detail.
- **Backward compatibility:** Existing runs, `/api/runs*`, `/api/events`, and UI run list behavior must remain intact for non-epic runs.
- **State safety:** Persist epic state transitions; validate status transitions; avoid duplicate milestone launch; handle process restarts by syncing from epic store.
- **Spec safety:** Treat pasted markdown as data; write temp/snapshot files only under intended `.token-tightwad`/temp locations with safe names.
- **Suggested implementation routing (from parent plan):** split — gpt-6.2-sol for `supervisor.py` (`EpicSupervisor` async lifecycle, SSE events, SQLite `ALTER TABLE` migration); deepseek-flash or gpt-6.1-terra for React components (`NewTaskModal.tsx`, `EpicApprovalModal.tsx`, `Sidebar.tsx`, `EpicCard.tsx`). Never hardcode these names in repo code.
