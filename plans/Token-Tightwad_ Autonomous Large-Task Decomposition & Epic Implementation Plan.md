# Token-Tightwad: Autonomous Large-Task Decomposition & Epic Implementation Plan

**Date:** 2026-12-25  
**Target Repositories:**

- `/Users/zacwolfe/code/token-tightwad` (core CLI, LangGraph workflow, schemas, state, prompts)  
- `/Users/zacwolfe/code/token-tightwad-ui` (FastAPI supervisor, SQLite run registry, React Mission Control UI)

**Reference Validation Case:** Augmenting `/Users/zacwolfe/code/nest-viewer` (a vanilla JS + Chart.js app with a 122 KB `app.js`, 54 KB `index.html`, `dataWorker.js`, `ai/` modules, and `node --test` suite) directly from an external design doc (`nest-presence-and-setpoint-findings.md`) with zero manual prompt splitting.

---

## 1. Problem Statement & Motivation

`token-tightwad` already supports two foundational multi-step mechanisms:

1. **Single-run rolling-wave planning** (`max_plan_rounds`, `more_rounds_needed`, `next_round_focus`), which executes multiple rounds of subtasks within a single run.  
2. **Chained follow-up runs** (`--parent-run`, `followup.py`, stacked `lg/<run_id>/integration` branches, bounded `parent_context`), which hand off compact context (~300–800 tokens) from a completed or unlanded parent run to a child run while scoping Gate 2 review to the child's incremental diff.

However, handing a large multi-feature specification (e.g., 5+ features spanning parsers, worker pipelines, UI charts, and AI prompts across large monolithic files) directly to `token-tightwad` still requires manual decomposition by the user because of **five architectural gaps**:

1. **No external spec/document ingestion (`--spec`):** Discovery tools and workers are jailed to `--repo`, so users cannot point a run at an external markdown specification or design document without manually copying/pasting or polluting the repo.  
2. **No outer Epic / Milestone Decomposer:** Single-run rolling-wave planning accumulates one massive `consolidated_diff` and runs one Gate 2 review at the very end. On large multi-feature tasks, this inflates Gate 2 token cost, increases rejection noise, and forces cross-feature replans when a late feature fails review.  
3. **Monolith editing friction:** On large files (e.g., 3,000-line `app.js` or `index.html`), local workers burn tool-call budgets searching for edit anchors unless pure helper extraction is sequenced first and exact line ranges/anchors are handed off by the `$0` local researcher.  
4. **Limited UI/runtime smoke verification:** Gate 1 deterministic checks excel at unit tests (`pytest`, `cargo test`, `node --test`), but non-unit-tested UI/DOM/syntax surfaces need lightweight optional smoke checks (`node --check`, headless smoke scripts, etc.).  
5. **Flat UI presentation:** `token-tightwad-ui` currently renders runs as a flat list with `↳` badges rather than grouping chained milestone runs under a collapsible **Epic** with aggregate cost, progress, plan approval, and one-click landing.

---

## 2. Architecture Overview

Instead of rewriting the LangGraph single-run workflow, build an **outer Epic Coordinator** directly on top of the existing `--parent-run` follow-up and branch-stacking primitives.

