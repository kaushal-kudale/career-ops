#!/usr/bin/env node
/**
 * gdrive-sync.mjs — Sync career-ops user files with Google Drive via the `gdrive` plugin CLI (core files two-way; reports/ & output/ PDFs push-only by default).
 *
 * Uses Antigravity's OAuth-backed `gdrive` plugin CLI (no extra API keys or
 * folder ID env vars needed).
 *
 * Locates the target Drive folder dynamically by searching for a folder named
 * `career-ops` via `gdrive readonly ls --json`.
 *
 * Syncs:
 *   - 9 fixed-name core files (two-way newest-wins):
 *       cv.md, portals.yml, config/profile.yml,
 *       modes/_profile.md, modes/_custom.md,
 *       data/applications.md, data/pipeline.md, data/scan-history.tsv,
 *       data/templates/cv-template.custom.html
 *   - Evaluation reports under reports/ and PDFs only under output/ (push-only
 *     by default; pass --pull-artifacts to also download them; excludes
 *     .gitkeep, *.bak*, .env*, *.tmp, and *.overflow.pdf)
 *
 * Note: this script and its companion daily-scan scripts live in
 * .agents/skills/daily-scan/scripts/ in the repository.
 *
 * Never auto-deletes files on either side.
 *
 * Usage:
 *   node .agents/skills/daily-scan/scripts/gdrive-sync.mjs
 *   node .agents/skills/daily-scan/scripts/gdrive-sync.mjs --pull-artifacts
 *   node .agents/skills/daily-scan/scripts/gdrive-sync.mjs --dry-run
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, posix } from 'node:path';
import { hasFlag, validateFlags } from '../../../../lib/cli-flags.mjs';
import { isMainModule } from '../../../../lib/is-main-module.mjs';
import { getCareerOpsRoot } from '../../../../path-resolver.mjs';

export const DEFAULT_FOLDER_NAME = 'career-ops';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const TIMESTAMP_TOLERANCE_MS = 1000;

export const SYNC_FILES = [
  'cv.md',
  'portals.yml',
  'config/profile.yml',
  'modes/_profile.md',
  'modes/_custom.md',
  'data/applications.md',
  'data/pipeline.md',
  'data/scan-history.tsv',
  'data/templates/cv-template.custom.html',
];

const SYNC_FILE_SET = new Set(SYNC_FILES);

export const SYNC_DIRS = ['reports', 'output'];

export const USAGE = `Usage: node .agents/skills/daily-scan/scripts/gdrive-sync.mjs [--pull-artifacts] [--dry-run]

Two-way newest-wins sync of core career-ops user files with the "career-ops"
Google Drive folder using the Antigravity \`gdrive\` plugin CLI (never auto-deletes).
Generated artifacts under reports/ and output/ are push-only by default.

Synced files:
  ${SYNC_FILES.join('\n  ')}
  reports/**       (push-only by default; excluding .gitkeep, *.bak*, .env*, *.tmp)
  output/**/*.pdf  (push-only by default; excluding *.overflow.pdf, *.bak*, .env*, *.tmp)

