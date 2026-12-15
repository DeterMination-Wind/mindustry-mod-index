#!/usr/bin/env node
// Self-maintained Mindustry mod index & daily download snapshot generator.
// Zero external dependencies (Node.js 22+ ESM).

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const DAY_MS = 86_400_000;
const USER_AGENT = process.env.INDEX_USER_AGENT
  || 'Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)';
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';

const CLI_LIMIT = (() => {
  const idx = process.argv.indexOf('--limit');
  if (idx !== -1 && process.argv[idx + 1]) {
    const n = Number(process.argv[idx + 1]);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
})();

function ghHeaders(extra = {}) {
  const h = {
    'User-Agent': USER_AGENT,
    Accept: 'application/vnd.github+json',
    ...extra,
  };
  if (GITHUB_TOKEN) h.Authorization = `Bearer ${GITHUB_TOKEN}`;
  return h;
}

async function readJsonSafe(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJson(path, data, pretty = false) {
  await mkdir(dirname(path), { recursive: true });
  const text = pretty ? `${JSON.stringify(data, null, 2)}\n` : `${JSON.stringify(data)}\n`;
  await writeFile(path, text, 'utf8');
}

function repoKey(repo) {
  return String(repo ?? '').trim().toLowerCase();
}

function parseVersion(value) {
  const m = /^v?(\d+)(?:\.(\d+))?/i.exec(String(value ?? '').trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2] ?? 0)];
}

function utcDayKey(iso) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return new Date(t).toISOString().slice(0, 10);
}

function daysSince(iso, now) {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, (now - t) / DAY_MS) : null;
}

/** Pick preferred mod asset (.jar first, then .zip, skipping sources/javadoc). */
function pickModAsset(assets) {
  const list = Array.isArray(assets) ? assets : [];
  const valid = list.filter((a) => {
    const name = String(a?.name ?? '').toLowerCase();
    const size = Number(a?.size ?? 0);
    if (size <= 0) return false;
    if (name.includes('sources') || name.includes('javadoc')) return false;
    return name.endsWith('.jar') || name.endsWith('.zip');
  });
  const jar = valid.find((a) => String(a.name).toLowerCase().endsWith('.jar'));
  return jar || valid[0] || null;
}

/** Compute download count for a single release (GraphQL or REST shape). */
function getReleaseDownloads(assets) {
  const list = Array.isArray(assets) ? assets : [];
  const modAsset = pickModAsset(list);
  if (modAsset) {
    return Number(modAsset.downloadCount ?? modAsset.download_count ?? 0);
  }
  let sum = 0;
  for (const a of list) sum += Number(a?.downloadCount ?? a?.download_count ?? 0);
  return sum;
}

