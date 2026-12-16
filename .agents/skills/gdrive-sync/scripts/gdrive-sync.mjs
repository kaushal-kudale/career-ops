#!/usr/bin/env node
/**
 * gdrive-sync.mjs — Pull and push career-ops state with Google Drive via rclone.
 *
 * Mirrors steps 4, 5, and 7 of the legacy daily-career-ops GitHub workflow:
 *   pull: copies cv.md, portals.yml, config/, data/, jds/, reports/ from gdrive:
 *         to the local data root (warns and continues if a remote item is absent).
 *   push: copies data/{pipeline.md,scan-history.tsv,scan-runs.tsv,portal-health.tsv}
 *         to gdrive:data/ and portals.yml to gdrive: from the local data root.
 *
 * Authentication (service account, same as the workflow):
 *   - GDRIVE_FOLDER_ID (required)
 *   - GDRIVE_SA_KEY (JSON key string; written to a temporary file and deleted after)
 *     or GDRIVE_SERVICE_ACCOUNT_FILE (path to an existing JSON key file)
 *
 * Usage:
 *   node .agents/skills/gdrive-sync/scripts/gdrive-sync.mjs pull
 *   node .agents/skills/gdrive-sync/scripts/gdrive-sync.mjs push
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateFlags } from '../../../../lib/cli-flags.mjs';
import { isMainModule } from '../../../../lib/is-main-module.mjs';
import { getCareerOpsRoot } from '../../../../path-resolver.mjs';

export const USAGE = `Usage: node .agents/skills/gdrive-sync/scripts/gdrive-sync.mjs <pull|push>

Commands:
  pull    Pull cv.md, portals.yml, config/, data/, jds/, and reports/ from Google Drive
  push    Push data/{pipeline.md,scan-history.tsv,scan-runs.tsv,portal-health.tsv} and portals.yml to Google Drive

Required environment variables:
  GDRIVE_FOLDER_ID              Google Drive root folder ID
  GDRIVE_SA_KEY                 Service account JSON key contents (or set GDRIVE_SERVICE_ACCOUNT_FILE)

Options:
  -h, --help                    Show this help message`;

export const KNOWN_FLAGS = ['--help', '-h'];

export const PULL_DIRS = ['config', 'data', 'jds', 'reports'];

export const PULL_ITEMS = [
  { source: 'gdrive:cv.md', destRel: '.' },
  { source: 'gdrive:portals.yml', destRel: '.' },
  { source: 'gdrive:config/', destRel: 'config' },
  { source: 'gdrive:data/', destRel: 'data' },
  { source: 'gdrive:jds/', destRel: 'jds' },
  { source: 'gdrive:reports/', destRel: 'reports' },
];

export const PUSH_INCLUDE_PATTERN = '{pipeline.md,scan-history.tsv,scan-runs.tsv,portal-health.tsv}';

/**
 * Parse and validate CLI arguments.
 *
 * @param {string[]} args
 * @returns {'pull'|'push'}
 */
export function parseCommand(args) {
  validateFlags(args, KNOWN_FLAGS, USAGE, { valueFlags: [], requireOperand: true, usageExitCode: 2 });
  const positionals = args.filter((a) => !a.startsWith('-'));
  if (positionals.length !== 1 || !['pull', 'push'].includes(positionals[0])) {
    console.error(USAGE);
    process.exit(2);
  }
  return /** @type {'pull'|'push'} */ (positionals[0]);
}

/**
 * Build the rclone environment variables for service-account Google Drive access.
 *
 * @param {string} folderId
 * @param {string} serviceAccountFile
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {NodeJS.ProcessEnv}
 */
export function buildRcloneEnv(folderId, serviceAccountFile, baseEnv = process.env) {
  return {
    ...baseEnv,
    RCLONE_CONFIG_GDRIVE_TYPE: 'drive',
    RCLONE_CONFIG_GDRIVE_SCOPE: 'drive',
    RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID: folderId,
    RCLONE_CONFIG_GDRIVE_SERVICE_ACCOUNT_FILE: serviceAccountFile,
  };
}

/**
 * Ensure rclone is installed, installing it automatically via apt-get if missing.
 */
export function ensureRclone() {
  const probe = spawnSync('rclone', ['version'], { stdio: 'ignore' });
  if (!probe.error && probe.status === 0) return;

  console.log('rclone not found — installing rclone automatically via apt-get...');
  const useSudo = typeof process.getuid === 'function' && process.getuid() !== 0;
  const aptCheck = spawnSync('which', ['apt-get'], { stdio: 'ignore' });
  if (aptCheck.status !== 0) {
    throw new Error('rclone is not installed and apt-get is unavailable. Please install rclone manually.');
  }

  const prefix = useSudo ? ['sudo', 'apt-get'] : ['apt-get'];
  execFileSync(prefix[0], [...prefix.slice(1), 'update'], { stdio: 'inherit' });
  execFileSync(prefix[0], [...prefix.slice(1), 'install', '-y', 'rclone'], { stdio: 'inherit' });
}