```
User Input (--prompt and/or --spec /path/to/design.md)
   │
   ▼
[1. Spec Ingestion & Persistence]
   Read host-side spec file(s) → snapshot into .token-tightwad/epics/<epic_id>/spec.md
   (Workers remain strictly jailed to --repo)
   │
   ▼
[2. Meta-Planner: decompose_epic()]
   Inputs: prompt + bounded/sectioned spec + repo_map + monolith file inventory
   Output: EpicPlan (2–6 ordered MilestoneSpecs with scope, acceptance criteria,
           verification hints, and budget slices)
   │
   ▼
[3. Optional Human Approval Gate]  (skipped with --auto-approve)
   User reviews/edits/reorders/drops milestones in CLI or UI → Approve & Run
   │
   ▼
[4. Sequential Chained Execution Loop]
   ┌──────────────────────────────────────────────────────────────┐
   │ For each milestone M_i in EpicPlan.milestones:               │
   │   - parent_run_id = M_{i-1}.run_id (None for M_1)            │
   │   - apply_mode = "none" (stack on integration branch)        │
   │     OR per-milestone "ff" if --apply-each is requested       │
   │   - Run standard token-tightwad workflow:                    │
   │       ingest (stacked base_sha) → local_researcher →         │
   │       orchestrator_plan → workers + Gate 1 →                 │
   │       consolidated_verify → Gate 2 (ONLY M_i's diff!)        │
   │   - If M_i interrupts (clarification/budget/max-cycles):     │
   │       pause Epic cleanly; resume Epic picks up at M_i        │
   │   - If M_i accepted: record M_i.run_id + tip_sha, continue   │
   └──────────────────────────────────────────────────────────────┘
   │
   ▼
[5. Final Epic Landing]
   Apply final milestone's stacked integration branch to --repo
   using --apply {ff|squash|worktree|none}
```

### Key Design Invariants

- **Single-run graph stays clean and unchanged in its core semantics:** Each milestone is an ordinary, inspectable, resumable `token-tightwad` run with its own `run_id`, checkpoint thread, ledger, and Gate 2 review scoped strictly to `M_i`'s incremental diff.  
- **Strict workspace jailing preserved:** Host-side `--spec` reading happens before graph/worker invocation; workers never gain filesystem access outside `--repo`.  
- **Model- and setup-agnostic:** All new modules, prompts, schemas, and tests in `token-tightwad` must remain strictly free of vendor-specific model names or machine-specific paths/hosts (verified by `test_repository_is_model_and_setup_agnostic`).  
- **Budget safety:** Total epic spend is bounded by `--budget` (default e.g. `$8.00` for epics); each milestone receives a dynamic slice capped by remaining epic budget (`remaining_epic_budget_usd`), preventing runaway spend across chained runs.

---

## 3. Detailed Implementation Plan

### Phase 1 (MVP): Spec Ingestion (`--spec`) in `token-tightwad`

**Goal:** Allow both single `run` and `epic` commands to consume one or more external markdown/text design documents cleanly.

#### 1.1 New Module: `src/token_tightwad/spec_loader.py`

- `load_spec_documents(spec_paths: Sequence[str | Path], *, max_chars_per_doc: int = 40_000, max_total_chars: int = 80_000) -> list[dict[str, Any]]`:  
  - Resolves each path on the host (expanding `~`). Raises a clear `ValueError` if missing or unreadable.  
  - Parses markdown headings (`#`, `##`, `###`) into a lightweight section index (`[{"heading": ..., "char_len": ..., "preview": ...}]`) alongside the raw text.  
  - Computes a SHA-256 digest and metadata (`filename`, `char_count`, `estimated_tokens`).  
- `snapshot_spec_bundle(repo_root: Path, run_or_epic_id: str, docs: list[dict[str, Any]], *, kind: Literal["runs", "epics"] = "runs") -> Path`:  
  - Writes a read-only snapshot to `<repo_root>/.token-tightwad/<kind>/<id>/spec_bundle.json` (and plain `spec.md`) so runs/epics remain reproducible even if the external file later moves or changes.  
- `format_spec_for_prompt(docs: Sequence[Mapping[str, Any]], *, max_tokens: int = 6_000) -> str`:  
  - If total tokens ≤ `max_tokens`, renders the full markdown spec cleanly under `## Attached Specification`.  
  - If larger than `max_tokens`, renders the full section table of contents plus relevant/truncated sections with an explicit truncation notice.

#### 1.2 State & Prompt Wiring

