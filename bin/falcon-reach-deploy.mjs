#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only

import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';

const VALID_BACKENDS = new Set(['rust', 'go', 'static']);
const VALID_MODES = new Set([
  'off',
  'notify',
  'auto-patch',
  'auto-minor',
  'auto-major',
  'auto-latest',
  'pinned',
]);
const VALID_TRIGGERS = new Set(['both', 'webhook', 'poll', 'manual']);
const VALID_CHANNELS = new Set(['main', 'stable', 'beta', 'custom']);
const VALID_UNKNOWN_DISPLAY = new Set(['trailing', 'footnote', 'hide']);
const VALID_PROXIES = new Set(['caddy', 'nginx', 'none']);

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (!cur?.startsWith('--')) continue;
    const eq = cur.indexOf('=');
    if (eq !== -1) {
      args[cur.slice(2, eq)] = cur.slice(eq + 1);
      continue;
    }
    const key = cur.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = 'true';
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

async function promptChoice(rl, label, validSet, fallback) {
  const opts = Array.from(validSet).join(' | ');
  while (true) {
    const raw = (await rl.question(`${label} [${opts}] (${fallback}): `)).trim().toLowerCase();
    const val = raw || fallback;
    if (validSet.has(val)) return val;
    console.log(`Invalid choice "${val}". Valid options: ${opts}`);
  }
}

async function promptText(rl, label, fallback) {
  const raw = (await rl.question(`${label} (${fallback}): `)).trim();
  return raw || fallback;
}

function buildPolicyJson(cfg) {
  return JSON.stringify(
    {
      enabled: cfg.mode !== 'off',
      mode: cfg.mode,
      trigger: cfg.trigger,
      channel: cfg.channel,
      branch: 'main',
      pollIntervalMinutes: cfg.pollIntervalMinutes,
      pinnedRef: cfg.pinnedRef || '',
      allowPrerelease: cfg.channel === 'beta',
      requireVerifiedChecksum: true,
      autoRollback: true,
      maintenanceWindow: {
        enabled: false,
        startHourUtc: 2,
        endHourUtc: 6,
        daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
      },
      unknownDisplay: cfg.unknownDisplay,
      repo: cfg.repo,
    },
    null,
    2,
  );
}

function buildEnv(cfg) {
  return [
    '# FalconReach by Falcon Technix environment configuration',
    '# Copy to /etc/falcon-reach.env (chmod 0640) before starting the service.',
    `FALCON_REACH_LISTEN_ADDR=${cfg.listenAddr}`,
    `FALCON_REACH_DB_PATH=${cfg.dbPath}`,
    `FALCON_REACH_RUNTIME_DIR=${cfg.runtimeDir}`,
    `FALCON_REACH_HASH_SALT=${cfg.hashSalt}`,
    'FALCON_REACH_SALT_MODE=static',
    `FALCON_REACH_TIMEZONE=${cfg.timezone}`,
    'FALCON_REACH_TRUST_PROXY_IPS=private,cloudflare',
    'FALCON_REACH_TRUST_EDGE_HEADERS=true',
    'FALCON_REACH_GEOIP_FALLBACK=mmdb',
    'FALCON_REACH_GEOIP_AUTO_UPDATE=true',
    'FALCON_REACH_GEOIP_UPDATE_HOURS=168',
    'FALCON_REACH_GEOIP_TOR_LIST=true',
    'FALCON_REACH_IGNORE_PRIVATE_IPS=true',
    '# Optional custom GeoIP MMDB URL or MaxMind license key:',
    '# FALCON_REACH_GEOIP_MMDB_URL=',
    '# FALCON_REACH_MAXMIND_LICENSE_KEY=',
    '# Optional static external MaxMind GeoLite2 / DB-IP .mmdb path:',
    '# FALCON_REACH_GEOIP_MMDB=/var/lib/falcon-reach/GeoLite2-City.mmdb',
    'FALCON_REACH_RATE_LIMIT_PER_MIN=60',
    'FALCON_REACH_RATE_LIMIT_BURST=20',
    'FALCON_REACH_CACHE_TTL_SECS=5',
    `FALCON_REACH_CORS_ORIGINS=${cfg.corsOrigin}`,
    `FALCON_REACH_ADMIN_TOKEN=${cfg.adminToken}`,
    'FALCON_REACH_IGNORE_BOTS=true',
    '',
    '# Auto-updater configuration',
    `FALCON_REACH_REPO=${cfg.repo}`,
    'FALCON_REACH_POLICY_FILE=/etc/falcon-reach/policy.json',
    `FALCON_REACH_WEBHOOK_SECRET=${cfg.webhookSecret}`,
    '# Optional direct manifest URL (bypasses GitHub API rate limits) and notification webhook:',
    'FALCON_REACH_MANIFEST_URL=',
    'FALCON_REACH_NOTIFY_WEBHOOK=',
    '# Required only if your source repository is private:',
    'FALCON_REACH_GITHUB_TOKEN=',
    '',
  ].join('\n');
}

