#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only

import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';

const VALID_BACKENDS = new Set(['rust', 'go']);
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

function buildEnv(cfg) {
  return [
    '# FalconReach by Falcon Technix environment configuration',
    '# Copy to /etc/falcon-reach.env (chmod 0640) before starting the service.',
    `FALCON_REACH_LISTEN_ADDR=${cfg.listenAddr}`,
    `FALCON_REACH_DB_PATH=${cfg.dbPath}`,
    `FALCON_REACH_HASH_SALT=${cfg.hashSalt}`,
    'FALCON_REACH_SALT_MODE=static',
    `FALCON_REACH_TIMEZONE=${cfg.timezone}`,
    'FALCON_REACH_TRUST_PROXY_IPS=127.0.0.1,::1',
    'FALCON_REACH_TRUST_EDGE_HEADERS=true',
    'FALCON_REACH_GEOIP_FALLBACK=auto',
    '# Optional offline MaxMind GeoLite2 / DB-IP .mmdb path:',
    '# FALCON_REACH_GEOIP_MMDB=/var/lib/falcon-reach/GeoLite2-City.mmdb',
    'FALCON_REACH_RATE_LIMIT_PER_MIN=60',
    'FALCON_REACH_RATE_LIMIT_BURST=20',
    'FALCON_REACH_CACHE_TTL_SECS=5',
    `FALCON_REACH_CORS_ORIGINS=${cfg.corsOrigin}`,
    `FALCON_REACH_ADMIN_TOKEN=${cfg.adminToken}`,
    'FALCON_REACH_IGNORE_BOTS=true',
    '',
  ].join('\n');
}

function buildSystemd(cfg) {
  const binPath =
    cfg.backend === 'rust'
      ? '/usr/local/bin/falcon-reach-server'
      : '/usr/local/bin/falcon-reach-server-go';
  return `[Unit]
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
`;
}

function buildProxySnippet(cfg) {
  if (cfg.proxy === 'caddy') {
    return {
      filename: 'falcon-reach.caddy',
      content: `# Include inside your site block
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
`,
    };
  }
  if (cfg.proxy === 'nginx') {
    return {
      filename: 'falcon-reach.nginx.conf',
      content: `location ~ ^/api/(visit|visitors|live|pixel\\.gif)$ {
    proxy_pass http://${cfg.listenAddr};
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header CF-Connecting-IP $http_cf_connecting_ip;
    proxy_set_header CF-IPCountry $http_cf_ipcountry;
    proxy_set_header CF-Region-Code $http_cf_region_code;
}
`,
    };
  }
  return null;
}

function buildEmbedSnippet(cfg) {
  return `<!-- React usage -->
// import '@falcontechnix/falcon-reach/styles.css';
// import { FalconReachMap } from '@falcontechnix/falcon-reach';
// <FalconReachMap apiBase="" site="${cfg.site}" assetBase="/falcon-reach-assets" />

<!-- Vanilla / static HTML usage -->
<div id="falcon-reach-mount"></div>
<script type="module">
  import { mountFalconReach } from './falcon-reach-runtime.js';
  mountFalconReach(document.getElementById('falcon-reach-mount'), {
    apiBase: '',
    site: '${cfg.site}',
    assetBase: '/falcon-reach-assets',
  });
</script>
`;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const nonInteractive = args['non-interactive'] === 'true' || args['yes'] === 'true';

  let cfg = {
    outDir: args['out'] || './falcon-reach-deploy',
    backend: VALID_BACKENDS.has(args['backend']) ? args['backend'] : 'rust',
    listenAddr: args['listen'] || '127.0.0.1:8096',
    dbPath: args['db'] || '/var/lib/falcon-reach/falcon-reach.sqlite',
    timezone: args['timezone'] || 'UTC',
    site: args['site'] || 'default',
    corsOrigin: args['cors'] || '*',
    proxy: VALID_PROXIES.has(args['proxy']) ? args['proxy'] : 'caddy',
    hashSalt: randomBytes(24).toString('hex'),
    adminToken: randomBytes(24).toString('hex'),
  };

  if (!nonInteractive) {
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      console.log('FalconReach by Falcon Technix deployer\n');
      cfg.outDir = await promptText(rl, 'Output directory', cfg.outDir);
      cfg.backend = await promptChoice(rl, 'Backend runtime (rust primary | go backup)', VALID_BACKENDS, cfg.backend);
      cfg.listenAddr = await promptText(rl, 'Listen address', cfg.listenAddr);
      cfg.dbPath = await promptText(rl, 'SQLite DB path', cfg.dbPath);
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
  writeFileSync(resolve(outPath, 'falcon-reach.env'), buildEnv(cfg), 'utf8');
  writeFileSync(resolve(outPath, 'falcon-reach.service'), buildSystemd(cfg), 'utf8');
  writeFileSync(resolve(outPath, 'embed.html'), buildEmbedSnippet(cfg), 'utf8');

  const proxySnippet = buildProxySnippet(cfg);
  if (proxySnippet) {
    writeFileSync(resolve(outPath, proxySnippet.filename), proxySnippet.content, 'utf8');
  }

  console.log(`Generated FalconReach deployment files in ${outPath} (backend=${cfg.backend}).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