Authentication:
  Uses the connected Antigravity Google Drive plugin (\`gdrive auth status\`).

Options:
  --pull-artifacts              Also download missing/newer reports/ and output/ PDFs from Drive
  --dry-run                     Preview transfers without modifying local or remote files
  -h, --help                    Show this help message`;

export const KNOWN_FLAGS = ['--pull-artifacts', '--dry-run', '--help', '-h'];

/**
 * Parse and validate CLI arguments.
 *
 * @param {string[]} args
 * @returns {{ dryRun: boolean, pullArtifacts: boolean }}
 */
export function parseArgs(args) {
  validateFlags(args, KNOWN_FLAGS, USAGE, {
    valueFlags: [],
    requireOperand: true,
    rejectPositionals: true,
    usageExitCode: 2,
  });
  return {
    dryRun: hasFlag(args, '--dry-run'),
    pullArtifacts: hasFlag(args, '--pull-artifacts'),
  };
}

/**
 * Return true if a relative POSIX path belongs to an artifact directory (reports/ or output/).
 *
 * @param {string} relPath
 * @returns {boolean}
 */
export function isArtifactRelPath(relPath) {
  const normalized = relPath.replaceAll('\\', '/').replace(/^\/+/, '');
  return SYNC_DIRS.some((dir) => normalized.startsWith(`${dir}/`));
}

/**
 * Return true if a relative POSIX path belongs in the sync scope.
 *
 * @param {string} relPath
 * @returns {boolean}
 */
export function isSyncableRelPath(relPath) {
  const normalized = relPath.replaceAll('\\', '/').replace(/^\/+/, '');
  if (!normalized) return false;
  if (SYNC_FILE_SET.has(normalized)) return true;

  const inSyncDir = SYNC_DIRS.some((dir) => normalized.startsWith(`${dir}/`));
  if (!inSyncDir) return false;

  const name = posix.basename(normalized);
  if (name === '.gitkeep') return false;
  if (name === '.env' || name.startsWith('.env.')) return false;
  if (name.endsWith('.tmp')) return false;
  if (name.endsWith('.overflow.pdf')) return false;
  if (name.endsWith('.bak') || name.includes('.bak-')) return false;
  if (normalized.startsWith('output/') && !name.toLowerCase().endsWith('.pdf')) return false;

  return true;
}

/**
 * Parse a JSON array/object returned by `gdrive ... --json`.
 *
 * @param {string} raw
 * @returns {any}
 */
function parseJsonOutput(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return [];
  return JSON.parse(trimmed);
}

/**
 * Extract the created/uploaded Drive file or folder ID from `gdrive mutate` output.
 * Supports both JSON (`{"id":"..."}`) and text (`... (ID: ...)`).
 *
 * @param {string} raw
 * @returns {string}
 */
export function parseCreatedId(raw) {
  const text = String(raw ?? '').trim();
  if (!text) {
    throw new Error('Could not parse Drive ID from empty gdrive output.');
  }
  try {
    const parsed = JSON.parse(text);
    const id = parsed?.id ?? parsed?.file?.id;
    if (typeof id === 'string' && id.trim()) return id.trim();
  } catch {
    // Fall through to text format parser.
  }
  const match = text.match(/\(ID:\s*([^)\s]+)\)/i);
  if (match?.[1]) return match[1].trim();
  throw new Error(`Could not parse Drive ID from gdrive output: ${text}`);
}

export const RATE_LIMIT_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000];
const RATE_LIMIT_RE = /RATE_LIMIT_EXCEEDED|rateLimitExceeded|defaultPerMinutePerProject|403:\s*Quota exceeded/i;

/**
 * Return true if a `gdrive` error message indicates a transient API rate limit / quota hit.
 *
 * @param {string} detail
 * @returns {boolean}
 */
export function isRateLimitError(detail) {
  return RATE_LIMIT_RE.test(String(detail ?? ''));
}

/**
 * Synchronous sleep without spawning a shell subprocess.
 *
 * @param {number} ms
 */
function defaultSleepMs(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Default executor wrapper for the `gdrive` CLI, with automatic exponential
 * backoff retries on transient Drive API 403 rate-limit errors.
 *
 * @param {string[]} args
 * @param {{
 *   spawnFn?: typeof spawnSync,
 *   sleepFn?: (ms: number) => void,
 *   retryDelaysMs?: number[],
 *   warn?: (msg: string) => void,
 * }} [options]
 * @returns {string}
 */
export function defaultExecGdrive(
  args,
  {
    spawnFn = spawnSync,
    sleepFn = defaultSleepMs,
    retryDelaysMs = RATE_LIMIT_RETRY_DELAYS_MS,
    warn = (msg) => console.error(msg),
  } = {},
) {
  const maxRetries = retryDelaysMs.length;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = spawnFn('gdrive', args, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.error) throw res.error;
    if (res.status === 0) {
      const stdout = res.stdout ?? '';
      const stderr = res.stderr ?? '';
      return args.includes('--json') ? stdout : `${stdout}${stderr}`;
    }

    const detail = (res.stderr || res.stdout || '').trim();
    if (isRateLimitError(detail) && attempt < maxRetries) {
      const delayMs = retryDelaysMs[attempt];
      const delaySec = Math.round(delayMs / 1000);
      warn(
        `  [gdrive-retry] rate limited on "gdrive ${args.slice(0, 2).join(' ')}" (attempt ${attempt + 1}/${maxRetries + 1}); retrying in ${delaySec}s...`,
      );
      sleepFn(delayMs);
      continue;
    }

    throw new Error(`gdrive ${args.join(' ')} failed (exit ${res.status})${detail ? `: ${detail}` : ''}`);
  }
}

