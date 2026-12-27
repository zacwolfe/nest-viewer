# Phase 2 Plan — Autonomous Epic / Milestone Decomposer in `token-tightwad`

**Parent plan:** `Token-Tightwad_ Autonomous Large-Task Decomposition & Epic Implementation Plan.md`  
**Target repository:** `/Users/zacwolfe/code/token-tightwad`  
**Phase:** 2 (MVP)  
**Prerequisites:** Phase 1 (`--spec` ingestion and spec snapshots)  
**Date:** 2026-12-25

---

## 1. Objective

Accept a high-level prompt and/or `--spec`, decompose the work into 2–6 ordered milestones via a meta-planner, optionally pause for human approval, and execute milestones sequentially by reusing the existing single-run workflow, `--parent-run` context handoff, and stacked integration branches.

Each milestone remains an ordinary resumable `token-tightwad` run with its own `run_id`, checkpoint thread, ledger, and Gate 2 review scoped strictly to that milestone's incremental diff.

---

## 2. Scope

### In scope

- Structured `MilestoneSpec` / `EpicPlan` schemas.
- Epic decomposer system prompt with strict decomposition heuristics.
- `decompose_epic(...)` on `LLMGateway` / `LangChainLLMGateway` (and scripted/mock gateway support for tests).
- Persistent epic store (`epics.sqlite`) and `EpicCoordinator` engine.
- Budget allocation/clamping across milestones.
- Sequential chained execution using existing parent-run/stacked-branch infrastructure.
- CLI subcommands: `epic run`, `epic resume`, `epic status`, `epic list`, `epic apply`.
- Tests including a mocked-runtime 3-milestone end-to-end epic.

### Out of scope

- Mission Control UI support (Phase 4).
- Monolith researcher line-range anchoring and UI smoke checks (Phase 3).
- Rewriting the core LangGraph single-run semantics.

---

## 3. Implementation Details

### 3.1 Schemas: `src/token_tightwad/schemas.py`

Add Pydantic models:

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

Add validation/normalization helpers as needed:

- Milestone ids are non-empty, unique, and safe for branch/run-id use.
- `depends_on` references existing milestone ids and contains no cycles.
- Ordinal order is the execution order; `depends_on` must be consistent with it or be normalized with an explicit error.
- `should_decompose=False` yields exactly 1 milestone (or normalize into one).
- Enforce `max_milestones` (default 6) at coordinator/CLI level.

### 3.2 Prompts and LLM gateway: `src/token_tightwad/prompts.py`, `src/token_tightwad/llm.py`

Add `EPIC_DECOMPOSER_SYSTEM_PROMPT` with strict heuristics:

1. **Right-size milestones:** Prefer 2–6 milestones; for small/localized tasks set `should_decompose=False` and emit 1 milestone (never over-fragment trivial work).
2. **Pure-logic-first ordering:** When the repository contains large monolithic files (provided via a `monolith_files` summary of files > 500 lines or > 25 KB), place pure unit-testable helper modules + unit tests in Milestone 1 before wiring glue into monoliths in Milestone 2+.
3. **Vertical/reviewable slices:** Every milestone must leave the repo compiling and passing tests on its own integration branch, with a Gate-2-friendly diff scope.
4. **Separate data/plumbing from UI and AI/prompt layers:** e.g. (1) pure parsers/derivations + tests → (2) upload/worker/persistence integration → (3) UI visualization group A → (4) UI visualization group B → (5) AI summary/prompt updates.
5. **Self-contained milestone objectives:** Each `MilestoneSpec.objective` must include exact requirements, field names, edge cases, and constraints from the spec so the milestone's orchestrator does not miss details.
6. **Spec section filtering:** Populate `spec_sections` with the relevant headings from the attached spec so the coordinator can compose focused per-milestone spec text.

Add:

- `build_epic_decomposer_user_prompt(...)` including:
  - task prompt
  - bounded/formatted spec text (from Phase 1 `format_spec_for_prompt` when available, including section TOC)
  - condensed `repo_map`
  - `monolith_files` inventory: path, size bytes, line count
  - requested max milestones and any constraints
- `LLMGateway.decompose_epic(system_prompt, user_prompt, **kwargs) -> StructuredCallResult[EpicPlan]` protocol method.
- `LangChainLLMGateway.decompose_epic(...)` using the configured orchestrator model with structured output and existing retry/usage-accounting patterns.
- `ScriptedLLMGateway` support for scripted `EpicPlan` results so coordinator tests run without live models.

### 3.3 Epic store and coordinator: `src/token_tightwad/epic.py`

#### Storage

Create `<repo_root>/.token-tightwad/epics.sqlite` in WAL mode.

Tables:

- `epics`:
  - `epic_id` (PK), `repo_root`, `checkpoint_db`, `prompt`
  - `spec_paths_json`, `spec_snapshot_path`
  - `status` in `planning`, `awaiting_approval`, `running`, `paused`, `completed`, `aborted`, `failed`
  - `epic_plan_json`, `budget_cap_usd`, `apply_mode`, `apply_each`
  - `base_sha`, `final_integration_branch`, `is_landed`
  - `created_at`, `updated_at`, `error_message`
- `epic_milestones`:
  - `epic_id`, `ordinal`, `milestone_id`, `title`, `spec_json`
  - `run_id` (nullable until started)
  - `status` in `pending`, `running`, `interrupted`, `accepted`, `failed`, `skipped`
  - `budget_cap_usd`, `spent_usd`
  - `integration_branch`, `tip_sha`
  - `started_at`, `completed_at`

Provide idempotent schema initialization/migration, connection handling, and row-to-dict helpers.

#### Coordinator engine: `EpicCoordinator`

Implement:

1. `plan_epic(...)`:
   - Build `repo_map` using existing helpers.
   - Detect large/monolithic files (`file_size > 25 KB` or `lines > 500`) with a dedicated helper (unit-testable, e.g. `detect_monolith_files(repo_root, ...)`).
   - Load and snapshot `--spec` docs (Phase 1 helpers; kind `"epics"`).
   - Call `llm.decompose_epic(...)`.
   - Validate DAG/ordering, clamp to `max_milestones`.
   - Normalize `budget_weight` into per-milestone `budget_cap_usd` allocations with a minimum floor, clamped to remaining epic budget.
   - Persist epic with status `awaiting_approval` unless `auto_approve=True`.
2. `run_epic(epic_id, ...)`:
   - Iterate milestones in ordinal order, skipping `accepted` and `skipped` (makes `epic resume` naturally idempotent).
   - For each milestone `M_i`:
     - Compute `parent_run_id` = most recent `accepted` milestone's `run_id`, if any.
     - Call `load_parent_run_context(repo_root, db_path, parent_run_id)` to extract compact handoff context and stacked `parent_base_sha`.
       - When `apply_each=False`, stack on `M_{i-1}`'s unlanded integration branch.
       - When `apply_each=True` and `M_{i-1}` was landed, start from `HEAD`.
     - Compose milestone `spec_text` filtered to `M_i.spec_sections` (keeping milestone prompts focused/cheap); include fallback to full spec if section matching yields nothing.
     - Invoke the standard LangGraph workflow with:
       - effective prompt/objective
       - `parent_context` and stacked `base_sha`
       - `budget_cap_usd = min(allocated_budget, remaining_epic_budget)`
       - existing `--single-tier`/run flag behavior
     - On `interrupted`: persist epic status `paused`, record milestone `run_id`/interrupted state, return cleanly with exact resume instructions.
     - On `accepted`: record `tip_sha`, `spent_usd`, optionally apply if `apply_each=True`, advance.
     - On `aborted`/failure: mark epic `paused` or `failed` so user can inspect, edit, retry, or skip `M_i` without losing earlier accepted milestones.
   - After final milestone accepted:
     - Apply final milestone's stacked integration branch according to `epic.apply_mode` (`ff`, `squash`, `worktree`, `none`) using existing apply helpers.
     - Mark epic `completed` and `is_landed=True` if applied.
3. `resume_epic(...)`:
   - Approve `awaiting_approval` epics (optionally with edited/reordered/dropped milestones).
   - Resume `paused` epics; optionally resolve an interrupted milestone run first or pass clarification/action.
   - Support `--skip-milestone`, `--new-budget`, and apply mode overrides.
4. `epic_status(...)` / `list_epics(...)` / `apply_epic(...)` helpers backing the CLI.
5. Budget invariants:
   - Total spend across milestones never exceeds the epic budget cap.
   - Remaining epic budget accounts for all recorded milestone spend.
   - Reject/clamp invalid/zero allocations.

### 3.4 CLI subcommands: `src/token_tightwad/cli.py`

Add an `epic` subcommand group:

- `token-tightwad epic run --repo <path> [--prompt "..."] [--spec <file> ...] [--budget 8.0] [--apply ff|squash|worktree|none] [--apply-each] [--auto-approve] [--single-tier] [--max-milestones 6] [--json]`
  - Plans the epic; prints proposed milestone table (`#`, `id`, `title`, `kind`, `budget`, `acceptance_criteria`).
  - Without `--auto-approve`: exit code `2` (`awaiting_approval`) and print `token-tightwad epic resume --repo <path> --epic-id <id> --approve`.
  - With `--auto-approve`: executes milestones immediately.
  - Supports `--spec` and omitted `--prompt` consistently with Phase 1.
- `token-tightwad epic resume --repo <path> [--epic-id <id>] [--approve] [--skip-milestone <mid>] [--new-budget <usd>] [--single-tier] [--apply ...]`
  - Approves awaiting epic, or resumes paused epic after interrupted milestone resolution (including `--action` / `--clarification` pass-through if applicable).