/** One-time REST pagination to backfill all historical release download counts for repos with >30 releases. */
async function fetchAllReleasesDownloadsRest(repo, maxPages = 10) {
  const map = {};
  for (let page = 1; page <= maxPages; page += 1) {
    const url = `https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`;
    try {
      const res = await fetch(url, {
        headers: ghHeaders(),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) break;
      const list = await res.json();
      if (!Array.isArray(list) || list.length === 0) break;
      for (const r of list) {
        if (!r || r.draft || !r.tag_name) continue;
        const dl = getReleaseDownloads(r.assets);
        const tag = String(r.tag_name);
        map[tag] = Math.max(map[tag] || 0, dl);
      }
      if (list.length < 100) break;
    } catch {
      break;
    }
  }
  return map;
}

/** Parse Mindustry mod.json or mod.hjson cleanly without external deps. */
function parseModMetaText(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  const text = rawText.replace(/^\uFEFF/, '').trim();
  if (!text) return null;

  const normalize = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    const minGV = obj.minGameVersion != null ? String(obj.minGameVersion).trim() : null;
    return {
      name: obj.name != null ? String(obj.name).trim() : null,
      displayName: obj.displayName != null ? String(obj.displayName).trim() : null,
      author: obj.author != null ? String(obj.author).trim() : null,
      version: obj.version != null ? String(obj.version).trim() : null,
      minGameVersion: minGV || null,
      description: obj.description != null ? String(obj.description).trim().slice(0, 300) : null,
      hidden: obj.hidden === true || String(obj.hidden).toLowerCase() === 'true',
      java: obj.java === true || String(obj.java).toLowerCase() === 'true',
      main: obj.main != null ? String(obj.main).trim() : null,
    };
  };

  try {
    return normalize(JSON.parse(text));
  } catch {
    // Lenient HJSON extractor for top-level scalar fields
    const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '');
    const out = {};
    const wanted = new Set([
      'name', 'displayName', 'author', 'version',
      'minGameVersion', 'description', 'hidden', 'java', 'main',
    ]);
    let depth = 0;
    for (const rawLine of stripped.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('//') || line.startsWith('#')) continue;
      // Track brace depth roughly so we prioritize top-level keys
      const openBraces = (line.match(/\{/g) || []).length;
      const closeBraces = (line.match(/\}/g) || []).length;
      if (depth <= 1) {
        const m = /^["']?([A-Za-z_][A-Za-z0-9_-]*)["']?\s*[:=]\s*(.+)$/.exec(line);
        if (m && wanted.has(m[1]) && !(m[1] in out)) {
          let val = m[2].trim();
          // Strip trailing comma and inline comments if unquoted
          if ((val.startsWith('"') && val.includes('"', 1)) || (val.startsWith("'") && val.includes("'", 1))) {
            const q = val[0];
            let end = 1;
            while (end < val.length) {
              if (val[end] === '\\') { end += 2; continue; }
              if (val[end] === q) break;
              end += 1;
            }
            val = val.slice(1, end).replace(/\\(["'\\])/g, '$1');
          } else {
            val = val.replace(/\s*(?:\/\/|#).*$/, '').replace(/,\s*$/, '').trim();
          }
          if (val && !val.startsWith('{') && !val.startsWith('[') && val !== "'''") {
            out[m[1]] = val;
          }
        }
      }
      depth = Math.max(0, depth + openBraces - closeBraces);
    }
    return Object.keys(out).length ? normalize(out) : null;
  }
}

/** Find mod.hjson or mod.json entry in a ZIP Central Directory buffer. */
function findModEntryInCD(cdBuf) {
  let offset = 0;
  let best = null;
  while (offset + 46 <= cdBuf.length) {
    if (cdBuf.readUInt32LE(offset) !== 0x02014b50) break;
    const method = cdBuf.readUInt16LE(offset + 10);
    const compSize = cdBuf.readUInt32LE(offset + 20);
    const uncompSize = cdBuf.readUInt32LE(offset + 24);
    const nameLen = cdBuf.readUInt16LE(offset + 28);
    const extraLen = cdBuf.readUInt16LE(offset + 30);
    const commentLen = cdBuf.readUInt16LE(offset + 32);
    const localOffset = cdBuf.readUInt32LE(offset + 42);
    const name = cdBuf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    const lower = name.toLowerCase();
    const parts = lower.split('/').filter(Boolean);
    const base = parts[parts.length - 1];
    if ((base === 'mod.hjson' || base === 'mod.json') && parts.length <= 2 && uncompSize <= 262_144) {
      const priority = (parts.length === 1 ? 2 : 1) + (base === 'mod.hjson' ? 0.5 : 0);
      if (!best || priority > best.priority) {
        best = { name, method, compSize, uncompSize, localOffset, priority };
      }
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return best;
}

function inflateZipLocalEntry(localBuf, entry) {
  if (localBuf.length < 30 || localBuf.readUInt32LE(0) !== 0x04034b50) return null;
  const nameLen = localBuf.readUInt16LE(26);
  const extraLen = localBuf.readUInt16LE(28);
  const dataStart = 30 + nameLen + extraLen;
  const compData = localBuf.subarray(dataStart, dataStart + entry.compSize);
  if (entry.method === 0) return compData.toString('utf8');
  if (entry.method === 8) return inflateRawSync(compData).toString('utf8');
  return null;
}

function findEocdOffset(buf) {
  const minPos = Math.max(0, buf.length - 65_557);
  for (let pos = buf.length - 22; pos >= minPos; pos -= 1) {
    if (buf.readUInt32LE(pos) === 0x06054b50) return pos;
  }
  return -1;
}

/** Extract mod.hjson/mod.json from a remote .jar/.zip using HTTP Range first. */
async function extractModMetaFromAssetUrl(url, size, maxBytes) {
  if (!url) return null;
  try {
    // Step 1: Try Range request on tail (up to 64 KB) for EOCD
    const tailLen = Math.min(size || 65_536, 65_536);
    const tailRes = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Range: `bytes=-${tailLen}` },
      redirect: 'follow',
      signal: AbortSignal.timeout(20_000),
    });
    if (tailRes.status === 206) {
      const tailBuf = Buffer.from(await tailRes.arrayBuffer());
      const contentRange = tailRes.headers.get('content-range') || '';
      const totalMatch = /\/(\d+)$/.exec(contentRange);
      const totalSize = totalMatch ? Number(totalMatch[1]) : size;
      const eocdPos = findEocdOffset(tailBuf);
      if (eocdPos !== -1 && totalSize > 0) {
        const cdSize = tailBuf.readUInt32LE(eocdPos + 12);
        const cdOffset = tailBuf.readUInt32LE(eocdPos + 16);
        if (cdSize > 0 && cdSize <= 4 * 1024 * 1024 && cdOffset + cdSize <= totalSize) {
          let cdBuf = null;
          const tailStart = totalSize - tailBuf.length;
          if (cdOffset >= tailStart) {
            cdBuf = tailBuf.subarray(cdOffset - tailStart, cdOffset - tailStart + cdSize);
          } else {
            const cdRes = await fetch(url, {
              headers: { 'User-Agent': USER_AGENT, Range: `bytes=${cdOffset}-${cdOffset + cdSize - 1}` },
              redirect: 'follow',
              signal: AbortSignal.timeout(20_000),
            });
            if (cdRes.status === 206) cdBuf = Buffer.from(await cdRes.arrayBuffer());
          }
          if (cdBuf) {
            const entry = findModEntryInCD(cdBuf);
            if (entry) {
              const readEnd = Math.min(totalSize - 1, entry.localOffset + 30 + entry.name.length + 512 + entry.compSize);
              const entryRes = await fetch(url, {
                headers: { 'User-Agent': USER_AGENT, Range: `bytes=${entry.localOffset}-${readEnd}` },
                redirect: 'follow',
                signal: AbortSignal.timeout(20_000),
              });
              if (entryRes.status === 206) {
                const text = inflateZipLocalEntry(Buffer.from(await entryRes.arrayBuffer()), entry);
                const parsed = parseModMetaText(text);
                if (parsed) return { ...parsed, metaSource: `asset:${entry.name}` };
              }
            }
          }
        }
      }
    }
  } catch {
    // Fall through to full download or raw fallback
  }

  // Fallback: full download if small enough
  if (size > 0 && size <= maxBytes) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT },
        redirect: 'follow',
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        const eocdPos = findEocdOffset(buf);
        if (eocdPos !== -1) {
          const cdSize = buf.readUInt32LE(eocdPos + 12);
          const cdOffset = buf.readUInt32LE(eocdPos + 16);
          const entry = findModEntryInCD(buf.subarray(cdOffset, cdOffset + cdSize));
          if (entry) {
            const text = inflateZipLocalEntry(buf.subarray(entry.localOffset), entry);
            const parsed = parseModMetaText(text);
            if (parsed) return { ...parsed, metaSource: `asset:${entry.name}` };
          }
        }
      }
    } catch {
      // Ignore
    }
  }
  return null;
}