/**
 * Verify that the `gdrive` CLI is installed and authenticated.
 *
 * @param {(args: string[]) => string} [execFn]
 */
export function checkGdriveAuth(execFn = defaultExecGdrive) {
  let out;
  try {
    out = execFn(['auth', 'status']);
  } catch (err) {
    throw new Error(
      `gdrive CLI is unavailable or not logged in. Connect the Google Drive plugin in Antigravity. (${err.message})`,
    );
  }
  const statusText = String(out ?? '');
  if (/\bnot\s+logged\s+in\b/i.test(statusText) || !/\blogged\s+in\b/i.test(statusText)) {
    throw new Error(
      'Google Drive plugin is not logged in. Connect the Google Drive plugin in Antigravity and retry.',
    );
  }
}

/**
 * Dynamically locate the target Drive root folder by name (no hardcoded folder ID).
 *
 * @param {string} [folderName]
 * @param {(args: string[]) => string} [execFn]
 * @returns {string}
 */
export function findRootFolder(folderName = DEFAULT_FOLDER_NAME, execFn = defaultExecGdrive) {
  const items = parseJsonOutput(execFn(['readonly', 'ls', '--json']));
  const matches = (Array.isArray(items) ? items : []).filter(
    (item) => item?.mimeType === FOLDER_MIME && item?.name === folderName && typeof item?.id === 'string',
  );

  if (matches.length === 0) {
    throw new Error(
      `No "${folderName}" folder is accessible via the Google Drive plugin. Share/attach your "${folderName}" folder in Antigravity and retry.`,
    );
  }
  if (matches.length > 1) {
    const ids = matches.map((m) => m.id).join(', ');
    throw new Error(
      `Multiple "${folderName}" folders are accessible via the Google Drive plugin (${ids}). Keep only one accessible or rename the duplicate.`,
    );
  }
  return matches[0].id;
}

/**
 * Recursively list syncable files and existing folders inside the Drive root folder.
 *
 * @param {string} rootFolderId
 * @param {(args: string[]) => string} [execFn]
 * @returns {{ files: Map<string, { id: string, name: string, modifiedMs: number, size: number, parentId: string }>, folders: Map<string, string> }}
 */
export function listRemoteFiles(rootFolderId, execFn = defaultExecGdrive) {
  const files = new Map();
  const folders = new Map([['', rootFolderId]]);

  const walk = (folderId, relPrefix) => {
    const items = parseJsonOutput(execFn(['readonly', 'ls', folderId, '--json']));
    for (const item of Array.isArray(items) ? items : []) {
      if (!item?.id || !item?.name) continue;
      const relPath = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      if (item.mimeType === FOLDER_MIME) {
        folders.set(relPath, item.id);
        walk(item.id, relPath);
        continue;
      }
      if (!isSyncableRelPath(relPath)) continue;
      const modifiedMs = item.modifiedTime ? Date.parse(item.modifiedTime) : 0;
      files.set(relPath, {
        id: item.id,
        name: item.name,
        modifiedMs: Number.isFinite(modifiedMs) ? modifiedMs : 0,
        size: Number(item.size ?? 0),
        parentId: folderId,
      });
    }
  };

  walk(rootFolderId, '');
  return { files, folders };
}

/**
 * Collect syncable local files under `dataRoot`.
 *
 * @param {string} dataRoot
 * @returns {Map<string, { absPath: string, modifiedMs: number, size: number }>}
 */