- **`src/token_tightwad/state.py`:**  
  - Add `spec_text: NotRequired[str | None]` and `spec_sources: NotRequired[list[str]]` to `WorkflowState` and `make_initial_state(...)`.  
- **`src/token_tightwad/prompts.py`:**  
  - Add optional `spec_text: str | None = None` to `build_orchestrator_user_prompt(...)` and `build_researcher_user_prompt(...)`, injected directly after `## Task Prompt` (and before `## Prior Run Context` / `## Repository Map`).  
- **`src/token_tightwad/nodes/orchestrator.py` & `src/token_tightwad/nodes/researcher.py`:**  
  - Pass `spec_text=state.get("spec_text")` to prompt builders.  
- **`src/token_tightwad/cli.py`:**  
  - Add `--spec` (`action="append"`, `default=None`, repeatable) to `run`.  
  - Allow `--prompt` to be optional when `--spec` is provided (defaulting prompt to `"Implement the changes described in the attached specification."` when omitted).

#### 1.3 Tests

- `tests/test_spec_loader.py`: missing file error, section indexing, token-cap truncation, snapshot persistence, and `run_cli(["run", "--spec", ...])` prompt injection test.

---

### Phase 2 (MVP): Autonomous Epic / Milestone Decomposer in `token-tightwad`

**Goal:** Accept a high-level prompt and/or `--spec`, decompose it into 2–6 ordered milestones, optionally pause for approval, and execute them sequentially using the existing `--parent-run` + stacked-branch infrastructure.

#### 2.1 Schemas (`src/token_tightwad/schemas.py`)

Add structured Pydantic models for the meta-planner:

```py
class MilestoneSpec(BaseModel):
    id: str  # e.g. "m1-parsers", "m2-upload-worker"
    title: str  # concise 3-8 word title
    objective: str  # self-contained task prompt for this milestone's run
    spec_sections: list[str] = Field(default_factory=list)  # relevant headings from --spec
    acceptance_criteria: list[str] = Field(default_factory=list)
    verify_hint: list[str] = Field(default_factory=list)  # e.g. ["npm", "test"]
    depends_on: list[str] = Field(default_factory=list)
    estimated_complexity: Literal["small", "medium", "large"] = "medium"
    budget_weight: float = Field(default=1.0, gt=0.0)
    kind: Literal["core_logic", "integration", "ui", "ai_prompts", "tests", "refactor"] = "core_logic"

class EpicPlan(BaseModel):
    epic_summary: str
    decomposition_rationale: str
    should_decompose: bool = True  # False if task fits cleanly in a single run
    milestones: list[MilestoneSpec] = Field(default_factory=list)
    final_verify_cmd: list[str] = Field(default_factory=list)
```

#### 2.2 Meta-Planner Prompts & LLM Gateway (`src/token_tightwad/prompts.py`, `src/token_tightwad/llm.py`)

- Add `EPIC_DECOMPOSER_SYSTEM_PROMPT` with strict architectural decomposition heuristics:  
  1. **Right-size milestones:** Prefer 2–6 milestones; if the task is small/localized, set `should_decompose=False` and emit 1 milestone (never over-fragment trivial tasks).  
  2. **Pure-logic-first ordering:** When the repository contains large monolithic files (flagged via a `monolith_files` summary of files > 500 lines / > 25 KB), place pure, unit-testable helper modules + unit tests in Milestone 1 *before* wiring glue into monolithic files in Milestone 2+.  
  3. **Vertical/reviewable slices:** Each milestone must leave the repo compiling and passing tests on its own integration branch, with a Gate-2-friendly diff scope.  
  4. **Separate data/plumbing from UI & AI/prompt layers:** E.g., (1) pure parsers/derivations + unit tests → (2) upload/worker/persistence integration → (3) UI visualization group A → (4) UI visualization group B → (5) AI summary/prompt updates.  
  5. **Self-contained milestone objectives:** Every `MilestoneSpec.objective` must include exact requirements, field names, edge cases, and constraints from the spec so the milestone's orchestrator does not miss details.  
