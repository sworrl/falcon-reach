#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only

import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  DEFAULT_UPDATE_POLICY,
  evaluateUpdateDecision,
  normalizeUpdatePolicy,
} from '../dist/updater.js';

function parseArgs(argv) {
  const args = { check: false, apply: false, json: false, rollback: false, ssh: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--check') args.check = true;
    else if (k === '--apply') args.apply = true;
    else if (k === '--json') args.json = true;
    else if (k === '--rollback') args.rollback = true;
    else if (k === '--ssh') args.ssh = true;
    else if (k === '--help' || k === '-h') args.help = true;
    else if (k === '--policy' && argv[i + 1]) args.policyPath = argv[++i];
    else if (k === '--manifest-url' && argv[i + 1]) args.manifestUrl = argv[++i];
    else if (k === '--repo' && argv[i + 1]) args.repo = argv[++i];
    else if (k === '--out' && argv[i + 1]) args.outDir = argv[++i];
    else if (k === '--api-base' && argv[i + 1]) args.apiBase = argv[++i];
  }
  return args;
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function isValidSha(s) {
  return typeof s === 'string' && /^[a-f0-9]{7,64}$/i.test(s.trim());
}

function writeAtomic(filePath, content) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content);
  renameSync(tmp, filePath);
}

function writeServedManifest(outDir, st, policy) {
  const sha = st.activeSha;
  const manifest = {
    active: Boolean(sha),
    version: st.activeVersion || '0.0.0',
    commitSha: sha || '',
    shortSha: (sha || '').slice(0, 8),
    unknownDisplay: policy.unknownDisplay,
    updatedAt: st.lastUpdateAt || Math.floor(Date.now() / 1000),
    assets: {
      js: sha ? `/falcon-reach-runtime/${sha}/falcon-reach-runtime.js` : '',
      css: sha ? `/falcon-reach-runtime/${sha}/falcon-reach-runtime.css` : '',
    },
    sha256: {
      js: st.activeJsSha256 || '',
      css: st.activeCssSha256 || '',
    },
    ...(sha
      ? {
          jsUrl: `/falcon-reach-runtime/${sha}/falcon-reach-runtime.js`,
          cssUrl: `/falcon-reach-runtime/${sha}/falcon-reach-runtime.css`,
        }
      : {}),
  };
  writeAtomic(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
}

function pruneStaticReleases(outDir, keepA, keepB, maxKeep = 5) {
  const entries = readdirSync(outDir, { withFileTypes: true });
  const dirs = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.staging-') || e.name === keepA || e.name === keepB) {
      continue;
    }
    if (!isValidSha(e.name)) continue;
    const p = join(outDir, e.name);
    dirs.push({ path: p, mtime: statSync(p).mtimeMs });
  }
  dirs.sort((a, b) => b.mtime - a.mtime);
  const extras = Math.max(0, maxKeep - 2);
  for (const d of dirs.slice(extras)) {
    rmSync(d.path, { recursive: true, force: true });
  }
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(
    [
      'FalconReach by Falcon Technix runtime updater',
      '',
      'Usage:',
      '  falcon-reach-update [--check | --apply | --rollback] [--out <dir>] [--policy <file>]',
      '                      [--manifest-url <url>] [--repo <owner/repo>] [--api-base <url>]',
      '                      [--ssh] [--json]',
    ].join('\n'),
  );
  process.exit(0);
}

const policyRaw =
  args.policyPath && existsSync(args.policyPath)
    ? JSON.parse(readFileSync(args.policyPath, 'utf8'))
    : DEFAULT_UPDATE_POLICY;
const policy = normalizeUpdatePolicy({
  ...policyRaw,
  ...(args.repo ? { repo: args.repo } : {}),
  ...(args.manifestUrl ? { manifestUrl: args.manifestUrl } : {}),
});

const apiBase = (
  args.apiBase ||
  process.env.FALCON_REACH_GITHUB_API_URL ||
  'https://api.github.com'
).replace(/\/+$/, '');
const token = process.env.FALCON_REACH_GITHUB_TOKEN || process.env.GITHUB_TOKEN || '';
const baseHeaders = {
  Accept: 'application/vnd.github+json',
  'User-Agent': 'falcon-reach-updater',
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
};