- `token-tightwad epic status --repo <path> [--epic-id <id>] [--json]`
  - Milestone table, per-milestone run IDs, statuses, spend vs epic budget, landing status.
- `token-tightwad epic list [--repo <path>] [--json]`
  - List epics for repo with status/progress/cost summary.
- `token-tightwad epic apply --repo <path> [--epic-id <id>] --mode ff|squash|worktree`

Print paths/commands clearly for paused/interrupted states; JSON output must be stable and machine-readable.

---

## 4. Tests

Add `tests/test_epic.py` covering:

1. **Schema validation:** unique ids, dependency validation, cycle rejection, `should_decompose=False` normalization.
2. **Budget allocation math:** weighted split, minimum floor, clamping to remaining epic budget, max total spend invariant.
3. **Monolith detection helper:** files > 500 lines or > 25 KB flagged; normal files not flagged.
4. **Persistent store:** schema creation, idempotent init/migration, epic/milestone updates and status transitions.
5. **Prompt/spec composition:** milestone spec filtered by `spec_sections`; fallback when no section matches.
6. **Full mock-runtime 3-milestone end-to-end epic** from a multi-section `--spec`:
   - Milestone 1 creates helper module + test.
   - Milestone 2 stacks on Milestone 1's unlanded integration branch (`base_sha == m1_tip_sha`), sees Milestone 1's file, and Gate 2 reviews only Milestone 2's incremental diff.
   - Milestone 3 interrupts for clarification → epic pauses cleanly → user resolves Milestone 3 → `epic resume` finishes Milestone 3 and fast-forward lands all 3 milestones onto `main`.
7. **CLI smoke tests** for `epic run` (`awaiting_approval` exit code 2 and `--auto-approve`), `epic status --json`, `epic list --json`, `epic apply`.
8. **Model/setup agnostic:** `test_repository_is_model_and_setup_agnostic` remains green.

Run full `pytest` suite after implementation.

---

## 5. Acceptance Criteria

- `token-tightwad epic run --repo <repo> --spec <spec>` produces a valid `EpicPlan` with 2–6 ordered milestones (or 1 when `should_decompose=False`).
- Approval gate works: paused with exit code `2` by default, proceeds with `--auto-approve` or `epic resume --approve`.
- Milestones execute sequentially through the standard workflow, stacking branches via `load_parent_run_context`; Gate 2 for `M_i` only sees `M_i`'s incremental diff.
- Interrupted milestones pause the epic cleanly; `epic resume` continues idempotently without rerunning accepted milestones.
- Epic budget cap is enforced across milestones.
- Final stacked branch lands cleanly according to `--apply`; `epic status`/`list` accurately report progress and spend.
- Existing single-run workflow behavior and all tests remain green, including model/setup agnostic check.

---

## 6. Guardrails and Notes

- **Do not rewrite the core graph:** Reuse single-run workflow, followup context loading, branch stacking, budget accounting, and apply helpers.
- **Strict workspace jailing:** Workers operate only inside `--repo`; spec snapshot lives under `.token-tightwad/epics/<epic_id>/spec.md` / `spec_bundle.json`.
- **Model/setup agnostic:** No vendor/model names or machine-specific paths in source, prompts, schemas, CLI, or tests.
- **Resumability:** Persist state transitions before/after each milestone so process restarts and human pauses recover cleanly.
- **Idempotency:** Rerunning `epic run/resume` must skip already-accepted/skipped milestones.
- **Error handling:** Clear messages for invalid plans, budget exhaustion, missing epic id, and interrupted milestone instructions.
- **Suggested implementation routing (from parent plan):** highest-risk stateful systems phase — use gpt-6.2-sol (high effort), with gemini-helium as long-context alternative if prompts exceed 272K tokens. Never hardcode these names in repo code.

---

## 7. Validation Hook for Phase 3/Reference Case

After Phases 1–2 land, the `nest-viewer` reference validation becomes possible:

```sh
token-tightwad epic run \
  --repo /Users/zacwolfe/code/nest-viewer \
  --spec "/Users/zacwolfe/Library/CloudStorage/GoogleDrive-zac.wolfe@gmail.com/My Drive/macbook_sync/nest-data-visualizer/nest-presence-and-setpoint-findings.md" \
  --prompt "Implement the Nest Takeout presence and setpoint augmentation plan (Sections 5A–5F), keeping full backward compatibility with HvacRuntime_demo.jsonl and single-file uploads." \
  --single-tier \
  --budget 6.0 \
  --apply ff
```

Expected decomposition: `m1-parsers-and-derivations`, `m2-upload-worker-persistence`, `m3-presence-ui`, `m4-setpoint-ui`, `m5-ai-summarizer`.