function buildBackendScaffold(cfg) {
  if (cfg.backend === 'static') {
    const cleanDomain = cfg.domain.replace(/[^a-zA-Z0-9.-]/g, '');
    return {
      'update-falcon-reach.sh': `#!/usr/bin/env bash
set -euo pipefail
source /etc/falcon-reach.env
npx --yes @falcontechnix/falcon-reach falcon-reach-update \\
  --apply \\
  --repo "\${FALCON_REACH_REPO}" \\
  --out /var/www/html/${cleanDomain}/falcon-reach-runtime \\
  --policy /etc/falcon-reach/policy.json
`,
      'falcon-reach-updater.service': `[Unit]
Description=FalconReach Static Runtime Puller

[Service]
Type=oneshot
ExecStart=/usr/local/bin/update-falcon-reach.sh
`,
      'falcon-reach-updater.timer': `[Unit]
Description=Periodic FalconReach Runtime Check

[Timer]
OnBootSec=2min
OnUnitActiveSec=${cfg.pollIntervalMinutes}m

[Install]
WantedBy=timers.target
`,
    };
  }

  const binPath =
    cfg.backend === 'rust'
      ? '/usr/local/bin/falcon-reach-server'
      : '/usr/local/bin/falcon-reach-server-go';
  return {
    'falcon-reach.service': `[Unit]
Description=FalconReach Visitor Ledger (${cfg.backend})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
DynamicUser=yes
StateDirectory=falcon-reach
EnvironmentFile=/etc/falcon-reach.env
ExecStart=${binPath}
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/var/lib/falcon-reach

[Install]
WantedBy=multi-user.target
`,
  };
}

function buildProxySnippet(cfg) {
  if (cfg.proxy === 'caddy') {
    return {
      filename: 'falcon-reach.caddy',
      content: `# Include inside the ${cfg.domain} site block
handle /api/visit* {
\treverse_proxy ${cfg.listenAddr}
}
handle /api/visitors* {
\treverse_proxy ${cfg.listenAddr}
}
handle /api/live* {
\treverse_proxy ${cfg.listenAddr}
}
handle /api/pixel.gif* {
\treverse_proxy ${cfg.listenAddr}
}
handle /falcon-reach-runtime/* {
\treverse_proxy ${cfg.listenAddr}
}
handle /webhooks/falcon-reach {
\treverse_proxy ${cfg.listenAddr}
}
`,
    };
  }
  if (cfg.proxy === 'nginx') {
    return {
      filename: 'falcon-reach.nginx.conf',
      content: `# Include inside the ${cfg.domain} nginx server {} block
location ~ ^/api/(visit|visitors|live|pixel\\.gif)$ {
    proxy_pass http://${cfg.listenAddr};
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header CF-Connecting-IP $http_cf_connecting_ip;
    proxy_set_header CF-IPCountry $http_cf_ipcountry;
    proxy_set_header CF-Region-Code $http_cf_region_code;
    proxy_set_header CF-IPCity $http_cf_ipcity;
    proxy_set_header CloudFront-Viewer-Country $http_cloudfront_viewer_country;
    proxy_set_header CloudFront-Viewer-Country-Region $http_cloudfront_viewer_country_region;
    proxy_set_header X-Vercel-IP-Country $http_x_vercel_ip_country;
    proxy_set_header X-Vercel-IP-Country-Region $http_x_vercel_ip_country_region;
}

location /falcon-reach-runtime/ {
    proxy_pass http://${cfg.listenAddr};
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}

location = /webhooks/falcon-reach {
    proxy_pass http://${cfg.listenAddr};
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
`,
    };
  }
  return null;
}