// Static asset directory mode (--out <dir>)
if (args.outDir) {
  const outDir = resolve(args.outDir);
  mkdirSync(outDir, { recursive: true });
  const statePath = join(outDir, 'state.json');
  const state = existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, 'utf8'))
    : {
        activeSha: '',
        activeVersion: '',
        activeJsSha256: '',
        activeCssSha256: '',
        previousSha: '',
        previousVersion: '',
        previousJsSha256: '',
        previousCssSha256: '',
        etag: '',
        lastUpdateAt: 0,
      };

  if (args.rollback) {
    if (!state.previousSha || !existsSync(join(outDir, state.previousSha, 'falcon-reach-runtime.js'))) {
      console.error('No previous static release available for rollback.');
      process.exit(1);
    }
    const next = {
      ...state,
      activeSha: state.previousSha,
      activeVersion: state.previousVersion,
      activeJsSha256: state.previousJsSha256 || '',
      activeCssSha256: state.previousCssSha256 || '',
      previousSha: state.activeSha,
      previousVersion: state.activeVersion,
      previousJsSha256: state.activeJsSha256 || '',
      previousCssSha256: state.activeCssSha256 || '',
      lastUpdateAt: Math.floor(Date.now() / 1000),
    };
    writeServedManifest(outDir, next, policy);
    writeAtomic(statePath, JSON.stringify(next, null, 2) + '\n');
    const out = { ok: true, rolledBack: true, activeSha: next.activeSha, activeVersion: next.activeVersion };
    if (args.json) writeFileSync(process.stdout.fd, JSON.stringify(out, null, 2) + '\n');
    else console.log(`Rolled back to ${next.activeVersion} (${next.activeSha.slice(0, 8)})`);
    process.exit(0);
  }

  let manifest = null;
  let assetMap = null;
  let notModified = false;
  let nextEtag = state.etag || '';

  const directUrl = args.manifestUrl || policy.manifestUrl;
  if (directUrl) {
    const reqHeaders = { Accept: 'application/json', ...(state.etag ? { 'If-None-Match': state.etag } : {}) };
    const res = await fetch(directUrl, { headers: reqHeaders });
    if (res.status === 304) {
      notModified = true;
    } else if (res.ok) {
      nextEtag = res.headers.get('etag') || nextEtag;
      manifest = await res.json();
      const base = directUrl.replace(/[^/]+$/, '');
      assetMap = {
        'falcon-reach-runtime.js': {
          url: new URL(manifest.assets?.js || 'falcon-reach-runtime.js', base).toString(),
        },
        'falcon-reach-runtime.css': {
          url: new URL(manifest.assets?.css || 'falcon-reach-runtime.css', base).toString(),
        },
      };
    }
  } else {
    const [owner, repoName] = policy.repo.split('/');
    let tag = 'latest-runtime';
    if (policy.mode === 'pinned' && policy.pinnedRef && !isValidSha(policy.pinnedRef)) {
      tag = policy.pinnedRef;
    } else if (
      policy.channel === 'stable' ||
      policy.mode === 'auto-patch' ||
      policy.mode === 'auto-minor' ||
      policy.mode === 'auto-major'
    ) {
      const listRes = await fetch(`${apiBase}/repos/${owner}/${repoName}/releases?per_page=15`, {
        headers: baseHeaders,
      });
      if (listRes.ok) {
        const rels = await listRes.json();
        for (const r of rels) {
          if (r.draft || r.tag_name === 'latest-runtime') continue;
          if (r.prerelease && !policy.allowPrerelease && policy.channel !== 'beta') continue;
          tag = r.tag_name;
          break;
        }
      }
    }

    const relHeaders = { ...baseHeaders, ...(state.etag ? { 'If-None-Match': state.etag } : {}) };
    const relRes = await fetch(`${apiBase}/repos/${owner}/${repoName}/releases/tags/${encodeURIComponent(tag)}`, {
      headers: relHeaders,
    });
    if (relRes.status === 304) {
      notModified = true;
    } else if (relRes.ok) {
      nextEtag = relRes.headers.get('etag') || nextEtag;
      const rel = await relRes.json();
      assetMap = Object.fromEntries((rel.assets || []).map((a) => [a.name, a]));
      const mAsset = assetMap['manifest.json'];
      if (mAsset) {
        const mUrl = mAsset.url || mAsset.browser_download_url;
        const mRes = await fetch(mUrl, { headers: { ...baseHeaders, Accept: 'application/octet-stream' } });
        if (mRes.ok) manifest = await mRes.json();
      }
    }
  }

  if (notModified) {
    const out = { ok: true, hasUpdate: false, applied: false, reason: 'not modified (ETag 304)' };
    if (args.json) writeFileSync(process.stdout.fd, JSON.stringify(out, null, 2) + '\n');
    else console.log('hasUpdate=false shouldApply=false reason="not modified (ETag 304)"');
    process.exit(0);
  }

  if (!manifest || !isValidSha(manifest.commitSha)) {
    console.error('Failed to query valid remote runtime manifest.');
    process.exit(2);
  }

  const installed = { version: state.activeVersion || '0.0.0', commitSha: state.activeSha || '' };
  const remote = {
    version: manifest.version,
    commitSha: manifest.commitSha,
    branch: manifest.branch,
    prerelease: manifest.prerelease,
  };
  const decision = evaluateUpdateDecision(policy, installed, remote, new Date());
  const out = { policy, installed, remote, decision, applied: false };

  if (args.apply && decision.shouldApply) {
    const jsAsset = assetMap?.['falcon-reach-runtime.js'];
    const cssAsset = assetMap?.['falcon-reach-runtime.css'];
    if (!jsAsset || !cssAsset) {
      console.error('Release is missing falcon-reach-runtime.js or .css');
      process.exit(2);
    }
    const dlHeaders = directUrl ? {} : { ...baseHeaders, Accept: 'application/octet-stream' };
    const [jsRes, cssRes] = await Promise.all([
      fetch(jsAsset.url || jsAsset.browser_download_url, { headers: dlHeaders }),
      fetch(cssAsset.url || cssAsset.browser_download_url, { headers: dlHeaders }),
    ]);
    if (!jsRes.ok || !cssRes.ok) {
      console.error('Failed downloading runtime assets.');
      process.exit(2);
    }
    const jsBuf = Buffer.from(await jsRes.arrayBuffer());
    const cssBuf = Buffer.from(await cssRes.arrayBuffer());
    if (jsBuf.length < 128 || cssBuf.length < 32) {
      console.error('Downloaded runtime asset failed minimum size check.');
      process.exit(2);
    }

    const gotJs = sha256Hex(jsBuf);
    const gotCss = sha256Hex(cssBuf);
    if (policy.requireVerifiedChecksum) {
      const wantJs = manifest.sha256?.js || '';
      const wantCss = manifest.sha256?.css || '';
      if (!wantJs || !wantCss) {
        console.error('Manifest missing required sha256 checksums.');
        process.exit(2);
      }
      if (gotJs.toLowerCase() !== wantJs.toLowerCase() || gotCss.toLowerCase() !== wantCss.toLowerCase()) {
        console.error('SHA-256 checksum mismatch.');
        process.exit(2);
      }
    }

    const shaKey = manifest.commitSha.trim().toLowerCase();
    const stageDir = join(outDir, `.staging-${shaKey}-${Date.now()}`);
    const targetDir = join(outDir, shaKey);
    mkdirSync(stageDir, { recursive: true });
    writeFileSync(join(stageDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    writeFileSync(join(stageDir, 'falcon-reach-runtime.js'), jsBuf);
    writeFileSync(join(stageDir, 'falcon-reach-runtime.css'), cssBuf);
    if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true });
    renameSync(stageDir, targetDir);

    const next = {
      activeSha: shaKey,
      activeVersion: manifest.version,
      activeJsSha256: gotJs,
      activeCssSha256: gotCss,
      previousSha: state.activeSha && state.activeSha !== shaKey ? state.activeSha : state.previousSha,
      previousVersion:
        state.activeSha && state.activeSha !== shaKey ? state.activeVersion : state.previousVersion,
      previousJsSha256:
        state.activeSha && state.activeSha !== shaKey ? state.activeJsSha256 : state.previousJsSha256,
      previousCssSha256:
        state.activeSha && state.activeSha !== shaKey ? state.activeCssSha256 : state.previousCssSha256,
      etag: nextEtag,
      lastUpdateAt: Math.floor(Date.now() / 1000),
    };
    writeServedManifest(outDir, next, policy);
    writeAtomic(statePath, JSON.stringify(next, null, 2) + '\n');
    pruneStaticReleases(outDir, next.activeSha, next.previousSha, 5);
    out.applied = true;
  } else if (nextEtag && nextEtag !== state.etag) {
    writeAtomic(statePath, JSON.stringify({ ...state, etag: nextEtag }, null, 2) + '\n');
  }

  if (args.json) writeFileSync(process.stdout.fd, JSON.stringify(out, null, 2) + '\n');
  else {
    console.log(
      `hasUpdate=${decision.hasUpdate} shouldApply=${decision.shouldApply} applied=${out.applied} reason="${decision.reason}"`,
    );
  }
  process.exit(0);
}