/** Fallback: read mod.hjson / mod.json from raw.githubusercontent.com at tag or default branch. */
async function fetchModMetaFromRaw(repo, refs) {
  for (const ref of refs.filter(Boolean)) {
    for (const file of ['mod.hjson', 'mod.json']) {
      const url = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(ref)}/${file}`;
      try {
        const res = await fetch(url, {
          headers: { 'User-Agent': USER_AGENT },
          signal: AbortSignal.timeout(12_000),
        });
        if (!res.ok) continue;
        const parsed = parseModMetaText(await res.text());
        if (parsed) return { ...parsed, metaSource: `raw:${ref}/${file}` };
      } catch {
        // Continue
      }
    }
  }
  return null;
}

/** Step 1: Discover candidate Mindustry mod repos. */
async function discoverRepos(config, blocklist) {
  const blocked = new Set((blocklist?.repos ?? []).map(repoKey));
  const map = new Map(); // lower -> canonical owner/repo
  const anukenMeta = new Map(); // lower -> { description, icon }

  const addRepo = (repo) => {
    const clean = String(repo ?? '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '');
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(clean)) return;
    const key = repoKey(clean);
    if (blocked.has(key)) return;
    if (!map.has(key)) map.set(key, clean);
  };

  for (const r of config.allowlist ?? []) addRepo(r);

  // Source A: Anuken/MindustryMods mods.json
  try {
    const res = await fetch(config.anukenModsUrl, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) {
      const list = await res.json();
      for (const item of Array.isArray(list) ? list : []) {
        addRepo(item?.repo);
        const k = repoKey(item?.repo);
        if (k) {
          anukenMeta.set(k, {
            description: item?.description ? String(item.description).trim() : null,
            icon: item?.icon ? String(item.icon).trim() : null,
          });
        }
      }
      console.log(`Discovery: loaded ${map.size} repos after Anuken/MindustryMods`);
    }
  } catch (err) {
    console.warn('Discovery warning (Anuken/MindustryMods):', err.message);
  }

  // Source B: GitHub topic search (skip if CLI_LIMIT is tiny and we already have enough)
  if (!CLI_LIMIT || map.size < CLI_LIMIT) {
    for (const q of config.topicQueries ?? []) {
      const maxPages = config.maxTopicPagesPerQuery ?? 10;
      for (let page = 1; page <= maxPages; page += 1) {
        const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=100&page=${page}`;
        try {
          const res = await fetch(url, {
            headers: ghHeaders(),
            signal: AbortSignal.timeout(20_000),
          });
          if (!res.ok) {
            console.warn(`Search HTTP ${res.status} for "${q}" p${page}`);
            break;
          }
          const json = await res.json();
          const items = Array.isArray(json?.items) ? json.items : [];
          for (const it of items) addRepo(it?.full_name);
          if (items.length < 100) break;
        } catch (err) {
          console.warn(`Search error for "${q}" p${page}:`, err.message);
          break;
        }
      }
    }
  }

  let repos = Array.from(map.values());
  if (CLI_LIMIT) {
    // Keep allowlist first so smoke tests always include key test repos
    const allowKeys = new Set((config.allowlist ?? []).map(repoKey));
    const prioritized = repos.filter((r) => allowKeys.has(repoKey(r)));
    const rest = repos.filter((r) => !allowKeys.has(repoKey(r)));
    repos = [...prioritized, ...rest].slice(0, CLI_LIMIT);
  }
  console.log(`Discovery: total candidate repos = ${repos.length}`);
  return { repos, anukenMeta };
}

