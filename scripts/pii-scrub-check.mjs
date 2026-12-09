// SPDX-License-Identifier: AGPL-3.0-only

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'demo-dist',
  'target',
  '.git',
]);

const TEXT_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.css',
  '.html',
  '.json',
  '.md',
  '.rs',
  '.go',
  '.toml',
  '.mod',
  '.sum',
  '.yml',
  '.yaml',
  '.svg',
  '.service',
  '.example',
  '.txt',
  '',
]);

const FORBIDDEN_PATTERNS = [
  { name: 'personal-first-name', re: /\bjustin\b/i },
  { name: 'personal-last-name', re: /\bearl\b/i },
  { name: 'internal-contact-mark', re: /\bMark\b/ },
  { name: 'internal-contact-jared', re: /\bJared\b/ },
  { name: 'internal-contact-joe', re: /\bJoe\b/ },
  { name: 'gmail-address', re: /@gmail\.com/i },
  { name: 'non-licensing-email', re: /[a-z0-9._%+-]+@falcontechnix\.com/gi, allow: ['licensing@falcontechnix.com'] },
  { name: 'kvn-aust', re: /kvn_?aust/i },
  { name: 'fog-bank', re: /fog-?bank/i },
  { name: 'fogcam', re: /fogcam/i },
  { name: 'sfsu', re: /\bSFSU\b/ },
  { name: 'wandermage', re: /wandermage/i },
  { name: 'chegnus', re: /chegnus/i },
  { name: 'mingkaster', re: /mingkaster/i },
  { name: 'jordanbanana', re: /jordanbanana/i },
  { name: 'internal-host-baguette', re: /\bbaguette\b/i },
  { name: 'internal-host-pretzel', re: /\bpretzel\b/i },
  { name: 'internal-host-crouton', re: /\bcrouton\b/i },
  { name: 'internal-host-focaccia', re: /\bfocaccia\b/i },
  { name: 'internal-host-sumu', re: /\bsumu\b/i },
  { name: 'vlan-subnet', re: /10\.241\.64\./ },
  { name: 'lan-subnet', re: /192\.168\.[0-9./]+/g, allow: ['192.168.0.0/16'] },
  { name: 'windows-user-path', re: /C:\\Users\\/i },
  { name: 'paypal-merchant', re: /N89YGJE3AYHNA/ },
  { name: 'legacy-salt', re: /fogbank-line-1994/ },
  { name: 'github-token', re: /gh[opr]_[A-Za-z0-9]{20,}/ },
  { name: 'openai-key', re: /sk-[A-Za-z0-9]{20,}/ },
  { name: 'google-api-key', re: /AIza[0-9A-Za-z_-]{35}/ },
];

const BINARY_MARKERS = [
  Buffer.from('Exif'),
  Buffer.from('http://ns.adobe.com'),
  Buffer.from('Photoshop'),
  Buffer.from('GPS'),
  Buffer.from('Falcon'),
];

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_META_CHUNKS = new Set(['tEXt', 'iTXt', 'zTXt', 'eXIf']);

const findings = [];

function scanPngMetadata(buf, rel) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    findings.push(`${rel}: invalid PNG signature`);
    return;
  }
  let offset = 8;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) break;
    if (PNG_META_CHUNKS.has(type)) {
      const payload = buf.subarray(dataStart, dataEnd);
      for (const marker of BINARY_MARKERS) {
        if (payload.includes(marker)) {
          findings.push(`${rel}: PNG ${type} metadata marker "${marker.toString()}"`);
        }
      }
    }
    offset = dataEnd + 4;
    if (type === 'IEND') break;
  }
}

function scanDir(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      scanDir(full);
      continue;
    }

    const rel = relative(ROOT, full).replace(/\\/g, '/');
    if (rel === 'scripts/pii-scrub-check.mjs') continue;

    const ext = extname(entry).toLowerCase();
    if (ext === '.png') {
      scanPngMetadata(readFileSync(full), rel);
      continue;
    }
    if (ext === '.jpg' || ext === '.jpeg') {
      const buf = readFileSync(full);
      for (const marker of BINARY_MARKERS) {
        if (buf.includes(marker)) {
          findings.push(`${rel}: binary metadata marker "${marker.toString()}"`);
        }
      }
      continue;
    }

    if (!TEXT_EXTS.has(ext) && !entry.startsWith('Dockerfile')) continue;

    const content = readFileSync(full, 'utf8');
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      for (const rule of FORBIDDEN_PATTERNS) {
        if (rule.allow) {
          const matches = line.match(rule.re) ?? [];
          for (const m of matches) {
            if (!rule.allow.includes(m.toLowerCase())) {
              findings.push(`${rel}:${i + 1}: [${rule.name}] ${m}`);
            }
          }
        } else if (rule.re.test(line)) {
          findings.push(`${rel}:${i + 1}: [${rule.name}]`);
        }
      }
    }
  }
}

scanDir(ROOT);

if (findings.length > 0) {
  console.error(`PII scrub check FAILED with ${findings.length} finding(s):`);
  for (const f of findings) console.error(`  - ${f}`);
  process.exit(1);
}

console.log('PII scrub check passed: 0 findings.');