export function listLocalFiles(dataRoot) {
  const files = new Map();

  for (const relPath of SYNC_FILES) {
    const absPath = join(dataRoot, ...relPath.split('/'));
    if (!existsSync(absPath)) continue;
    const st = statSync(absPath);
    if (!st.isFile()) continue;
    files.set(relPath, {
      absPath,
      modifiedMs: st.mtimeMs,
      size: st.size,
    });
  }

  const walkDir = (absDir, relPrefix) => {
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const relPath = `${relPrefix}/${entry.name}`;
      const absPath = join(absDir, entry.name);
      if (entry.isDirectory()) {
        walkDir(absPath, relPath);
      } else if (entry.isFile() && isSyncableRelPath(relPath)) {
        const st = statSync(absPath);
        files.set(relPath, {
          absPath,
          modifiedMs: st.mtimeMs,
          size: st.size,
        });
      }
    }
  };

  for (const dir of SYNC_DIRS) {
    walkDir(join(dataRoot, dir), dir);
  }

  return files;
}

/**
 * Compute a safe newest-wins sync plan (never deletes).
 * Core files sync both ways; reports/ and output/ are push-only unless pullArtifacts is true.
 *
 * @param {Map<string, { absPath: string, modifiedMs: number, size: number }>} localFiles
 * @param {Map<string, { id: string, name: string, modifiedMs: number, size: number, parentId: string }>} remoteFiles
 * @param {number} [toleranceMs]
 * @param {{ pullArtifacts?: boolean }} [options]
 * @returns {{
 *   toDownload: Array<{ relPath: string, id: string, remoteModifiedMs: number, reason: 'missing-local' | 'remote-newer' }>,
 *   toUpload: Array<{ relPath: string, absPath: string, localModifiedMs: number }>,
 *   toUpdate: Array<{ relPath: string, id: string, absPath: string, localModifiedMs: number, remoteModifiedMs: number }>,
 *   inSync: string[],
 * }}
 */
export function planSync(
  localFiles,
  remoteFiles,
  toleranceMs = TIMESTAMP_TOLERANCE_MS,
  { pullArtifacts = false } = {},
) {
  const toDownload = [];
  const toUpload = [];
  const toUpdate = [];
  const inSync = [];

  const allPaths = new Set([...localFiles.keys(), ...remoteFiles.keys()]);
  for (const relPath of [...allPaths].sort()) {
    const local = localFiles.get(relPath);
    const remote = remoteFiles.get(relPath);
    const skipPull = !pullArtifacts && isArtifactRelPath(relPath);

    if (remote && !local) {
      if (skipPull) continue;
      toDownload.push({
        relPath,
        id: remote.id,
        remoteModifiedMs: remote.modifiedMs,
        reason: 'missing-local',
      });
    } else if (local && !remote) {
      toUpload.push({
        relPath,
        absPath: local.absPath,
        localModifiedMs: local.modifiedMs,
      });
    } else if (local && remote) {
      if (remote.modifiedMs > local.modifiedMs + toleranceMs) {
        if (skipPull) continue;
        toDownload.push({
          relPath,
          id: remote.id,
          remoteModifiedMs: remote.modifiedMs,
          reason: 'remote-newer',
        });
      } else if (local.modifiedMs > remote.modifiedMs + toleranceMs) {
        toUpdate.push({
          relPath,
          id: remote.id,
          absPath: local.absPath,
          localModifiedMs: local.modifiedMs,
          remoteModifiedMs: remote.modifiedMs,
        });
      } else {
        inSync.push(relPath);
      }
    }
  }

  return { toDownload, toUpload, toUpdate, inSync };
}

/**
 * Ensure a relative Drive folder path exists, creating missing parent folders on demand.
 *
 * @param {string} relDir
 * @param {Map<string, string>} folders
 * @param {(args: string[]) => string} [execFn]
 * @returns {string}
 */
export function ensureRemoteFolder(relDir, folders, execFn = defaultExecGdrive) {
  const cleanDir = relDir === '.' ? '' : relDir.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  if (folders.has(cleanDir)) return folders.get(cleanDir);

  const parentDir = posix.dirname(cleanDir);
  const parentId = ensureRemoteFolder(parentDir === '.' ? '' : parentDir, folders, execFn);
  const name = basename(cleanDir);
  const out = execFn(['mutate', 'mkdir', name, '--parent', parentId]);
  const createdId = parseCreatedId(out);
  folders.set(cleanDir, createdId);
  return createdId;
}

/**
 * Align a local file's mtime with the remote Drive `modifiedTime` so re-runs are idempotent.
 *
 * @param {string} absPath
 * @param {number} modifiedMs
 */
