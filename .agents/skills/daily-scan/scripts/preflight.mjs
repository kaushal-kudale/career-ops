#!/usr/bin/env node
/**
 * preflight.mjs — Fast outbound DNS/HTTPS reachability check for external ATS hosts.
 *
 * Prevents Antigravity web automation runs from burning 10+ minutes inside
 * `scan.mjs` sequential retries when turn 1 starts with restricted egress.
 *
 * Usage:
 *   node .agents/skills/daily-scan/scripts/preflight.mjs
 *   node .agents/skills/daily-scan/scripts/preflight.mjs --attempts 6 --interval 10
 *   node .agents/skills/daily-scan/scripts/preflight.mjs --attempts=2 --interval=2 --timeout=5000
 *   node .agents/skills/daily-scan/scripts/preflight.mjs --host https://boards-api.greenhouse.io/v1/boards/waabi/jobs
 *
 * Exits 0 as soon as at least one external host responds (any HTTP status, including 404).
 * Exits 1 if all attempts fail. Exits 2 on invalid CLI arguments.
 */

import { flagValue, validateFlags } from '../../../../lib/cli-flags.mjs';
import { isMainModule } from '../../../../lib/is-main-module.mjs';

export const DEFAULT_HOSTS = [
  'https://www.greenhouse.com/',
];

export const DEFAULT_ATTEMPTS = 6;
export const DEFAULT_INTERVAL_SEC = 10;
export const DEFAULT_TIMEOUT_MS = 5_000;

export const USAGE = `Usage: node .agents/skills/daily-scan/scripts/preflight.mjs [--attempts N] [--interval S] [--timeout MS] [--host URL]...

Check outbound DNS/HTTPS reachability against representative ATS endpoints before
running scan.mjs / scan-non-ats.mjs. Exits 0 as soon as any host responds with an
HTTP status (including 404). Exits 1 if all attempts fail.

Options:
  --attempts N    Number of polling attempts (default: ${DEFAULT_ATTEMPTS})
  --interval S    Seconds to wait between failed attempts (default: ${DEFAULT_INTERVAL_SEC})
  --timeout MS    Per-request timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS})
  --host URL      Target URL to probe (repeatable; overrides default ATS hosts)
  -h, --help      Show this help message`;

export const KNOWN_FLAGS = [
  '--attempts',
  '--interval',
  '--timeout',
  '--host',
  '--help',
  '-h',
];

const VALUE_FLAGS = ['--attempts', '--interval', '--timeout', '--host'];

/**
 * Collect all values supplied for a repeatable value-taking flag.
 *
 * @param {string[]} args
 * @param {string} flag
 * @returns {string[]}
 */
function collectFlagValues(args, flag) {
  const values = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith(`${flag}=`)) {
      values.push(arg.slice(flag.length + 1));
    } else if (arg === flag && i + 1 < args.length) {
      values.push(args[i + 1]);
      i++;
    }
  }
  return values;
}

/**
 * Parse a positive integer option.
 *
 * @param {string|undefined} raw
 * @param {number} fallback
 * @param {string} name
 * @returns {number}
 */
function parsePositiveInt(raw, fallback, name) {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(String(raw).trim())) {
    throw new Error(`Invalid ${name} "${raw}": expected a positive integer.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${name} "${raw}": expected a positive integer.`);
  }
  return value;
}

/**
 * Parse and validate CLI arguments.
 *
 * @param {string[]} args
 * @returns {{ attempts: number, intervalSec: number, timeoutMs: number, hosts: string[] }}
 */