function buildFrontendRuntimeLoader(cfg) {
  return `// SPDX-License-Identifier: AGPL-3.0-only
import * as React from 'react';
import * as ReactDOM from 'react-dom';
import * as jsxRuntime from 'react/jsx-runtime';
import * as BundledFalconReach from '@falcontechnix/falcon-reach';
import {
  fetchFalconReachManifest,
  loadFalconReachRuntime,
  type UnknownDisplayMode,
} from '@falcontechnix/falcon-reach/updater';

export type FalconReachModule = typeof BundledFalconReach;

export interface LoadedFalconReach {
  mod: FalconReachModule;
  unknownDisplay: UnknownDisplayMode;
  version: string;
}

export async function loadFalconReachWidgetRuntime(): Promise<LoadedFalconReach> {
  try {
    const manifest = await fetchFalconReachManifest('/falcon-reach-runtime/manifest.json');
    if (!manifest || manifest.active === false) {
      return {
        mod: BundledFalconReach,
        unknownDisplay: '${cfg.unknownDisplay}',
        version: 'bundled',
      };
    }
    const loaded = await loadFalconReachRuntime(manifest, {
      hostReact: { React, ReactDOM, jsxRuntime },
      verifyIntegrity: true,
      reportFailureUrl: '/falcon-reach-runtime/report-failure',
    });
    return {
      mod: loaded.exports as unknown as FalconReachModule,
      unknownDisplay: manifest.unknownDisplay ?? '${cfg.unknownDisplay}',
      version: manifest.version,
    };
  } catch {
    return {
      mod: BundledFalconReach,
      unknownDisplay: '${cfg.unknownDisplay}',
      version: 'bundled',
    };
  }
}
`;
}

function buildEmbedSnippet(cfg) {
  return `<!-- React usage -->
// import '@falcontechnix/falcon-reach/styles.css';
// import { FalconReachMap } from '@falcontechnix/falcon-reach';
// <FalconReachMap apiBase="" site="${cfg.site}" assetBase="/falcon-reach-assets" unknownDisplay="${cfg.unknownDisplay}" />

<!-- Vanilla / static HTML auto-updated usage -->
<div id="falcon-reach-mount"></div>
<script type="module">
  import { fetchFalconReachManifest, loadFalconReachRuntime } from '@falcontechnix/falcon-reach/updater';
  const manifest = await fetchFalconReachManifest('/falcon-reach-runtime/manifest.json');
  if (manifest) {
    const { exports } = await loadFalconReachRuntime(manifest, { verifyIntegrity: true });
    exports.mountFalconReach(document.getElementById('falcon-reach-mount'), {
      apiBase: '',
      site: '${cfg.site}',
      assetBase: '/falcon-reach-assets',
      unknownDisplay: manifest.unknownDisplay || '${cfg.unknownDisplay}',
    });
  }
</script>
`;
}

