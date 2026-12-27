# Phase 1 Plan — Spec Ingestion (`--spec`) in `token-tightwad`

**Parent plan:** `Token-Tightwad_ Autonomous Large-Task Decomposition & Epic Implementation Plan.md`  
**Target repository:** `/Users/zacwolfe/code/token-tightwad`  
**Phase:** 1 (MVP)  
**Prerequisite:** None (can ship independently)  
**Date:** 2026-12-25

---

## 1. Objective

Allow `token-tightwad run` (and later `token-tightwad epic run` from Phase 2) to consume one or more external markdown/text design documents directly via `--spec`, without the user manually copying/pasting the document into the prompt or polluting the target repository.

The feature must:

- Read spec files **host-side** before graph/worker invocation so workers remain strictly jailed to `--repo`.
- Snapshot specs into the target repo under `.token-tightwad/` for reproducibility.
- Inject a bounded, clearly delimited spec section into the orchestrator and local researcher prompts.
- Preserve all existing run behavior when `--spec` is not supplied.
- Remain **model- and setup-agnostic** (no vendor/model names or machine-specific paths in source, prompts, or tests).

---

## 2. Scope

### In scope

- New `spec_loader.py` module with path loading, markdown section indexing, SHA-256 fingerprinting, token estimation, prompt formatting with truncation, and snapshot persistence.
- `WorkflowState` additions for spec text and spec source list.
- Prompt builder support for an optional `spec_text` block in orchestrator and researcher prompts.
- `--spec` repeatable CLI option on `run`; `--prompt` becomes optional when `--spec` is supplied.
- Unit and CLI-level tests.

### Out of scope

- Epic/milestone decomposition (Phase 2).
- Monolith line-range anchoring (Phase 3).
- UI attachment of specs (Phase 4).
- Remote URL fetching or PDF/docx parsing (only local markdown/text files).

---

## 3. Implementation Details

### 3.1 New module: `src/token_tightwad/spec_loader.py`

Implement:

```python
def load_spec_documents(
    spec_paths: Sequence[str | Path],
    *,
    max_chars_per_doc: int = 40_000,
    max_total_chars: int = 80_000,
) -> list[dict[str, Any]]:
    ...
```

Behavior:

1. Resolve each path on the host (`Path(path).expanduser().resolve()`).
2. Raise a clear `ValueError` when a path is missing, is a directory, or is unreadable.
3. Read UTF-8 text; handle empty files with a clear error (or explicit empty-doc metadata, chosen consistently and tested).
4. Enforce `max_chars_per_doc` and `max_total_chars`; metadata must record truncation (`char_count`, `original_char_count`, `truncated`).
5. Parse markdown headings `#`, `##`, `###` into a lightweight section index. Ignore heading-like lines inside fenced code blocks.

Each returned document dict should contain at least:

```python
{
    "path": str(resolved_path),
    "filename": resolved_path.name,
    "sha256": "<hex digest of full source bytes>",
    "text": "<possibly truncated raw text>",
    "char_count": int,
    "estimated_tokens": int,
    "sections": [
        {"heading": str, "level": int, "char_len": int, "preview": str}
    ],
}
```

Implement a deterministic token estimate helper (e.g. `max(1, char_count // 4)`) used consistently in trimming and formatting.

Implement:

```python
def snapshot_spec_bundle(
    repo_root: Path,
    run_or_epic_id: str,
    docs: list[dict[str, Any]],
    *,
    kind: Literal["runs", "epics"] = "runs",
) -> Path:
    ...
```

Behavior:

- Write to `<repo_root>/.token-tightwad/<kind>/<id>/spec_bundle.json` and a human-readable `spec.md` combining all docs with source headers/digests.
- Create parent directories as needed; write atomically (temp file + replace).
- Do not fail if files already exist for the same id; overwrite deterministically for resumed/retried runs.
- Return the bundle path (directory or JSON path; keep one consistent contract and use it in callers/tests).

Implement:

```python
def format_spec_for_prompt(
    docs: Sequence[Mapping[str, Any]],
    *,
    max_tokens: int = 6_000,
) -> str:
    ...
```

Behavior:

- When the total estimated tokens fit within `max_tokens`, render the specs in full under `## Attached Specification`, with per-document source filename and heading structure preserved.
- When over budget, render the full section table of contents first, then as many relevant/leading sections as fit, followed by an explicit truncation notice explaining that the full snapshot is preserved in the repo spec bundle.
- Always include clear start/end delimiters so the model can distinguish spec text from the task prompt and repo map.
- Return an empty string when `docs` is empty.

### 3.2 State wiring: `src/token_tightwad/state.py`

- Add to `WorkflowState`:
  - `spec_text: NotRequired[str | None]`
  - `spec_sources: NotRequired[list[str]]`
- Extend `make_initial_state(...)` with optional parameters (preserving existing positional/keyword compatibility):
  - `spec_text: str | None = None`
  - `spec_sources: list[str] | None = None`
- Initialize `spec_text` and `spec_sources` in returned state.

### 3.3 Prompt wiring: `src/token_tightwad/prompts.py`