function alignLocalMtime(absPath, modifiedMs) {
  if (!Number.isFinite(modifiedMs) || modifiedMs <= 0) return;
  const date = new Date(modifiedMs);
  utimesSync(absPath, date, date);
}

/**
 * Fetch the authoritative `modifiedTime` (epoch ms) for a Drive file.
 *
 * @param {string} fileId
 * @param {(args: string[]) => string} execFn
 * @returns {number}
 */
function fetchRemoteModifiedMs(fileId, execFn) {
  try {
    const info = parseJsonOutput(execFn(['readonly', 'info', fileId, '--json']));
    const ms = info?.modifiedTime ? Date.parse(info.modifiedTime) : 0;
    return Number.isFinite(ms) ? ms : 0;
  } catch {
    return 0;
  }
}

/**
 * Build a map of 3-digit report number -> most recently modified Drive file ID
 * for files directly under `reports/` or `output/`.
 *
 * @param {Map<string, { id: string, name: string, modifiedMs: number, size: number, parentId: string }>} remoteFiles
 * @param {'reports'|'output'} prefix
 * @returns {Map<string, string>}
 */
function buildArtifactIdMap(remoteFiles, prefix) {
  const best = new Map();
  const re = new RegExp(`^${prefix}/(\\d{3})-`);
  for (const [relPath, meta] of remoteFiles) {
    const match = relPath.match(re);
    if (!match || !meta?.id) continue;
    if (prefix === 'output' && !relPath.toLowerCase().endsWith('.pdf')) continue;
    const key = match[1];
    const prev = best.get(key);
    if (!prev || (meta.modifiedMs || 0) >= prev.modifiedMs) {
      best.set(key, { id: meta.id, modifiedMs: meta.modifiedMs || 0 });
    }
  }
  return new Map([...best.entries()].map(([k, v]) => [k, v.id]));
}

/**
 * Rewrite `PDF` and `Report` columns in data/applications.md to clickable
 * Google Drive links (`[✅](driveUrl)` and `[NNN](driveUrl)`).
 *
 * @param {string} dataRoot
 * @param {Map<string, { id: string, name: string, modifiedMs: number, size: number, parentId: string }>} remoteFiles
 * @returns {{ changed: boolean, updatedReports: number, updatedPdfs: number }}
 */
export function rewriteApplicationDriveLinks(dataRoot, remoteFiles) {
  const appPath = join(dataRoot, 'data', 'applications.md');
  if (!existsSync(appPath)) return { changed: false, updatedReports: 0, updatedPdfs: 0 };

  const reportByNum = buildArtifactIdMap(remoteFiles, 'reports');
  const pdfByNum = buildArtifactIdMap(remoteFiles, 'output');
  const driveUrl = (id) => `https://drive.google.com/file/d/${id}/view`;

  const raw = readFileSync(appPath, 'utf8');
  let updatedReports = 0;
  let updatedPdfs = 0;

  const updated = raw.split('\n').map((line) => {
    if (!line.startsWith('|')) return line;
    const cols = line.split('|');
    if (cols.length !== 12) return line;
    const num = Number((cols[1] || '').trim());
    if (!Number.isInteger(num) || num <= 0) return line;
    const key = String(num).padStart(3, '0');

    const reportId = reportByNum.get(key);
    if (reportId) {
      const nextReport = ` [${key}](${driveUrl(reportId)}) `;
      if (cols[8] !== nextReport) {
        cols[8] = nextReport;
        updatedReports++;
      }
    }

    const pdfId = pdfByNum.get(key);
    if (cols[7].includes('✅') && pdfId) {
      const nextPdf = ` [✅](${driveUrl(pdfId)}) `;
      if (cols[7] !== nextPdf) {
        cols[7] = nextPdf;
        updatedPdfs++;
      }
    }

    return cols.join('|');
  }).join('\n');

  if (updated === raw) return { changed: false, updatedReports: 0, updatedPdfs: 0 };
  writeFileSync(appPath, updated);
  return { changed: true, updatedReports, updatedPdfs };
}

/**
 * Sort data rows of the main `# | Date | ... | Score | ...` table in
 * data/applications.md in descending order: Date desc -> Score desc -> # desc.
 * Leaves non-table text, header, separator, and trailing notes untouched.
 *
 * @param {string} dataRoot
 * @returns {{ changed: boolean, rowCount: number }}
 */