function buildChecklist(cfg, outDir) {
  const buildStep =
    cfg.backend === 'rust'
      ? 'Download `falcon-reach-server-linux-amd64` from GitHub Releases (verify via `binaries.sha256`) or build with `cd backends/rust && cargo build --release`.'
      : cfg.backend === 'go'
        ? 'Download `falcon-reach-server-go-linux-amd64` (or `arm64`) from GitHub Releases (verify via `binaries.sha256`) or build with `cd backends/go && CGO_ENABLED=0 go build -o falcon-reach-server-go ./cmd/falcon-reach-server`.'
        : 'Copy `update-falcon-reach.sh` to `/usr/local/bin/update-falcon-reach.sh` (`chmod +x`) and enable `falcon-reach-updater.timer`.';

  return `# FalconReach Deployment Bundle (${cfg.domain})

Generated directory: \`${outDir}\`
Backend runtime: \`${cfg.backend}\`
Source repository: \`${cfg.repo}\`
Update policy: \`mode=${cfg.mode}\`, \`trigger=${cfg.trigger}\`, \`channel=${cfg.channel}\`, \`unknownDisplay=${cfg.unknownDisplay}\`

## Setup Steps

1. Copy \`policy.json\` to \`/etc/falcon-reach/policy.json\`.
2. Review \`falcon-reach.env\`, install it at \`/etc/falcon-reach.env\` (\`chmod 0640\`), and set \`FALCON_REACH_GITHUB_TOKEN\` if pointing at a private repo.
3. ${buildStep}
4. Install \`${cfg.backend === 'static' ? 'falcon-reach-updater.service and falcon-reach-updater.timer' : 'falcon-reach.service'}\` into \`/etc/systemd/system/\` and enable it.
5. Include the generated reverse-proxy config (${cfg.proxy}) in your web server configuration and reload it.
6. In GitHub repo settings -> Webhooks, add \`https://${cfg.domain}/webhooks/falcon-reach\` with content type \`application/json\`, secret matching \`FALCON_REACH_WEBHOOK_SECRET\`, subscribing to \`release\` and \`workflow_run\` events.
`;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const nonInteractive = args['non-interactive'] === 'true' || args['yes'] === 'true' || !stdin.isTTY;

  const backend = VALID_BACKENDS.has(String(args['backend'] ?? '').toLowerCase())
    ? String(args['backend']).toLowerCase()
    : 'rust';
  const mode = VALID_MODES.has(String(args['mode'] ?? '').toLowerCase())
    ? String(args['mode']).toLowerCase()
    : 'auto-latest';
  const trigger = VALID_TRIGGERS.has(String(args['trigger'] ?? '').toLowerCase())
    ? String(args['trigger']).toLowerCase()
    : 'both';
  const channel = VALID_CHANNELS.has(String(args['channel'] ?? '').toLowerCase())
    ? String(args['channel']).toLowerCase()
    : 'main';
  const unknownDisplay = VALID_UNKNOWN_DISPLAY.has(String(args['unknown'] ?? '').toLowerCase())
    ? String(args['unknown']).toLowerCase()
    : 'trailing';
  const proxy = VALID_PROXIES.has(String(args['proxy'] ?? '').toLowerCase())
    ? String(args['proxy']).toLowerCase()
    : 'caddy';

  const cfg = {
    outDir: args['out'] || args['target'] || './falcon-reach-deploy',
    domain: String(args['domain'] || 'example.com'),
    backend,
    repo: String(args['repo'] || 'sworrl/falcon-reach'),
    mode,
    trigger,
    channel,
    pollIntervalMinutes: Math.max(1, Number(args['poll'] ?? 30) || 30),
    pinnedRef: String(args['pinned'] || ''),
    unknownDisplay,
    listenAddr: args['listen'] || '127.0.0.1:8096',
    dbPath: args['db'] || '/var/lib/falcon-reach/falcon-reach.sqlite',
    runtimeDir: args['runtime-dir'] || '/var/lib/falcon-reach/runtime',
    timezone: args['timezone'] || 'UTC',
    site: args['site'] || 'default',
    corsOrigin: args['cors'] || '*',
    proxy,
    hashSalt: randomBytes(24).toString('hex'),
    webhookSecret: randomBytes(32).toString('hex'),
    adminToken: randomBytes(24).toString('hex'),
  };

  if (!nonInteractive) {
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      console.log('FalconReach by Falcon Technix - Interactive Deployment Generator\n');
      cfg.outDir = await promptText(rl, 'Output directory', cfg.outDir);
      cfg.domain = await promptText(rl, 'Site domain', cfg.domain);
      cfg.backend = await promptChoice(rl, 'Backend runtime (rust primary | go backup | static)', VALID_BACKENDS, cfg.backend);
      cfg.repo = await promptText(rl, 'Source GitHub repo', cfg.repo);
      cfg.mode = await promptChoice(rl, 'Auto-update policy mode', VALID_MODES, cfg.mode);
      cfg.trigger = await promptChoice(rl, 'Update trigger', VALID_TRIGGERS, cfg.trigger);
      cfg.channel = await promptChoice(rl, 'Release channel', VALID_CHANNELS, cfg.channel);
      cfg.pollIntervalMinutes = Math.max(1, Number(await promptText(rl, 'Poll interval (minutes)', String(cfg.pollIntervalMinutes))) || 30);
      cfg.pinnedRef = cfg.mode === 'pinned' ? await promptText(rl, 'Pinned tag or SHA', cfg.pinnedRef) : '';
      cfg.unknownDisplay = await promptChoice(rl, 'Unlocated chip display', VALID_UNKNOWN_DISPLAY, cfg.unknownDisplay);
      cfg.listenAddr = await promptText(rl, 'Listen address', cfg.listenAddr);
      cfg.dbPath = await promptText(rl, 'SQLite DB path', cfg.dbPath);
      cfg.runtimeDir = await promptText(rl, 'Runtime updater storage path', cfg.runtimeDir);
      cfg.timezone = await promptText(rl, 'IANA timezone for today counters', cfg.timezone);
      cfg.site = await promptText(rl, 'Site slug', cfg.site);
      cfg.corsOrigin = await promptText(rl, 'Allowed CORS origin', cfg.corsOrigin);
      cfg.proxy = await promptChoice(rl, 'Reverse proxy snippet', VALID_PROXIES, cfg.proxy);
    } finally {
      rl.close();
    }
  }

  const outPath = resolve(cfg.outDir);
  mkdirSync(outPath, { recursive: true });

  const files = {
    'policy.json': buildPolicyJson(cfg) + '\n',
    'falcon-reach.env': buildEnv(cfg),
    'falconReachRuntime.ts': buildFrontendRuntimeLoader(cfg),
    'embed.html': buildEmbedSnippet(cfg),
    'DEPLOY-CHECKLIST.md': buildChecklist(cfg, outPath),
    ...buildBackendScaffold(cfg),
  };
  const proxySnippet = buildProxySnippet(cfg);
  if (proxySnippet) {
    files[proxySnippet.filename] = proxySnippet.content;
  }

  for (const [name, content] of Object.entries(files)) {
    writeFileSync(resolve(outPath, name), content, 'utf8');
  }

  console.log(`Generated FalconReach deployment files in ${outPath} (backend=${cfg.backend}).`);
  console.log(`Files: ${Object.keys(files).join(', ')}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
