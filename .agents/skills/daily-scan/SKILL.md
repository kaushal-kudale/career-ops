---
name: daily-scan
description: "Run the daily career-ops job scan workflow: run network preflight, sync core user files from Google Drive, scan ATS and non-ATS portals, evaluate pending roles, generate CVs, and push updated artifacts back to Google Drive. Use when invoked with /daily-scan or asked to run the daily job scan."
user-invocable: true
---

# Daily Scan

Work from the repository root (`career-ops/`). Assumes `node_modules` and Playwright Chromium have already been installed by the project setup script (see [README.md](./README.md)). Run every step in the foreground so all output, exit codes, and errors appear directly in chat:

**1. Network preflight:** Run `node .agents/skills/daily-scan/scripts/preflight.mjs --max-wait 300`. If it exits non-zero (`NETWORK_READY=false`), external ATS domains are not yet reachable on turn 1: **skip Steps 2–6 immediately**, report the preflight failure clearly so a follow-up turn can run the workflow, and proceed to Step 7 (summary).

**2. Sync core user files from Google Drive:** Verify `gdrive auth status` and run `node .agents/skills/daily-scan/scripts/gdrive-sync.mjs` to pull the 9 core user files (`reports/` and `output/**/*.pdf` are push-only by default; pass `--pull-artifacts` only if needed). `gdrive-sync.mjs` automatically retries transient Drive API `403 RATE_LIMIT_EXCEEDED` errors with exponential backoff (`5s → 10s → 20s → 30s`, max 4 retries).

**3. ATS scan:** Run `mkdir -p data && set -o pipefail && node scan.mjs --since 7 2>&1 | tee data/last-scan.log` and report the exit code. Continue to Step 4 even if it warns about partial boards or exits non-zero.

**4. Non-ATS scan:** Run `set -o pipefail && node .agents/skills/daily-scan/scripts/scan-non-ats.mjs 2>&1 | tee data/last-non-ats.log`.

**5. Evaluate & generate PDFs:** Check `## Pending` in `data/pipeline.md`. Only if there are new roles in `## Pending`: evaluate them against `cv.md`, `modes/_profile.md`, and `modes/_custom.md`, write evaluation reports to `reports/`, and generate 1-page PDF resumes named `output/{NNN}-{company}-{role}-cv-YYYY-MM-DD.pdf` using `cv.template: custom` (`node generate-pdf.mjs`) only for roles scoring >= 3.5/5 (never auto-apply or submit anything).

**6. Push back to Drive:** Run `node .agents/skills/daily-scan/scripts/gdrive-sync.mjs` to push updated tracker data, newly generated reports, and generated PDFs (`output/**/*.pdf` only) back to Google Drive, automatically rewrite `PDF`/`Report` columns in `data/applications.md` to clickable Drive links, and sort rows descending (`Date ↓ → Score ↓ → # ↓`).

**7. Summarize:** Report network preflight result (`NETWORK_READY` + attempts), Drive pull counts, ATS scan exit code + new roles (`data/last-scan.log`), non-ATS scan summary + any failed companies (`data/last-non-ats.log`), evaluations/scores, PDFs generated, and final Drive push counts.
