#!/usr/bin/env node
/**
 * preflight.mjs — Fast outbound DNS/HTTPS reachability check for external ATS hosts.
 *
 * Prevents Antigravity web automation runs from burning 10+ minutes inside
 * `scan.mjs` sequential retries when turn 1 starts with restricted egress.
 *
 * Usage:
 *   node .agents/skills/daily-scan/scripts/preflight.mjs
 *   node .agents/skills/daily-scan/scripts/preflight.mjs --max-wait 300
 *   node .agents/skills/daily-scan/scripts/preflight.mjs --max-wait 300 --interval 5 --max-interval 30 --timeout 5000
 *   node .agents/skills/daily-scan/scripts/preflight.mjs --host https://boards-api.greenhouse.io/v1/boards/waabi/jobs
 *
 * Exits 0 as soon as at least one external host responds (any HTTP status, including 404).
 * Exits 1 if the total wait limit expires without success. Exits 2 on invalid CLI arguments.
 */

import { flagValue, validateFlags } from '../../../../lib/cli-flags.mjs';
import { isMainModule } from '../../../../lib/is-main-module.mjs';

export const DEFAULT_HOSTS = [
  'https://www.greenhouse.com/',
];

export const DEFAULT_MAX_WAIT_SEC = 300;
export const DEFAULT_INITIAL_INTERVAL_SEC = 5;
export const DEFAULT_MAX_INTERVAL_SEC = 30;
export const DEFAULT_TIMEOUT_MS = 5_000;

export const USAGE = `Usage: node .agents/skills/daily-scan/scripts/preflight.mjs [--max-wait S] [--interval S] [--max-interval S] [--timeout MS] [--host URL]...

Check outbound DNS/HTTPS reachability against representative ATS endpoints before
running scan.mjs / scan-non-ats.mjs using exponential backoff until the total wait
limit expires. Exits 0 as soon as any host responds with an HTTP status (including 404).
Exits 1 if the limit expires.

Options:
  --max-wait S       Total time limit in seconds (default: ${DEFAULT_MAX_WAIT_SEC})
  --interval S       Initial backoff delay in seconds (default: ${DEFAULT_INITIAL_INTERVAL_SEC})
  --max-interval S   Maximum backoff delay in seconds (default: ${DEFAULT_MAX_INTERVAL_SEC})
  --timeout MS       Per-request timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS})
  --host URL         Target URL to probe (repeatable; overrides default ATS hosts)
  -h, --help         Show this help message`;

export const KNOWN_FLAGS = [
  '--max-wait',
  '--interval',
  '--max-interval',
  '--timeout',
  '--host',
  '--help',
  '-h',
];

const VALUE_FLAGS = ['--max-wait', '--interval', '--max-interval', '--timeout', '--host'];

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
 * @returns {{ maxWaitSec: number, intervalSec: number, maxIntervalSec: number, timeoutMs: number, hosts: string[] }}
 */
export function parseArgs(args) {
  validateFlags(args, KNOWN_FLAGS, USAGE, {
    valueFlags: VALUE_FLAGS,
    requireOperand: true,
    rejectPositionals: true,
    usageExitCode: 2,
  });

  const maxWaitSec = parsePositiveInt(flagValue(args, '--max-wait'), DEFAULT_MAX_WAIT_SEC, '--max-wait');
  const intervalSec = parsePositiveInt(flagValue(args, '--interval'), DEFAULT_INITIAL_INTERVAL_SEC, '--interval');
  const maxIntervalSec = parsePositiveInt(flagValue(args, '--max-interval'), DEFAULT_MAX_INTERVAL_SEC, '--max-interval');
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

  return { maxWaitSec, intervalSec, maxIntervalSec, timeoutMs, hosts };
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
 * Poll external hosts with exponential backoff until at least one responds or the total wait limit expires.
 *
 * @param {{
 *   maxWaitSec?: number,
 *   intervalSec?: number,
 *   maxIntervalSec?: number,
 *   timeoutMs?: number,
 *   hosts?: string[],
 *   fetchFn?: typeof fetch,
 *   sleepFn?: (ms: number) => Promise<void>,
 *   nowFn?: () => number,
 *   log?: (msg: string) => void,
 * }} [options]
 * @returns {Promise<{ ready: boolean, attempt: number, elapsedMs: number, result?: { ok: true, url: string, status: number }, errors: Array<{ url: string, error: string }> }>}
 */
export async function runPreflight({
  maxWaitSec = DEFAULT_MAX_WAIT_SEC,
  intervalSec = DEFAULT_INITIAL_INTERVAL_SEC,
  maxIntervalSec = DEFAULT_MAX_INTERVAL_SEC,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  hosts = DEFAULT_HOSTS,
  fetchFn = fetch,
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nowFn = () => Date.now(),
  log = console.log,
} = {}) {
  const startMs = nowFn();
  const deadlineMs = startMs + maxWaitSec * 1_000;
  const maxDelayMs = Math.max(intervalSec, maxIntervalSec) * 1_000;
  let nextDelayMs = intervalSec * 1_000;
  let attempt = 0;
  let lastErrors = [];

  while (true) {
    attempt++;
    lastErrors = [];
    for (const host of hosts) {
      const res = await checkHost(host, timeoutMs, fetchFn);
      if (res.ok) {
        const elapsedMs = nowFn() - startMs;
        log(`ok: ${host} (HTTP ${res.status}, attempt ${attempt}, ${(elapsedMs / 1_000).toFixed(1)}s elapsed)`);
        log('NETWORK_READY=true');
        return { ready: true, attempt, elapsedMs, result: res, errors: [] };
      }
      log(`wait: ${host} (${res.error})`);
      lastErrors.push({ url: host, error: res.error });
    }

    const remainingMs = deadlineMs - nowFn();
    if (remainingMs <= 0) break;

    const delayMs = Math.min(nextDelayMs, remainingMs);
    log(
      `Waiting for outbound network (attempt ${attempt}, ${(remainingMs / 1_000).toFixed(0)}s remaining); retrying in ${(delayMs / 1_000).toFixed(1)}s...`,
    );
    await sleepFn(delayMs);
    nextDelayMs = Math.min(nextDelayMs * 2, maxDelayMs);
  }

  const elapsedMs = nowFn() - startMs;
  log('NETWORK_READY=false');
  return { ready: false, attempt, elapsedMs, errors: lastErrors };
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
      `Network preflight failed after ${outcome.attempt} attempt(s) (${(outcome.elapsedMs / 1_000).toFixed(1)}s elapsed): external ATS hosts are unreachable. Skipping scans so the run fails fast.`,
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