export function sortApplicationRowsDesc(dataRoot) {
  const appPath = join(dataRoot, 'data', 'applications.md');
  if (!existsSync(appPath)) return { changed: false, rowCount: 0 };

  const raw = readFileSync(appPath, 'utf8');
  const lines = raw.split('\n');
  const sepRe = /^\|(?:\s*:?-+:?\s*\|)+\s*$/;

  let headerIdx = -1;
  let numCol = -1;
  let dateCol = -1;
  let scoreCol = -1;

  for (let i = 0; i < lines.length - 1; i++) {
    if (!lines[i].startsWith('|') || !sepRe.test(lines[i + 1])) continue;
    const headers = lines[i].split('|').map((s) => s.trim().toLowerCase());
    const nIdx = headers.indexOf('#');
    const dIdx = headers.indexOf('date');
    const sIdx = headers.indexOf('score');
    if (nIdx !== -1 && dIdx !== -1 && sIdx !== -1) {
      headerIdx = i;
      numCol = nIdx;
      dateCol = dIdx;
      scoreCol = sIdx;
      break;
    }
  }

  if (headerIdx === -1) return { changed: false, rowCount: 0 };

  const start = headerIdx + 2;
  let end = start;
  while (end < lines.length && lines[end].startsWith('|')) end++;
  const rowCount = end - start;
  if (rowCount <= 1) return { changed: false, rowCount };

  const isoDateRe = /^\d{4}-\d{2}-\d{2}$/;
  const decorated = lines.slice(start, end).map((line, idx) => {
    const cols = line.split('|');
    const dateRaw = (cols[dateCol] || '').trim();
    const date = isoDateRe.test(dateRaw) ? dateRaw : '';
    const parsedScore = parseFloat((cols[scoreCol] || '').trim());
    const score = Number.isNaN(parsedScore) ? -Infinity : parsedScore;
    const parsedNum = parseInt((cols[numCol] || '').trim(), 10);
    const num = Number.isNaN(parsedNum) ? -Infinity : parsedNum;
    return { line, idx, date, score, num };
  });

  decorated.sort((a, b) => {
    if (a.date !== b.date) {
      if (!a.date) return 1;
      if (!b.date) return -1;
      return b.date.localeCompare(a.date);
    }
    if (a.score !== b.score) return b.score - a.score;
    if (a.num !== b.num) return b.num - a.num;
    return a.idx - b.idx;
  });

  const sorted = decorated.map((d) => d.line);
  const unchanged = sorted.every((line, i) => line === lines[start + i]);
  if (unchanged) return { changed: false, rowCount };

  lines.splice(start, rowCount, ...sorted);
  writeFileSync(appPath, lines.join('\n'));
  return { changed: true, rowCount };
}

/**
 * Run a safe sync between Google Drive (`rootFolderId`) and `dataRoot`.
 * Core files sync both ways; reports/ and output/ are push-only unless pullArtifacts is true.
 *
 * @param {string} dataRoot
 * @param {string} rootFolderId
 * @param {{ dryRun?: boolean, pullArtifacts?: boolean, toleranceMs?: number, execFn?: (args: string[]) => string, log?: (msg: string) => void }} [options]
 */