- Add optional `spec_text: str | None = None` to:
  - `build_orchestrator_user_prompt(...)`
  - `build_researcher_user_prompt(...)`
- Inject the formatted spec block **after** `## Task Prompt` and **before** `## Prior Run Context` / `## Repository Map`.
- Keep output byte-identical when `spec_text` is `None` or empty.
- Add a brief instruction that the attached specification is authoritative context and that requirements must not be invented beyond it.

### 3.4 Node wiring

- `src/token_tightwad/nodes/orchestrator.py`: pass `spec_text=state.get("spec_text")` into `build_orchestrator_user_prompt(...)`.
- `src/token_tightwad/nodes/researcher.py`: pass `spec_text=state.get("spec_text")` into `build_researcher_user_prompt(...)`.

### 3.5 CLI wiring: `src/token_tightwad/cli.py`

On the `run` subcommand:

- Add `--spec` with `action="append"`, `default=None`, help text for repeatable external spec paths.
- Make `--prompt` no longer unconditionally `required=True`:
  - When `--spec` is provided and `--prompt` is omitted/blank, default the prompt to:
    `"Implement the changes described in the attached specification."`
  - When neither `--prompt` nor `--spec` is provided, fail with a clear parser/usage error.
  - Keep validation explicit so existing `--prompt`-only calls behave unchanged.
- In `_handle_run(...)`:
  1. Load specs using `load_spec_documents(args.spec)`.
  2. Resolve the effective run id (existing run-id resolution order), then call `snapshot_spec_bundle(repo_root, run_id, docs, kind="runs")`.
  3. Format prompt text using `format_spec_for_prompt(docs)`.
  4. Pass `spec_text` and `spec_sources=[d["path"] for d in docs]` into `make_initial_state(...)`.
  5. Store snapshot path in run metadata/logging if the existing run metadata supports it; at minimum print/log the snapshot location once.
- Ensure `run` flags/config validation paths do not reject a missing `--prompt` when `--spec` is present.

---

## 4. Tests

Add `tests/test_spec_loader.py` covering:

1. **Missing/unreadable file:** raises `ValueError` with path in message.
2. **Section indexing:** parses `#`, `##`, `###`, ignores headings inside fenced code blocks, records heading/level/char length/preview.
3. **Digest and metadata:** SHA-256 matches file bytes; filename/char_count/estimated_tokens populated.
4. **Per-doc and total truncation caps:** text is truncated safely, metadata reports original vs retained lengths.
5. **Snapshot persistence:** `snapshot_spec_bundle` writes `spec_bundle.json` and `spec.md` under `.token-tightwad/runs/<id>/`; reloading JSON preserves docs/digests.
6. **Prompt formatting:**
   - Fits under cap → full text present under `## Attached Specification`.
   - Exceeds cap → table of contents + truncation notice + retained sections.
   - Empty docs → empty string.
7. **Prompt builder injection order:** spec appears after `## Task Prompt` and before `## Repository Map` / `## Prior Run Context`; omitted spec leaves prior output unchanged.
8. **CLI prompt injection test:** invoking `run_cli(["run", "--repo", tmp_repo, "--spec", spec_file, ...])` with a mocked/scripted runtime/gateway reaches initial state with `spec_text`/`spec_sources` populated and the default prompt when `--prompt` is omitted.
9. **Error case:** neither `--prompt` nor `--spec` produces usage error.

Relevant existing suites to keep green:

- `tests/test_phase1_core.py`
- `tests/test_followup.py`
- `tests/test_pi_configs.py` including `test_repository_is_model_and_setup_agnostic`
- Full `pytest` suite

---

## 5. Acceptance Criteria

- `token-tightwad run --repo <repo> --spec <path>` works with no `--prompt`, and with repeatable `--spec` flags.
- Spec is snapshotted under `<repo>/.token-tightwad/runs/<run_id>/` and reproducible after the original file moves/changes.
- Orchestrator and researcher prompts contain the bounded spec block in the documented order.
- Workers remain jailed to `--repo`; no worker tool gains access to host spec paths.
- Oversized specs are truncated with an explicit notice and a full snapshot remains available in-repo.
- Existing runs without `--spec` are behaviorally unchanged.
- `pytest` passes, including `test_repository_is_model_and_setup_agnostic`.

---

## 6. Guardrails and Notes

- **Model/setup agnostic:** Do not embed model names, provider names, or machine-specific paths in `spec_loader.py`, prompts, CLI help, or tests. Fixtures must use `tmp_path` and generic names.
- **Prompt budget discipline:** Default caps (`max_chars_per_doc=40_000`, `max_total_chars=80_000`, `max_tokens=6_000`) must be configurable via function parameters; callers may later expose flags if needed.
- **Encoding:** Read/write UTF-8 with explicit `errors` handling that surfaces a clear error rather than silently mangling content.
- **Backward compatibility:** `make_initial_state`, prompt builders, and CLI calls that omit spec arguments must continue to behave exactly as before.
- **Suggested implementation routing (from parent plan):** low-cost fast model such as deepseek-flash (off-peak) or gpt-6.1-terra; this phase has explicit signatures and low ambiguity.