- Add `decompose_epic(system_prompt, user_prompt, **kwargs) -> StructuredCallResult[EpicPlan]` on `LLMGateway` (using the configured orchestrator model with structured output).

#### 2.3 Persistent Epic Store & Coordinator (`src/token_tightwad/epic.py`)

- **Storage:** `<repo_root>/.token-tightwad/epics.sqlite` (WAL mode), storing:  
  - `epics` table: `epic_id`, `repo_root`, `checkpoint_db`, `prompt`, `spec_paths_json`, `spec_snapshot_path`, `status` (`planning`, `awaiting_approval`, `running`, `paused`, `completed`, `aborted`, `failed`), `epic_plan_json`, `budget_cap_usd`, `apply_mode`, `apply_each`, `base_sha`, `final_integration_branch`, `is_landed`, `created_at`, `updated_at`, `error_message`.  
  - `epic_milestones` table: `epic_id`, `ordinal`, `milestone_id`, `title`, `spec_json`, `run_id` (nullable until started), `status` (`pending`, `running`, `interrupted`, `accepted`, `failed`, `skipped`), `budget_cap_usd`, `spent_usd`, `integration_branch`, `tip_sha`, `started_at`, `completed_at`.  
- **Coordinator Engine (`EpicCoordinator`):**  
  1. `plan_epic(...)`:  
  - Builds `repo_map` + detects large/monolithic files (`file_size > 25 KB` or `lines > 500`).  
  - Loads and snapshots `--spec` docs.  
  - Calls `llm.decompose_epic(...)`.  
  - Validates DAG/ordering of `milestones`, normalizes `budget_weight` into per-milestone `budget_cap_usd` allocations (with a minimum floor and clamped to remaining epic budget).  
  - Persists `epic` with status `awaiting_approval` (unless `auto_approve=True`).  
  1. `run_epic(epic_id, ...)`:  
  - Iterates through milestones in ordinal order, skipping `accepted` and `skipped` milestones (making `epic resume` naturally idempotent).  
  - For each milestone `M_i`:  
    - Computes `parent_run_id` = most recent `accepted` milestone's `run_id` (if any).  
    - Calls `load_parent_run_context(repo_root, db_path, parent_run_id)` to extract compact handoff context and stacked `parent_base_sha` (automatically stacking on `M_{i-1}`'s unlanded integration branch when `apply_each=False`, or starting from `HEAD` when `apply_each=True` and `M_{i-1}` was landed).  
    - Composes milestone `spec_text` filtered to `M_i.spec_sections` (keeping milestone prompts focused and cheap!).  
    - Invokes the standard LangGraph workflow for `M_i` with `budget_cap_usd = min(allocated_budget, remaining_epic_budget)`.  
    - If `M_i` ends `interrupted`: persists epic status `paused` (recording which milestone/run_id needs human action) and returns cleanly with exact resume instructions.  
    - If `M_i` ends `accepted`: records `tip_sha`, `spent_usd`, optionally applies if `apply_each=True`, and advances to `M_{i+1}`.  
    - If `M_i` ends `aborted` or fails: marks epic `paused`/`failed` so the user can inspect, edit, retry, or skip `M_i` without losing earlier accepted milestones.  
  - After the final milestone is `accepted`:  
    - Applies the final milestone's stacked integration branch to `repo_root` according to `epic.apply_mode` (`ff`, `squash`, `worktree`, or `none`).  
    - Marks epic `completed` and `is_landed=True` (if applied).

#### 2.4 CLI Subcommands (`src/token_tightwad/cli.py`)

Add an `epic` subcommand group:

- `token-tightwad epic run --repo <path> [--prompt "..."] [--spec <file> ...] [--budget 8.0] [--apply ff|squash|worktree|none] [--apply-each] [--auto-approve] [--single-tier] [--max-milestones 6] [--json]`  
  - Plans the epic; prints the proposed milestone table (`#`, `id`, `title`, `kind`, `budget`, `acceptance_criteria`).  
  - Without `--auto-approve`: exits with code `2` (`awaiting_approval`) and prints `token-tightwad epic resume --repo <path> --epic-id <id> --approve`.  
  - With `--auto-approve`: executes milestones immediately.  
- `token-tightwad epic resume --repo <path> [--epic-id <id>] [--approve] [--skip-milestone <mid>] [--new-budget <usd>] [--single-tier] [--apply ...]`  
  - Approves an `awaiting_approval` epic, or resumes a `paused` epic after an interrupted milestone has been resolved (or resumes the interrupted milestone directly if `--action` / `--clarification` is passed).  
- `token-tightwad epic status --repo <path> [--epic-id <id>] [--json]`  
  - Displays milestone table, per-milestone run IDs, statuses, spend vs. epic budget, and landing status.  
- `token-tightwad epic list [--repo <path>] [--json]`  
- `token-tightwad epic apply --repo <path> [--epic-id <id>] --mode ff|squash|worktree`

#### 2.5 Tests

- `tests/test_epic.py`:  
  - `EpicPlan` validation & budget allocation math.  
  - Monolith file detection helper.  
  - Full mock-runtime end-to-end test: 3-milestone epic from a multi-section `--spec` file:  
    - Milestone 1 creates helper module + test.  
    - Milestone 2 stacks on Milestone 1's unlanded integration branch (`base_sha == m1_tip_sha`), sees Milestone 1's file, and Gate 2 only reviews Milestone 2's diff.  
    - Milestone 3 interrupts for clarification → epic pauses cleanly → user resolves Milestone 3 → `epic resume` finishes Milestone 3 and fast-forward lands all 3 milestones onto `main`.  
  - Verify `test_repository_is_model_and_setup_agnostic` remains green.

---

### Phase 3: Monolith-Aware Research & Verification Ergonomics (`token-tightwad`)

**Goal:** Make milestones that edit large files (like `nest-viewer`'s 122 KB `app.js` and 54 KB `index.html`) succeed on the first attempt with local workers.

#### 3.1 Large-File Anchoring in Local Researcher (`src/token_tightwad/nodes/researcher.py` & `prompts.py`)

- Update `RESEARCHER_SYSTEM_PROMPT`: when a candidate file exceeds 400 lines, explicitly instruct the `$0` local researcher to return **exact function/method names and line ranges** (e.g., `app.js` lines `1684-1740` for `prepareFileListUploadInput`, `749-810` for `createAnomalyMarkerPlugin`) in `ResearchBrief.candidate_files`.  
- Pass `ResearchBrief` line ranges into subtask specs so the orchestrator includes concrete anchor lines/symbols in `SubtaskSpec.goal`, eliminating 10–15 exploratory grep/read calls per worker turn.

#### 3.2 Lightweight UI / Syntax Smoke Checks (`src/token_tightwad/nodes/gate1.py` & `prompts.py`)

- Extend orchestrator planning guidance for `ui` milestones in JS/HTML repos:  
  - Always include syntax validation (`node --check app.js dataWorker.js`) in `verify_cmd` / `integration_verify_cmd` alongside `npm test`.  
  - Support optional project-defined smoke commands in `.token-tightwad/config.toml` under `[verification] ui_smoke_cmd = [...]` (e.g., a fast Node/Playwright check that loads `index.html` with demo data and asserts zero console errors), automatically appended to `consolidated_verify` for `ui` milestones when configured.

---

### Phase 4: Mission Control UI Epic Support (`token-tightwad-ui`)

**Goal:** Give users a seamless 1-click workflow in `token-tightwad-ui` to drop a spec doc, approve the decomposed milestones, watch them run, and land the result.

#### 4.1 Backend (`src/token_tightwad_ui/`)

- **`epic_registry.py` / `run_registry.py`:**  
  - Add `epic_id TEXT` and `milestone_id TEXT` columns (with idempotent `ALTER TABLE` migration) to `runs_index.sqlite` so individual milestone runs link back to their parent Epic.  
  - Add `epics` index table or proxy discovery of `<repo>/.token-tightwad/epics.sqlite`.  
- **`supervisor.py`:**  
  - Add `EpicSupervisor` methods:  
    - `start_epic(repo_root, prompt, spec_paths, spec_content, budget_cap_usd, apply_mode, apply_each, auto_approve, single_tier, ...)`  
    - `approve_and_run_epic(epic_id, updated_milestones=None)`  
    - `resume_epic(epic_id, ...)`  
    - `pause_epic(epic_id)` / `abort_epic(epic_id)`  
    - `apply_epic(epic_id, mode)`  
  - Emit fleet SSE events (`EPIC_UPDATED`, `EPIC_AWAITING_APPROVAL`, `EPIC_FINISHED`) so the UI updates in real time as milestones transition.  
- **`server.py`:**  
  - `GET /api/epics` — list epics with milestone summaries.  
  - `POST /api/epics` — create & decompose an epic (supports pasted markdown `spec_content` OR local `spec_paths`).  
  - `GET /api/epics/{epic_id}` — full epic detail including `EpicPlan`, milestone statuses, linked `run_id`s, and aggregate spend.  
  - `POST /api/epics/{epic_id}/approve` — approve (with optional edited/reordered/removed milestones) and start execution.  
  - `POST /api/epics/{epic_id}/resume` / `POST /api/epics/{epic_id}/pause` / `POST /api/epics/{epic_id}/apply`.

#### 4.2 Frontend (`ui/src/`)

- **`NewTaskModal.tsx`:**  
  - Add an **"Attach Spec / Design Doc"** section (paste markdown, pick a local file path, or drag-and-drop a `.md` file).  
  - Add a mode toggle: **Single Run** vs. **Auto-Decompose (Epic)** (defaulting to Auto-Decompose automatically when a spec > ~1,500 chars is attached, with a checkbox for "Review milestones before starting").  
- **`EpicApprovalModal.tsx` (or inline card in `ExecutionStream`):**  
  - Displays the decomposed milestones with drag/reorder, edit objective, remove/skip toggle, per-milestone budget preview, and **Approve & Start Epic**.  
- **`Sidebar.tsx` & `EpicCard.tsx`:**  
  - Render epics as collapsible groups in the sidebar showing `Epic Title`, progress pill (`2/5 milestones`), aggregate cost (`$0.48 / $8.00`), and nested milestone `RunCard`s underneath.  
  - Clicking any milestone card opens its normal `ExecutionStream` / `RightPane` (DAG, Diff, Gate 2, Logs) with full existing tooling; clicking the Epic header shows the Epic Overview (milestone roadmap, aggregate diff/cost, **Resume / Pause / Land All** controls).

---

## 4. End-to-End Validation Plan (`nest-viewer`)

Once Phases 1–2 are implemented, validate directly against `/Users/zacwolfe/code/nest-viewer`:

```sh
token-tightwad epic run \
  --repo /Users/zacwolfe/code/nest-viewer \
  --spec "/Users/zacwolfe/Library/CloudStorage/GoogleDrive-zac.wolfe@gmail.com/My Drive/macbook_sync/nest-data-visualizer/nest-presence-and-setpoint-findings.md" \
  --prompt "Implement the Nest Takeout presence and setpoint augmentation plan (Sections 5A–5F), keeping full backward compatibility with HvacRuntime_demo.jsonl and single-file uploads." \
  --single-tier \
  --budget 6.0 \
  --apply ff
```

### Expected Decomposition & Acceptance Criteria

1. **Plan phase (< 15s, ~1 orchestrator call):** Produces 4–5 milestones closely matching:  
- `m1-parsers-and-derivations`: Pure helpers for Takeout role routing, double-encoded JSONL + UTC `structuremode.jsonl` parsing, presence derivation, `deriveSetpointEvents`, and unit tests (`npm test`).  
- `m2-upload-worker-persistence`: Wire helpers into `app.js` upload/persistence v2/date filters and `dataWorker.js`.  
- `m3-presence-ui`: Presence/Away chart, away-span background shading plugin, and presence stats in `index.html` + `app.js`.  
- `m4-setpoint-ui`: Stepped target chart, scheduled target overlay, gradual-adjustment filter, markers, and collapsible Setpoint Events table.  
- `m5-ai-summarizer`: Enrich `ai/summarizers/summarizeHVACData.js`, `ai/prompts/buildHVACAnalysisPrompt.js`, and their unit tests.  
1. **Execution:**  
- Each milestone runs with a focused diff reviewed independently by Gate 2.  
- Each milestone automatically stacks on the prior milestone's integration branch via `load_parent_run_context`.  
- Final landing fast-forwards cleanly onto `main` with `npm test` passing and the app rendering cleanly against the real Takeout zip and `HvacRuntime_demo.jsonl`.

---

## 5. Rollout Order & Effort Estimate

| Phase | Scope | Key Deliverables | Independent Value | Recommended Model |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 1** | `token-tightwad` | `spec_loader.py`, `--spec` on `run`, prompt injection, tests | Immediately removes manual copy/paste of external docs for any run | deepseek-flash (low, off-peak) or gpt-6.1-terra (medium) |
| **Phase 2** | `token-tightwad` | `EpicPlan` / `MilestoneSpec`, `epic.py`, `epic run/resume/status/apply`, tests | Full hands-free CLI decomposition & chained execution (ready to run on `nest-viewer`) | gpt-6.2-sol (high) — or gemini-helium (high) if >272K context |
| **Phase 3** | `token-tightwad` | Researcher line-range anchoring for monoliths + optional UI smoke command | Higher first-attempt pass rate on large JS/HTML monoliths | gpt-6.1-terra (medium) or deepseek-flash (low) |
| **Phase 4** | `token-tightwad-ui` | `/api/epics/*`, `NewTaskModal` spec upload & Epic toggle, approval view, collapsible Epic sidebar cards | Full Mission Control UX for autonomous multi-milestone epics | Split: gpt-6.2-sol (high) for `supervisor.py`/backend + deepseek-flash (high) or gpt-6.1-terra (medium) for React UI |

**Recommended starting point:** Implement **Phases 1 + 2** first, run the real-world `nest-viewer` validation immediately to observe actual decomposition quality and worker behavior on a 122 KB monolith, then tune **Phase 3** based on real telemetry and finish with **Phase 4** UI integration.

---

## 6. Optimized Per-Phase Model Selection & Thinking Levels

To implement this plan most effectively at minimal total spend, route each phase to the lowest-cost model and lowest reasoning/thinking level that reliably succeeds on the first pass (avoiding multi-turn retry loops while keeping output-billed thinking tokens under control).

### Per-Phase Routing & Thinking Level Matrix

| Phase | Target Work | Primary Model & Level | Fallback / Alternative & Level | Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 1** | `spec_loader.py`, state/prompt wiring, `--spec` CLI, unit tests | deepseek-flash: low (off-peak: $0.15/$0.60 per 1M; $0.003 cached; bump to high only if a test fails) | gpt-6.1-terra: medium ($1.00/$5.00 per 1M) | Pure file/markdown utilities with exact function signatures and test cases; low on DeepSeek is fast and cheap without overthinking boilerplate. |
| **Phase 2** | `schemas.py`, `epic.py` SQLite WAL store, `EpicCoordinator` branch stacking & pause/resume, `tests/test_epic.py` | gpt-6.2-sol: high ($2.00/$10.00 per 1M; avoid xhigh/max unless debugging a stuck failure) | gemini-helium: high ($1.50/$7.50 flat to 1M context) if prompt context exceeds 272K tokens | Highest-risk stateful systems code (idempotent resume, `load_parent_run_context` stacked `base_sha` handoffs, budget clamping). Sol at high hits near-peak accuracy without the output-token spike of xhigh/max. |
| **Phase 3** | Researcher line-range anchoring + `gate1.py` UI smoke checks | gpt-6.1-terra: medium (or deepseek-flash: low) | gpt-6.2-sol: medium | Targeted prompt refinements and small verification/config hooks; medium on Terra/Sol delivers strong instruction-following at ~4x fewer output tokens than max. |
| **Phase 4 (Backend)** | `supervisor.py` (`EpicSupervisor` async lifecycle, SSE events, SQLite `ALTER TABLE` migration), `server.py` | gpt-6.2-sol: high | gemini-helium: high (if >272K context) | Async state transitions, SSE streaming, and idempotent schema migrations benefit from high effort to catch race conditions and edge cases on the first pass. |
| **Phase 4 (Frontend)** | `NewTaskModal.tsx`, `EpicApprovalModal.tsx`, `Sidebar.tsx`, `EpicCard.tsx` | deepseek-flash: high (default) or gpt-6.1-terra: medium | gpt-6.2-sol: medium | DeepSeek has no medium tier (only low/high/max); high prevents React state and TypeScript prop mismatches while staying pennies per call off-peak. |
| **Runtime (nest-viewer validation)** | `decompose_epic()` meta-planner + Gate 2 reviews in `--single-tier` | gpt-6.2-sol: high for `decompose_epic()`, medium for Gate 2 & routine planning | gemini-helium: high for `decompose_epic()`, medium for Gate 2 | Keeps decomposition sharp on the 122 KB `app.js` monolith while cutting Gate 2 review token burn across 4–5 chained milestones to stay comfortably within the $6.00–$8.00 epic budget cap. |

### Model-Specific Thinking Level & API Guardrails

- gpt-6.2-sol (reasoning.effort: low, medium, high, xhigh, max): Rejects none. Avoid low for multi-file code (sharp quality drop) and avoid xhigh/max for routine implementation (marginal gain over high at roughly 4x the output tokens of medium). For a single-model setup across all phases, use medium for Phases 1, 3, and 4 (Frontend), and high for Phase 2 and Phase 4 (Backend). Keep prompts under 272K tokens to avoid OpenAI's 2x input / 1.5x output long-context surcharge.  
- **gpt-6.1-terra (reasoning.effort: none, low, medium, high, xhigh, max):** Stick to medium (default) for Phases 1, 3, and 4 (Frontend); drop to low only for mechanical edits or test boilerplate.  
- **gemini-helium (thinking_level: minimal, low, medium, high, xhigh):** Use high (default) for Phase 2 and Phase 4 (Backend), and medium for interactive UI/prototyping turns. Reserve xhigh strictly for a stuck race condition or complex Git-stacking bug. Best choice whenever large repo context pushes prompts past 272K tokens (flat $1.50/$7.50 pricing up to 1M tokens).  
- **deepseek-flash (reasoning_effort: low, high, max; none disables thinking):** Thinking is enabled by default at high. Use low for straightforward Python modules (Phase 1/3) and high for React/TS state wiring (Phase 4 Frontend); never use max here. When using multi-turn tool calls with DeepSeek thinking enabled, ensure the coding harness passes reasoning_content back on assistant tool-call messages to avoid API 400 errors.  
- **Model-agnostic repo invariant:** Keep all vendor/model names and thinking-level configs strictly in this plan and external runner configuration—never hardcode them in `token-tightwad` source, prompts, or tests so `test_repository_is_model_and_setup_agnostic` remains green.