export function parseArgs(args) {
  validateFlags(args, KNOWN_FLAGS, USAGE, {
    valueFlags: VALUE_FLAGS,
    requireOperand: true,
    rejectPositionals: true,
    usageExitCode: 2,
  });

  const attempts = parsePositiveInt(flagValue(args, '--attempts'), DEFAULT_ATTEMPTS, '--attempts');
  const intervalRaw = flagValue(args, '--interval');
  let intervalSec = DEFAULT_INTERVAL_SEC;
  if (intervalRaw !== undefined) {
    if (!/^\d+$/.test(String(intervalRaw).trim())) {
      throw new Error(`Invalid --interval "${intervalRaw}": expected a non-negative integer.`);
    }
    intervalSec = Number(intervalRaw);
  }
  const timeoutMs = parsePositiveInt(flagValue(args, '--timeout'), DEFAULT_TIMEOUT_MS, '--timeout');

  const customHosts = collectFlagValues(args, '--host');
  const hosts = customHosts.length > 0 ? customHosts : DEFAULT_HOSTS;
  for (const host of hosts) {
    let parsed;
    try {
      parsed = new URL(host);
    } catch {
      throw new Error(`Invalid --host "${host}": expected an http(s) URL.`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Invalid --host "${host}": expected an http(s) URL.`);
    }
  }

  return { attempts, intervalSec, timeoutMs, hosts };
}

/**
 * Format a fetch error into a short single-line diagnostic.
 *
 * @param {any} err
 * @returns {string}
 */
function formatFetchError(err) {
  const code = err?.cause?.code || err?.code;
  const msg = err?.cause?.message || err?.message || String(err);
  if (code && !String(msg).includes(code)) return `${code}: ${msg}`;
  return String(msg).split('\n')[0];
}

/**
 * Probe a single URL with a bounded timeout. Any HTTP response counts as reachable.
 *
 * @param {string} url
 * @param {number} timeoutMs
 * @param {typeof fetch} [fetchFn]
 * @returns {Promise<{ ok: boolean, url: string, status?: number, error?: string }>}
 */
export async function checkHost(url, timeoutMs = DEFAULT_TIMEOUT_MS, fetchFn = fetch) {
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    try {
      await res.body?.cancel?.();
    } catch {
      // Ignore body cancellation errors; status already confirmed reachability.
    }
    return { ok: true, url, status: res.status };
  } catch (err) {
    return { ok: false, url, error: formatFetchError(err) };
  }
}

/**
 * Poll external hosts until at least one responds or attempts are exhausted.
 *
 * @param {{
 *   attempts?: number,
 *   intervalSec?: number,
 *   timeoutMs?: number,
 *   hosts?: string[],
 *   fetchFn?: typeof fetch,
 *   sleepFn?: (ms: number) => Promise<void>,
 *   log?: (msg: string) => void,
 * }} [options]
 * @returns {Promise<{ ready: boolean, attempt: number, result?: { ok: true, url: string, status: number }, errors: Array<{ url: string, error: string }> }>}
 */
export async function runPreflight({
  attempts = DEFAULT_ATTEMPTS,
  intervalSec = DEFAULT_INTERVAL_SEC,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  hosts = DEFAULT_HOSTS,
  fetchFn = fetch,
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console.log,
} = {}) {
  let lastErrors = [];

  for (let attempt = 1; attempt <= attempts; attempt++) {
    lastErrors = [];
    for (const host of hosts) {
      const res = await checkHost(host, timeoutMs, fetchFn);
      if (res.ok) {
        log(`ok: ${host} (HTTP ${res.status}, attempt ${attempt}/${attempts})`);
        log('NETWORK_READY=true');
        return { ready: true, attempt, result: res, errors: [] };
      }
      log(`wait: ${host} (${res.error})`);
      lastErrors.push({ url: host, error: res.error });
    }

    if (attempt < attempts && intervalSec > 0) {
      log(`Waiting for outbound network (${attempt}/${attempts}); retrying in ${intervalSec}s...`);
      await sleepFn(intervalSec * 1_000);
    }
  }

  log('NETWORK_READY=false');
  return { ready: false, attempt: attempts, errors: lastErrors };
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(2);
  }

  const outcome = await runPreflight(opts);
  if (!outcome.ready) {
    console.error(
      `Network preflight failed after ${outcome.attempt} attempt(s): external ATS hosts are unreachable. Skipping scans so the run fails fast.`,
    );
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
}
