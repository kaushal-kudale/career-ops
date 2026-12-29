#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadYaml } from '../../../../lib/yaml-document.mjs';
import { buildTitleFilter } from '../../../../title-keywords.mjs';
import { buildLocationFilter, appendToPipeline, appendToScanHistory } from '../../../../scan.mjs';
import { localToday } from '../../../../lib/local-today.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const logPath = join(ROOT, 'data', 'last-scan.log');
const portalsPath = join(ROOT, 'portals.yml');
const browserExtractPath = join(ROOT, 'browser-extract.mjs');

const log = readFileSync(logPath, 'utf-8');
const skipped = [...log.matchAll(/^\s*•\s+(.+?)\s+—\s+(https?:\/\/\S+)/gm)]
  .map(([, name, url]) => ({ name: name.trim(), url: url.trim() }));

const portals = loadYaml(readFileSync(portalsPath, 'utf-8'));
const titleFilter = buildTitleFilter(portals.title_filter || {});
const locationFilter = buildLocationFilter(portals.location_filter);

const candidates = [];
const failed = [];
let totalListings = 0;

for (const { name, url } of skipped) {
  try {
    const out = execFileSync(
      'node',
      [browserExtractPath, url, '--mode', 'listing', '--timeout', '20000'],
      { cwd: ROOT, encoding: 'utf-8', timeout: 45000, maxBuffer: 10 * 1024 * 1024 },
    );
    const jobs = JSON.parse(out).jobs || [];
    totalListings += jobs.length;
    let matchedHere = 0;
    for (const j of jobs) {
      if (!j.title || !j.url) continue;
      if (!titleFilter(j.title)) continue;
      if (!locationFilter(j.location || '', j.url, j.title, j)) continue;
      matchedHere++;
      candidates.push({
        url: j.url,
        company: name,
        title: j.title,
        source: 'browser-extract',
        location: j.location || '',
      });
    }
    console.log(`ok: ${name} (${jobs.length} listings, ${matchedHere} matched)`);
  } catch (err) {
    const msg = String(err?.message || err).split('\n')[0];
    failed.push({ name, url, error: msg });
    console.log(`err: ${name} — ${msg}`);
  }
}

const added = candidates.length ? await appendToPipeline(candidates) : 0;
if (added > 0) {
  await appendToScanHistory(candidates, localToday(), 'added');
}

console.log(JSON.stringify({
  skippedCompanies: skipped.length,
  totalListings,
  errors: failed.length,
  matched: candidates.length,
  addedToPipeline: added,
  failed,
}));
