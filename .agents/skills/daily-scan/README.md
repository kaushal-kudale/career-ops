# Daily Scan Skill (`/daily-scan`)

Automates the daily `career-ops` workflow: network preflight, Google Drive sync, ATS & non-ATS portal scanning, role evaluation, tailored 1-page A4 PDF generation, and pushing results back to Google Drive.

## Prerequisites

1. Create a project in your agent workspace.
2. Connect the **Google Drive** (`gdrive`) plugin in your agent workspace.
3. Create a `career-ops` folder on Google Drive and attach it as a resource in your project.
4. Add `/daily-scan` in your project automation.

## Project Setup Script

Paste the snippet below into your project's **Setup Script** setting:

```bash
#!/usr/bin/env bash
set -euo pipefail

# 1. Clone (or update) the repository into <owner>/<repo> (matches Antigravity's workspace path)
REPO_URL="${CAREER_OPS_REPO_URL:-https://github.com/kaushal-kudale/career-ops.git}"
REPO_PATH="$(echo "$REPO_URL" | sed -E 's#^(https?://[^/]+/|git@[^:]+:)##; s#\.git$##')"
if [ ! -d "$REPO_PATH/.git" ]; then
  mkdir -p "$(dirname "$REPO_PATH")"
  git clone --depth 1 --single-branch --branch main "$REPO_URL" "$REPO_PATH"
else
  git -C "$REPO_PATH" pull --ff-only
fi
cd "$REPO_PATH"

# 2. Install Node dependencies if missing
if [ ! -d node_modules ]; then
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install
fi

# 3. Ensure Playwright Chromium is installed
if ! node -e "import('playwright').then(m => process.exit(require('fs').existsSync(m.chromium.executablePath()) ? 0 : 1))" 2>/dev/null; then
  npx playwright install chromium
fi
```

## Automation Configuration

- **Prompt:** `/daily-scan`
- **Schedule:** Your preferred daily cadence (e.g., once every morning)

## Directory Structure

```text
.agents/skills/daily-scan/
├── README.md                  # Setup & automation instructions (this file)
├── SKILL.md                   # /daily-scan workflow definition
└── scripts/
    ├── preflight.mjs          # Outbound DNS/HTTPS reachability check
    ├── gdrive-sync.mjs        # Two-way core file sync + artifact push to Drive
    └── scan-non-ats.mjs       # Browser-based scan for non-ATS career pages
```

## Workflow Summary

1. **Network preflight** (`preflight.mjs`) — skips Steps 2–6 if external ATS hosts aren't reachable.
2. **Pull from Google Drive** (`gdrive-sync.mjs`) — pulls the 11 core user files.
3. **ATS scan** (`scan.mjs --since 7`) — logs to `data/last-scan.log`.
4. **Non-ATS scan** (`scan-non-ats.mjs`) — scans skipped URLs from `data/last-scan.log`, logs to `data/last-non-ats.log`.
5. **Evaluate & generate PDFs** — evaluates new roles in `data/pipeline.md` (`## Pending`) and generates 1-page A4 PDFs only for roles scoring `>= 3.5/5`.
6. **Push back to Google Drive** (`gdrive-sync.mjs`) — pushes updated tracker files, `reports/`, and `output/**/*.pdf`.
7. **Summarize** — reports results, counts, errors, and scores.