/** Step 2: Update Mindustry official versions.json. */
async function updateMindustryVersions(config, existingVersions) {
  const url = `https://api.github.com/repos/${config.mindustryRepo}/releases?per_page=30`;
  try {
    const res = await fetch(url, {
      headers: ghHeaders(),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) {
      const raw = await res.json();
      const releases = (Array.isArray(raw) ? raw : [])
        .filter((r) => !r.draft && !r.prerelease && parseVersion(r.tag_name))
        .map((r) => ({
          name: r.name || r.tag_name,
          tag_name: r.tag_name,
          published_at: r.published_at,
        }));
      if (releases.length > 0) {
        return {
          update_time: new Date().toISOString(),
          source: `https://github.com/${config.mindustryRepo}/releases`,
          releases,
        };
      }
    }
  } catch (err) {
    console.warn('Failed to refresh versions.json, keeping existing:', err.message);
  }
  return existingVersions ?? { update_time: new Date().toISOString(), releases: [] };
}

/** Step 3: Batched GraphQL fetch for repos, releases (incl. prereleases), and 13-week commits. */
async function fetchReposGraphQL(repos, now) {
  const since91d = new Date(now - 91 * DAY_MS).toISOString();
  const BATCH_SIZE = 30;
  const results = new Map();

  for (let i = 0; i < repos.length; i += BATCH_SIZE) {
    const slice = repos.slice(i, i + BATCH_SIZE);
    const fields = slice.map((full, idx) => {
      const [owner, name] = full.split('/');
      return `r${idx}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
        nameWithOwner
        description
        stargazerCount
        createdAt
        pushedAt
        isArchived
        defaultBranchRef {
          name
          target {
            ... on Commit {
              oid
              committedDate
              history(first: 100, since: ${JSON.stringify(since91d)}) {
                nodes { committedDate }
              }
            }
          }
        }
        releases(first: 30, orderBy: { field: CREATED_AT, direction: DESC }) {
          totalCount
          nodes {
            tagName
            name
            isDraft
            isPrerelease
            publishedAt
            createdAt
            updatedAt
            releaseAssets(first: 10) {
              nodes { name size downloadCount downloadUrl }
            }
          }
        }
      }`;
    }).join('\n');

    const query = `query {\n${fields}\n}`;
    try {
      const res = await fetch('https://api.github.com/graphql', {
        method: 'POST',
        headers: ghHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!res.ok) {
        console.warn(`GraphQL batch ${i} HTTP ${res.status}`);
        continue;
      }
      const json = await res.json();
      const data = json?.data ?? {};
      for (let idx = 0; idx < slice.length; idx += 1) {
        const node = data[`r${idx}`];
        if (node && node.nameWithOwner) {
          results.set(repoKey(node.nameWithOwner), node);
        }
      }
    } catch (err) {
      console.warn(`GraphQL batch ${i} error:`, err.message);
    }
  }
  console.log(`GraphQL: fetched ${results.size}/${repos.length} repos`);
  return results;
}

/** Bucket commit timestamps into a 13-week array (oldest -> newest). */
function bucketCommits13w(commitNodes, now) {
  const weeks = new Array(13).fill(0);
  for (const node of Array.isArray(commitNodes) ? commitNodes : []) {
    const t = Date.parse(node?.committedDate);
    if (!Number.isFinite(t)) continue;
    const ageDays = (now - t) / DAY_MS;
    if (ageDays < 0 || ageDays >= 91) continue;
    const weekFromEnd = Math.floor(ageDays / 7);
    const idx = 12 - weekFromEnd;
    if (idx >= 0 && idx < 13) weeks[idx] += 1;
  }
  return weeks;
}

/** Compute strict compatibility tier & score from real mod.(h)json metadata. */
function computeCompatibility(meta, latestRelease, latestStable, latestGameVer, modType, cfg, now) {
  const latestMajor = latestGameVer ? latestGameVer[0] : 160;
  const latestVerStr = latestGameVer ? `${latestGameVer[0]}.${latestGameVer[1]}` : '160.8';
  const asset = latestRelease ? pickModAsset(latestRelease.releaseAssets?.nodes) : null;
  const minParsed = parseVersion(meta?.minGameVersion);
  const minMajor = minParsed ? minParsed[0] : 0;

  const relDays = latestRelease ? daysSince(latestRelease.createdAt || latestRelease.publishedAt, now) : null;
  const stableAsset = latestStable ? pickModAsset(latestStable.releaseAssets?.nodes) : null;
  const stableDays = latestStable ? daysSince(latestStable.createdAt || latestStable.publishedAt, now) : null;

  const isJava = modType === 'java';
  const engineGate = isJava ? (cfg.javaEngineGate ?? 154) : (cfg.scriptEngineGate ?? 136);
  const engineLoadable = Boolean(asset) && minMajor >= engineGate;

  if (!asset) {
    return {
      engineLoadable: false,
      latestCompatible: false,
      prereleaseCompatible: false,
      compatibilityTier: 'no-asset',
      compatibilityScore: 0.0,
      gameVersionRanges: [],
    };
  }

  const currentMaxDays = cfg.currentStableMaxDays ?? 120;
  const recentMaxDays = cfg.recentV8MaxDays ?? 180;
  const recentLag = cfg.recentV8LagBuilds ?? 2;
  const v8Min = cfg.v8MinBuild ?? 147;

  let tier = 'legacy';
  let score = 0.15;
  let latestCompatible = false;
  let prereleaseCompatible = false;

  if (minMajor >= latestMajor && relDays != null && relDays <= currentMaxDays) {
    if (!latestRelease.isPrerelease || (stableAsset && stableDays != null && stableDays <= currentMaxDays)) {
      tier = 'verified-stable';
      score = 1.0;
      latestCompatible = true;
    } else {
      tier = 'verified-prerelease';
      score = 0.9;
      prereleaseCompatible = true;
    }
  } else if (minMajor >= latestMajor - recentLag) {
    tier = 'recent-v8';
    score = relDays != null && relDays <= recentMaxDays ? 0.75 : 0.55;
  } else if (minMajor >= v8Min) {
    tier = 'older-v8';
    score = !isJava && relDays != null && relDays <= recentMaxDays ? 0.7 : 0.45;
  } else {
    tier = 'legacy';
    score = !isJava && relDays != null && relDays <= recentMaxDays ? 0.5 : 0.15;
  }

  const fromStr = meta?.minGameVersion ? String(meta.minGameVersion) : null;
  const toStr = (latestCompatible || prereleaseCompatible) ? latestVerStr : fromStr;
  const gameVersionRanges = fromStr ? [{ from: fromStr, to: toStr }] : [];

  return {
    engineLoadable,
    latestCompatible,
    prereleaseCompatible,
    compatibilityTier: tier,
    compatibilityScore: score,
    gameVersionRanges,
  };
}

/** Run async tasks with bounded concurrency. */
async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor;
      cursor += 1;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);

  const config = await readJsonSafe(resolve(ROOT, 'config/sources.json'), {});
  const blocklist = await readJsonSafe(resolve(ROOT, 'config/blocklist.json'), { repos: [] });
  const prevVersions = await readJsonSafe(resolve(ROOT, 'data/versions.json'), null);
  const metaCache = await readJsonSafe(resolve(ROOT, 'state/mod-meta-cache.json'), { formatVersion: 1, repos: {} });
  const releaseDlCache = await readJsonSafe(resolve(ROOT, 'state/release-downloads-cache.json'), { formatVersion: 1, repos: {} });
  if (!releaseDlCache.repos || typeof releaseDlCache.repos !== 'object') releaseDlCache.repos = {};
  const history = await readJsonSafe(resolve(ROOT, 'state/download-history.json'), {
    formatVersion: 1,
    retentionDays: config.historyRetentionDays ?? 90,
    dates: [],
    repos: {},
  });

  // 1. Discover repos & update Mindustry versions
  const [discovery, versions] = await Promise.all([
    discoverRepos(config, blocklist),
    updateMindustryVersions(config, prevVersions),
  ]);
  const candidateRepos = discovery.repos;
  const anukenMeta = discovery.anukenMeta;

  const latestGameVer = (() => {
    for (const r of versions?.releases ?? []) {
      const p = parseVersion(r?.tag_name);
      if (p) return p;
    }
    return [160, 8];
  })();
  console.log(`Latest Mindustry stable version: ${latestGameVer[0]}.${latestGameVer[1]}`);

  // 2. GraphQL batch fetch
  const repoNodes = await fetchReposGraphQL(candidateRepos, now);

  // 3. Incremental mod.(h)json inspection
  const nodeList = Array.from(repoNodes.values()).filter((n) => !n.isArchived);
  let cacheHits = 0;
  let freshFetches = 0;

  const enriched = await mapPool(nodeList, 12, async (node) => {
    const repo = node.nameWithOwner;
    const key = repoKey(repo);
    // Use createdAt first so bulk-republished legacy tags (e.g. NewHorizonMod v0.4.6) never override newer releases
    const relTime = (r) => r?.createdAt || r?.publishedAt || null;
    const nonDraftReleases = (node.releases?.nodes ?? [])
      .filter((r) => !r.isDraft)
      .sort((a, b) => Date.parse(relTime(b) || 0) - Date.parse(relTime(a) || 0));

    const latestWithAsset = nonDraftReleases.find((r) => pickModAsset(r.releaseAssets?.nodes)) || nonDraftReleases[0] || null;
    const latestStable = nonDraftReleases.find((r) => !r.isPrerelease && pickModAsset(r.releaseAssets?.nodes))
      || nonDraftReleases.find((r) => !r.isPrerelease)
      || null;

    const latestAsset = latestWithAsset ? pickModAsset(latestWithAsset.releaseAssets?.nodes) : null;
    const branchName = node.defaultBranchRef?.name || 'main';
    const branchOid = node.defaultBranchRef?.target?.oid || '';
    const cacheKey = `${latestWithAsset?.tagName || 'none'}|${latestWithAsset?.updatedAt || ''}|${branchOid}`;

    let meta = null;
    const cached = metaCache.repos[key];
    if (cached && cached.cacheKey === cacheKey && cached.meta) {
      meta = cached.meta;
      cacheHits += 1;
    } else {
      freshFetches += 1;
      if (latestAsset?.downloadUrl) {
        meta = await extractModMetaFromAssetUrl(
          latestAsset.downloadUrl,
          Number(latestAsset.size || 0),
          config.maxAssetDownloadBytes ?? 26_214_400,
        );
      }
      if (!meta) {
        meta = await fetchModMetaFromRaw(repo, [latestWithAsset?.tagName, branchName]);
      }
      if (meta) {
        metaCache.repos[key] = { cacheKey, checkedAt: new Date(now).toISOString(), meta };
      }
    }

    // Maintain monotonic per-release download cache so window roll-off or deleted releases never reduce totalDownloads
    const releaseCount = Number(node.releases?.totalCount || nonDraftReleases.length);
    const prevCacheEntry = releaseDlCache.repos[key];
    const wasInitialized = Boolean(prevCacheEntry && prevCacheEntry.initialized && prevCacheEntry.releases);
    const cachedReleases = wasInitialized ? { ...prevCacheEntry.releases } : {};

    let window20Downloads = 0;
    let perReleaseDailyDelta = 0;
    const releaseDays28 = new Set();
    const releaseDays90 = new Set();

    for (let rIdx = 0; rIdx < nonDraftReleases.length; rIdx += 1) {
      const rel = nonDraftReleases[rIdx];
      const assets = rel.releaseAssets?.nodes ?? [];
      const relDl = getReleaseDownloads(assets);
      if (rIdx < 20) window20Downloads += relDl;

      const tag = String(rel.tagName || '');
      if (tag) {
        const prevDl = Number(cachedReleases[tag] || 0);
        if (wasInitialized) {
          if (relDl > prevDl) perReleaseDailyDelta += (relDl - prevDl);
        }
        cachedReleases[tag] = Math.max(prevDl, relDl);
      }

      const d = daysSince(relTime(rel), now);
      const dayKey = utcDayKey(relTime(rel));
      if (d != null && dayKey) {
        if (d <= 28) releaseDays28.add(dayKey);
        if (d <= 90) releaseDays90.add(dayKey);
      }
    }

    // One-time full pagination backfill for repos with >30 releases not yet in cache
    let didBackfill = false;
    if (!wasInitialized && releaseCount > nonDraftReleases.length) {
      const allMap = await fetchAllReleasesDownloadsRest(repo);
      for (const [tag, dl] of Object.entries(allMap)) {
        cachedReleases[tag] = Math.max(Number(cachedReleases[tag] || 0), Number(dl || 0));
      }
      didBackfill = true;
    }

    releaseDlCache.repos[key] = { initialized: true, releases: cachedReleases };

    let totalDownloads = 0;
    for (const val of Object.values(cachedReleases)) {
      totalDownloads += Number(val || 0);
    }

    const isJava = Boolean(meta?.java || meta?.main || (latestAsset && String(latestAsset.name).toLowerCase().endsWith('.jar')));
    const modType = isJava ? 'java' : 'json';

    const compat = computeCompatibility(
      meta,
      latestWithAsset,
      latestStable,
      latestGameVer,
      modType,
      config.compatibility ?? {},
      now,
    );

    const commits13w = bucketCommits13w(node.defaultBranchRef?.target?.history?.nodes, now);

    return {
      repo,
      key,
      stars: Number(node.stargazerCount || 0),
      createdAt: node.createdAt || null,
      pushedAt: node.pushedAt || null,
      commitUpdatedAt: node.defaultBranchRef?.target?.committedDate || node.pushedAt || null,
      releaseCount: Number(node.releases?.totalCount || nonDraftReleases.length),
      releaseUpdatedAt: latestWithAsset ? relTime(latestWithAsset) : null,
      repoDescription: node.description ? String(node.description).trim() : null,
      latestRelease: latestWithAsset ? {
        tag: latestWithAsset.tagName,
        prerelease: Boolean(latestWithAsset.isPrerelease),
        publishedAt: relTime(latestWithAsset),
        assetName: latestAsset?.name || null,
        assetSize: Number(latestAsset?.size || 0),
        downloadUrl: latestAsset?.downloadUrl || null,
      } : null,
      totalDownloads,
      window20Downloads,
      wasCacheInitialized: wasInitialized,
      didBackfill,
      perReleaseDailyDelta,
      releaseDays28d: releaseDays28.size,
      releaseDays90d: releaseDays90.size,
      modType,
      meta: meta || {},
      compat,
      commits13w,
    };
  });

  console.log(`Mod meta: ${cacheHits} cache hits, ${freshFetches} fresh inspections`);

  // 4. Update rolling 90-day download & star history
  const retention = config.historyRetentionDays ?? 90;
  let dates = Array.isArray(history.dates) ? [...history.dates] : [];
  const isNewDay = !dates.includes(today);
  if (isNewDay) {
    dates.push(today);
  }
  const trimCount = Math.max(0, dates.length - retention);
  if (trimCount > 0) dates = dates.slice(trimCount);
  const newLen = dates.length;
  const writeIdx = newLen - 1;

  const histRepos = history.repos && typeof history.repos === 'object' ? history.repos : {};
  for (const item of enriched) {
    let rec = histRepos[item.key];
    if (!rec || !Array.isArray(rec.d) || !Array.isArray(rec.s)) {
      rec = {
        d: new Array(newLen).fill(null),
        dd: new Array(newLen).fill(null),
        s: new Array(newLen).fill(null),
      };
    } else {
      if (trimCount > 0) {
        rec.d = rec.d.slice(trimCount);
        rec.s = rec.s.slice(trimCount);
        if (Array.isArray(rec.dd)) rec.dd = rec.dd.slice(trimCount);
      }
      // Reconstruct verified daily delta array (dd) from historical d on first migration,
      // treating negative roll-off days as null so they never zero out momentum.
      if (!Array.isArray(rec.dd)) {
        rec.dd = rec.d.map((val, i) => {
          if (i === 0 || val == null || rec.d[i - 1] == null) return null;
          return val >= rec.d[i - 1] ? (val - rec.d[i - 1]) : null;
        });
      }
      while (rec.d.length < newLen) rec.d.push(null);
      while (rec.dd.length < newLen) rec.dd.push(null);
      while (rec.s.length < newLen) rec.s.push(null);
    }

    // On the one-time bootstrap run for repos with >20 releases, shift historical rec.d
    // by the backfilled older-releases offset so the cumulative curve stays continuous (no fake chart spike).
    if (!item.wasCacheInitialized && item.totalDownloads > item.window20Downloads) {
      const backfillOffset = item.totalDownloads - item.window20Downloads;
      for (let i = 0; i < writeIdx; i += 1) {
        if (rec.d[i] != null) rec.d[i] += backfillOffset;
      }
    }

    const prevDayD = writeIdx > 0 ? rec.d[writeIdx - 1] : null;
    if (item.wasCacheInitialized) {
      if (isNewDay) {
        rec.dd[writeIdx] = item.perReleaseDailyDelta;
      } else {
        rec.dd[writeIdx] = (rec.dd[writeIdx] ?? 0) + item.perReleaseDailyDelta;
      }
    } else if (item.didBackfill || item.releaseCount > 20) {
      // Bootstrap day for a >20-release repo: avoid fake spike, leave today's dd null (next run is exact per-release)
      rec.dd[writeIdx] = null;
    } else if (prevDayD != null && item.totalDownloads >= prevDayD) {
      rec.dd[writeIdx] = item.totalDownloads - prevDayD;
    } else {
      rec.dd[writeIdx] = null;
    }

    rec.d[writeIdx] = item.totalDownloads;
    rec.s[writeIdx] = item.stars;
    histRepos[item.key] = rec;
  }

  // Compute 7d & 28d download/star deltas from history
  const dateTimes = dates.map((d) => Date.parse(`${d}T00:00:00Z`));
  const todayTime = dateTimes[writeIdx];

  function deltaOverWindow(series, windowDays) {
    const current = series[writeIdx];
    if (current == null) return { delta: null, spanDays: 0 };
    let bestIdx = -1;
    let bestDiff = Infinity;
    for (let i = 0; i < writeIdx; i += 1) {
      if (series[i] == null) continue;
      const span = (todayTime - dateTimes[i]) / DAY_MS;
      if (span <= 0) continue;
      const diff = Math.abs(span - windowDays);
      if (span <= windowDays + 3 && diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    if (bestIdx === -1) return { delta: null, spanDays: 0 };
    const spanDays = Math.max(1, Math.round((todayTime - dateTimes[bestIdx]) / DAY_MS));
    return { delta: Math.max(0, current - series[bestIdx]), spanDays };
  }

  /** Sum verified non-negative daily download deltas (dd) over the trailing windowDays. */
  function sumDailyDeltasOverWindow(ddSeries, windowDays) {
    if (!Array.isArray(ddSeries)) return { delta: null, spanDays: 0 };
    let sum = 0;
    let validDays = 0;
    for (let i = 0; i <= writeIdx; i += 1) {
      const val = ddSeries[i];
      if (val == null || !Number.isFinite(val)) continue;
      const ageDays = (todayTime - dateTimes[i]) / DAY_MS;
      if (ageDays >= 0 && ageDays < windowDays) {
        sum += Math.max(0, val);
        validDays += 1;
      }
    }
    if (validDays === 0) return { delta: null, spanDays: 0 };
    return { delta: sum, spanDays: validDays };
  }

  // 5. Build Xenon-compatible index-full.json + state files
  const mods = enriched
    .map((item) => {
      const rec = histRepos[item.key];
      const d7 = sumDailyDeltasOverWindow(rec.dd, 7);
      const d28 = sumDailyDeltasOverWindow(rec.dd, 28);
      const s28 = deltaOverWindow(rec.s, 28);
      const damping = 1 + 0.5 * Math.log1p(Math.max(0, item.releaseDays28d - 1));
      const downloadsPerRelease28d = d28.delta != null ? Math.round((d28.delta / damping) * 100) / 100 : null;

      return {
        repo: item.repo,
        name: item.meta?.name || item.repo.split('/')[1],
        displayName: item.meta?.displayName || item.meta?.name || item.repo.split('/')[1],
        author: item.meta?.author || item.repo.split('/')[0],
        description: item.meta?.description || anukenMeta.get(item.key)?.description || item.repoDescription || null,
        icon: anukenMeta.get(item.key)?.icon || null,
        latestTag: item.latestRelease?.tag || null,
        downloadUrl: item.latestRelease?.downloadUrl || null,
        lastUpdated: item.releaseUpdatedAt || item.commitUpdatedAt || null,
        version: item.meta?.version || item.latestRelease?.tag || null,
        minGameVersion: item.meta?.minGameVersion || null,
        modType: item.modType,
        hidden: Boolean(item.meta?.hidden),
        stars: item.stars,
        totalDownloads: item.totalDownloads,
        releaseCount: item.releaseCount,
        releaseUpdatedAt: item.releaseUpdatedAt,
        commitUpdatedAt: item.commitUpdatedAt,
        latestRelease: item.latestRelease,
        releaseDays28d: item.releaseDays28d,
        releaseDays90d: item.releaseDays90d,
        downloads7d: d7.delta,
        downloads28d: d28.delta,
        stars28d: s28.delta,
        historySpanDays28d: d28.spanDays,
        downloadsPerRelease28d,
        engineLoadable: item.compat.engineLoadable,
        latestCompatible: item.compat.latestCompatible,
        prereleaseCompatible: item.compat.prereleaseCompatible,
        compatibilityTier: item.compat.compatibilityTier,
        compatibilityScore: item.compat.compatibilityScore,
        gameVersionRanges: item.compat.gameVersionRanges,
        metaSource: item.meta?.metaSource || null,
        ranks: { heat: 0 },
      };
    });

  // Assign heat rank (recent normalized download momentum if available, else stars + downloads)
  const byHeat = [...mods].sort((a, b) => {
    const am = a.downloadsPerRelease28d ?? (a.totalDownloads * 0.01 + a.stars * 25);
    const bm = b.downloadsPerRelease28d ?? (b.totalDownloads * 0.01 + b.stars * 25);
    return bm - am || b.stars - a.stars || a.repo.localeCompare(b.repo);
  });
  byHeat.forEach((m, idx) => { m.ranks.heat = idx + 1; });

  const repoCreated = {
    formatVersion: 1,
    updatedAt: new Date(now).toISOString(),
    repos: Object.fromEntries(enriched.filter((e) => e.createdAt).map((e) => [e.repo, e.createdAt])),
  };

  const commitStats = {
    formatVersion: 1,
    fetchedAt: new Date(now).toISOString(),
    complete: true,
    stats: Object.fromEntries(enriched.map((e) => [e.repo, e.commits13w])),
  };

  const indexFull = {
    formatVersion: 1,
    generatedAt: new Date(now).toISOString(),
    latestGameVersion: `${latestGameVer[0]}.${latestGameVer[1]}`,
    source: 'DeterMination-Wind/mindustry-mod-index',
    mods,
  };

  await Promise.all([
    writeJson(resolve(ROOT, 'data/index-full.json'), indexFull, false),
    writeJson(resolve(ROOT, 'data/versions.json'), versions, true),
    writeJson(resolve(ROOT, 'state/repo-created.json'), repoCreated, false),
    writeJson(resolve(ROOT, 'state/heat-commit-stats.json'), commitStats, false),
    writeJson(resolve(ROOT, 'state/download-history.json'), { formatVersion: 1, retentionDays: retention, dates, repos: histRepos }, false),
    writeJson(resolve(ROOT, 'state/mod-meta-cache.json'), metaCache, false),
    writeJson(resolve(ROOT, 'state/release-downloads-cache.json'), releaseDlCache, false),
  ]);

  const verifiedStable = mods.filter((m) => m.latestCompatible).length;
  const verifiedPre = mods.filter((m) => m.prereleaseCompatible).length;
  console.log(`Done! Indexed ${mods.length} mods (${verifiedStable} verified-stable, ${verifiedPre} verified-prerelease).`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : err);
  process.exitCode = 1;
});