/**
 * Resolve Google Drive credentials into a service-account JSON file path and optional cleanup callback.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ folderId: string, saKeyPath: string, cleanup: () => void }}
 */
export function prepareCredentials(env = process.env) {
  const folderId = env.GDRIVE_FOLDER_ID?.trim();
  if (!folderId) {
    throw new Error('Missing GDRIVE_FOLDER_ID environment variable.');
  }

  const saKeyJson = env.GDRIVE_SA_KEY?.trim();
  if (saKeyJson) {
    try {
      JSON.parse(saKeyJson);
    } catch (err) {
      throw new Error(`GDRIVE_SA_KEY is not valid JSON: ${err.message}`);
    }
    const secretDir = mkdtempSync(join(tmpdir(), 'career-ops-gdrive-'));
    const saKeyPath = join(secretDir, 'sa-key.json');
    writeFileSync(saKeyPath, saKeyJson, { encoding: 'utf-8', mode: 0o600 });
    return {
      folderId,
      saKeyPath,
      cleanup: () => rmSync(secretDir, { recursive: true, force: true }),
    };
  }

  const existingFile = env.GDRIVE_SERVICE_ACCOUNT_FILE?.trim();
  if (existingFile) {
    if (!existsSync(existingFile)) {
      throw new Error(`GDRIVE_SERVICE_ACCOUNT_FILE does not exist: ${existingFile}`);
    }
    return { folderId, saKeyPath: existingFile, cleanup: () => {} };
  }

  throw new Error('Missing GDRIVE_SA_KEY (or GDRIVE_SERVICE_ACCOUNT_FILE) environment variable.');
}

/**
 * Pull User Layer inputs and state from Google Drive into `dataRoot`.
 * Individual copy failures warn and continue (matching `|| true` in the workflow).
 *
 * @param {string} dataRoot
 * @param {NodeJS.ProcessEnv} rcloneEnv
 * @returns {{ succeeded: number, failed: number }}
 */
export function runPull(dataRoot, rcloneEnv) {
  for (const dir of PULL_DIRS) {
    mkdirSync(join(dataRoot, dir), { recursive: true });
  }

  let succeeded = 0;
  let failed = 0;

  for (const { source, destRel } of PULL_ITEMS) {
    const dest = destRel === '.' ? dataRoot : join(dataRoot, destRel);
    console.log(`Pulling ${source} -> ${dest}`);
    try {
      execFileSync('rclone', ['copy', source, dest], { env: rcloneEnv, stdio: 'inherit' });
      succeeded++;
    } catch (err) {
      failed++;
      console.warn(`Warning: failed to copy ${source} (${err.message}); continuing.`);
    }
  }

  console.log(`Google Drive pull finished (${succeeded}/${PULL_ITEMS.length} succeeded, ${failed} skipped/failed).`);
  return { succeeded, failed };
}

/**
 * Push scan/pipeline outputs from `dataRoot/data` to `gdrive:data/`.
 *
 * @param {string} dataRoot
 * @param {NodeJS.ProcessEnv} rcloneEnv
 */
export function runPush(dataRoot, rcloneEnv) {
  const localDataDir = join(dataRoot, 'data');
  if (!existsSync(localDataDir)) {
    throw new Error(`Local data directory does not exist: ${localDataDir}`);
  }

  console.log(`Pushing ${localDataDir} (${PUSH_INCLUDE_PATTERN}) -> gdrive:data/`);
  execFileSync(
    'rclone',
    ['copy', localDataDir, 'gdrive:data/', '--include', PUSH_INCLUDE_PATTERN],
    { env: rcloneEnv, stdio: 'inherit' },
  );

  const portalsPath = join(dataRoot, 'portals.yml');
  if (existsSync(portalsPath)) {
    console.log(`Pushing ${portalsPath} -> gdrive:`);
    execFileSync('rclone', ['copy', portalsPath, 'gdrive:'], { env: rcloneEnv, stdio: 'inherit' });
  } else {
    console.warn(`Warning: ${portalsPath} does not exist; skipping.`);
  }

  console.log('Google Drive push finished.');
}

function main() {
  const command = parseCommand(process.argv.slice(2));
  const dataRoot = getCareerOpsRoot();

  const { folderId, saKeyPath, cleanup } = prepareCredentials();
  try {
    ensureRclone();
    const rcloneEnv = buildRcloneEnv(folderId, saKeyPath);

    if (command === 'pull') {
      runPull(dataRoot, rcloneEnv);
    } else {
      runPush(dataRoot, rcloneEnv);
    }
  } finally {
    cleanup();
  }
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}