// npm package install mode (no --out)
let installed = { version: '0.0.0', commitSha: '' };
const pkgPath = resolve(process.cwd(), 'package.json');
if (existsSync(pkgPath)) {
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const lockPath = resolve(process.cwd(), 'package-lock.json');
    let sha = '';
    if (existsSync(lockPath)) {
      const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
      const entry = lock.packages?.['node_modules/@falcontechnix/falcon-reach'];
      if (entry?.resolved) {
        const m = /#([a-f0-9]{7,40})$/i.exec(entry.resolved);
        if (m) sha = m[1];
      }
      if (entry?.version) installed.version = entry.version;
    }
    if (!installed.version || installed.version === '0.0.0') {
      installed.version = pkg.dependencies?.['@falcontechnix/falcon-reach'] ?? '0.0.0';
    }
    installed.commitSha = sha;
  } catch {
    /* keep defaults */
  }
}

let remote = null;
if (args.manifestUrl || policy.manifestUrl) {
  const res = await fetch(args.manifestUrl || policy.manifestUrl);
  if (res.ok) {
    const m = await res.json();
    remote = { version: m.version, commitSha: m.commitSha, branch: m.branch, prerelease: m.prerelease };
  }
} else {
  const [owner, repoName] = policy.repo.split('/');
  const relRes = await fetch(`${apiBase}/repos/${owner}/${repoName}/releases/tags/latest-runtime`, {
    headers: baseHeaders,
  });
  if (relRes.ok) {
    const rel = await relRes.json();
    const manifestAsset = rel.assets?.find((a) => a.name === 'manifest.json');
    if (manifestAsset) {
      const mRes = await fetch(manifestAsset.url || manifestAsset.browser_download_url, {
        headers: { ...baseHeaders, Accept: 'application/octet-stream' },
      });
      if (mRes.ok) {
        const m = await mRes.json();
        remote = { version: m.version, commitSha: m.commitSha, branch: m.branch, prerelease: m.prerelease };
      }
    }
  }
  if (!remote) {
    const branchRes = await fetch(
      `${apiBase}/repos/${owner}/${repoName}/commits/${encodeURIComponent(policy.branch)}`,
      { headers: baseHeaders },
    );
    if (branchRes.ok) {
      const commit = await branchRes.json();
      remote = { version: installed.version || '1.0.0', commitSha: commit.sha, branch: policy.branch };
    }
  }
}

if (!remote) {
  console.error('Failed to query remote falcon-reach version.');
  process.exit(2);
}

const decision = evaluateUpdateDecision(policy, installed, remote, new Date());
const result = { policy, installed, remote, decision };

if (args.apply && decision.shouldApply) {
  const ref =
    policy.mode === 'pinned' && policy.pinnedRef ? policy.pinnedRef : remote.commitSha || policy.branch;
  const spec = args.ssh ? `git+ssh://git@github.com/${policy.repo}.git#${ref}` : `github:${policy.repo}#${ref}`;
  execSync(`npm install --no-audit --no-fund ${spec}`, {
    cwd: process.cwd(),
    stdio: 'inherit',
  });
  result.applied = true;
}

if (args.json) {
  writeFileSync(process.stdout.fd, JSON.stringify(result, null, 2) + '\n');
} else {
  console.log(
    `hasUpdate=${decision.hasUpdate} shouldApply=${decision.shouldApply} reason="${decision.reason}"`,
  );
}
