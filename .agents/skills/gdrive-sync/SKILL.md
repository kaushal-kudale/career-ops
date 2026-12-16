---
name: gdrive-sync
description: "Sync career-ops inputs and scan outputs with Google Drive using rclone (`pull` or `push`). Use when the user asks to pull from or push to Google Drive."
arguments: action
user-invocable: true
argument-hint: "[pull | push]"
license: MIT
---

# gdrive-sync: Google Drive Pull & Push

Syncs `career-ops` state with Google Drive via [gdrive-sync.mjs](./scripts/gdrive-sync.mjs), matching the pull and push steps from the legacy `daily-career-ops` workflow.

## Project Root Resolution

Locate `PROJECT_ROOT` by starting from this `SKILL.md` directory and walking upward to the nearest directory containing `AGENTS.md` and `package.json`. Run every command below from `PROJECT_ROOT`.

## Direction Selection

Determine the action from `$action` or the user's request:

- **`pull`** — downloads from `gdrive:` into the local data root (`getCareerOpsRoot()`):
  - `cv.md`
  - `portals.yml`
  - `config/`
  - `data/`
  - `jds/`
  - `reports/`
  Missing remote items warn and continue without failing the pull.
- **`push`** — uploads from `{DATA_ROOT}/data/` to `gdrive:data/` (these four files) and `{DATA_ROOT}/portals.yml` to `gdrive:`:
  - `data/pipeline.md`
  - `data/scan-history.tsv`
  - `data/scan-runs.tsv`
  - `data/portal-health.tsv`
  - `portals.yml`
- **Unclear / no direction specified** — ask the user whether they want to `pull` or `push` before running anything.

## Required Credentials

The script authenticates using Google Service Account environment variables:
- `GDRIVE_FOLDER_ID` — target Google Drive folder ID
- `GDRIVE_SA_KEY` — service account JSON key text (written to a temporary file and deleted on exit), or `GDRIVE_SERVICE_ACCOUNT_FILE` pointing to an existing JSON key file

If either credential is missing, tell the user which environment variable is missing and stop without retrying.

## Execution

Run the matching command from `PROJECT_ROOT`:

```bash
node .agents/skills/gdrive-sync/scripts/gdrive-sync.mjs pull
```

or

```bash
node .agents/skills/gdrive-sync/scripts/gdrive-sync.mjs push
```

`scripts/gdrive-sync.mjs` checks for `rclone` and installs it automatically via `apt-get` if missing, then reports the transfer summary.