export function runSync(
  dataRoot,
  rootFolderId,
  {
    dryRun = false,
    pullArtifacts = false,
    toleranceMs = TIMESTAMP_TOLERANCE_MS,
    execFn = defaultExecGdrive,
    log = console.log,
  } = {},
) {
  mkdirSync(dataRoot, { recursive: true });
  const modeNote = dryRun ? ' (dry-run)' : '';

  const localFiles = listLocalFiles(dataRoot);
  const { files: remoteFiles, folders } = listRemoteFiles(rootFolderId, execFn);
  const plan = planSync(localFiles, remoteFiles, toleranceMs, { pullArtifacts });

  const pullNote = pullArtifacts ? '' : ' (core files only; reports/ and output/ are push-only)';
  log(`Step 1/2: Drive -> ${dataRoot}${modeNote}${pullNote}`);
  if (plan.toDownload.length === 0) {
    log('  (nothing to download)');
  } else {
    for (const item of plan.toDownload) {
      const destPath = join(dataRoot, ...item.relPath.split('/'));
      if (dryRun) {
        log(`  [dry-run] download ${item.relPath} (${item.reason})`);
        continue;
      }
      mkdirSync(dirname(destPath), { recursive: true });
      execFn(['readonly', 'download', item.id, '--out', destPath]);
      alignLocalMtime(destPath, item.remoteModifiedMs);
      log(`  downloaded ${item.relPath} (${item.reason})`);
    }
  }

  log(`Step 2/2: ${dataRoot} -> Drive${modeNote}`);
  if (plan.toUpload.length === 0 && plan.toUpdate.length === 0) {
    log('  (nothing to upload)');
  } else {
    for (const item of plan.toUpdate) {
      if (dryRun) {
        log(`  [dry-run] update ${item.relPath} (local-newer)`);
        continue;
      }
      execFn(['mutate', 'update', item.id, item.absPath]);
      const remoteMs = fetchRemoteModifiedMs(item.id, execFn);
      alignLocalMtime(item.absPath, remoteMs);
      const prev = remoteFiles.get(item.relPath);
      if (prev) remoteFiles.set(item.relPath, { ...prev, modifiedMs: remoteMs });
      log(`  updated ${item.relPath} (in-place)`);
    }
    for (const item of plan.toUpload) {
      const relDir = posix.dirname(item.relPath);
      if (dryRun) {
        log(`  [dry-run] upload ${item.relPath} (missing-remote)`);
        continue;
      }
      const parentId = ensureRemoteFolder(relDir === '.' ? '' : relDir, folders, execFn);
      const out = execFn(['mutate', 'upload', item.absPath, '--parent', parentId]);
      const createdId = parseCreatedId(out);
      const remoteMs = fetchRemoteModifiedMs(createdId, execFn);
      alignLocalMtime(item.absPath, remoteMs);
      remoteFiles.set(item.relPath, {
        id: createdId,
        name: basename(item.relPath),
        modifiedMs: remoteMs,
        size: 0,
        parentId,
      });
      log(`  uploaded ${item.relPath} (new)`);
    }
  }

  if (!dryRun) {
    const linkRes = rewriteApplicationDriveLinks(dataRoot, remoteFiles);
    const sortRes = sortApplicationRowsDesc(dataRoot);
    if (linkRes.changed || sortRes.changed) {
      const notes = [];
      if (linkRes.changed) notes.push(`${linkRes.updatedReports} reports, ${linkRes.updatedPdfs} PDFs linked`);
      if (sortRes.changed) notes.push(`sorted ${sortRes.rowCount} rows desc (Date/Score/#)`);
      const summary = notes.join('; ');
      const appAbsPath = join(dataRoot, 'data', 'applications.md');
      const existingApp = remoteFiles.get('data/applications.md');
      if (existingApp) {
        execFn(['mutate', 'update', existingApp.id, appAbsPath]);
        const remoteMs = fetchRemoteModifiedMs(existingApp.id, execFn);
        alignLocalMtime(appAbsPath, remoteMs);
        log(`  updated data/applications.md (${summary})`);
      } else {
        const parentId = ensureRemoteFolder('data', folders, execFn);
        const out = execFn(['mutate', 'upload', appAbsPath, '--parent', parentId]);
        const createdId = parseCreatedId(out);
        const remoteMs = fetchRemoteModifiedMs(createdId, execFn);
        alignLocalMtime(appAbsPath, remoteMs);
        log(`  uploaded data/applications.md (${summary})`);
      }
    }
  }

  log(
    `Google Drive sync finished${modeNote}: ${plan.toDownload.length} downloaded, ${plan.toUpload.length} uploaded, ${plan.toUpdate.length} updated, ${plan.inSync.length} already in sync.`,
  );
  return plan;
}

function main() {
  const { dryRun, pullArtifacts } = parseArgs(process.argv.slice(2));
  const dataRoot = getCareerOpsRoot();

  checkGdriveAuth();
  const rootFolderId = findRootFolder(DEFAULT_FOLDER_NAME);
  runSync(dataRoot, rootFolderId, { dryRun, pullArtifacts });
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}
