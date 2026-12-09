// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import {
  computeCommercialLicenseSignature,
  computeLoupeGeometry,
  createDemoVisitorData,
  getBrandIconSvg,
  getCountryName,
  getFlagUrl,
  getSpecialRegionIconSvg,
  getSpecialRegionMeta,
  getStateName,
  normalizeFalconReachManifest,
  normalizeUsStateCode,
  partitionCountryStats,
  registerFalconReachAttribution,
  resolveWorldSvgId,
  solveEllipseCircleTangent,
  STATE_PATHS,
  usDenseStarsOpacity,
  usStarsOpacity,
  usTrafficRatio,
  usVeilOpacity,
  verifyCommercialLicenseKey,
} from '../dist/core.js';
import {
  DEFAULT_UPDATE_POLICY,
  evaluateUpdateDecision,
  isTriggerPermitted,
  isWithinMaintenanceWindow,
  normalizeRuntimeManifest,
  normalizeUpdatePolicy,
} from '../dist/updater.js';

const ROOT = resolve(import.meta.dirname, '..');

test('US state normalization handles codes, prefixed codes, and full names', () => {
  assert.equal(normalizeUsStateCode('va'), 'VA');
  assert.equal(normalizeUsStateCode('US-CA'), 'CA');
  assert.equal(normalizeUsStateCode('New Mexico'), 'NM');
  assert.equal(normalizeUsStateCode('Washington, D.C.'), 'DC');
  assert.equal(normalizeUsStateCode('not-a-state'), null);
  assert.equal(getStateName('VA'), 'Virginia');
  assert.equal(STATE_PATHS.length, 51);
});

test('Country names, flags, special regions, and world SVG ID resolution work cleanly', () => {
  assert.equal(getCountryName('??'), 'Unlocated / No GeoIP');
  assert.equal(getCountryName('T1'), 'Tor Network (T1)');
  assert.equal(getCountryName('A1'), 'Anonymous Proxy (A1)');
  assert.equal(getCountryName('US'), 'United States');

  assert.equal(getSpecialRegionMeta('T1')?.label, 'TOR');
  assert.equal(getSpecialRegionMeta('??')?.label, 'Unlocated');
  assert.equal(getSpecialRegionMeta('US'), null);
  assert.ok(getSpecialRegionIconSvg('tor').includes('frx-ico-tor'));
  assert.ok(getSpecialRegionIconSvg('unknown').includes('frx-ico-unknown'));

  assert.equal(getFlagUrl('US', '/assets'), '/assets/flags/us.png');
  assert.equal(getFlagUrl('us-va', '/assets'), '/assets/flags/us-va.png');
  assert.equal(getFlagUrl('us-dc', '/assets'), null);
  assert.equal(getFlagUrl('??', '/assets'), null);
  assert.equal(getFlagUrl('T1', '/assets'), null);
  assert.equal(getFlagUrl('A1', '/assets'), null);

  const worldSvg = readFileSync(resolve(ROOT, 'assets', 'maps', 'world.svg'), 'utf8');
  const ids = new Set(
    [...worldSvg.matchAll(/id="([a-z_ ]+)"/gi)].map((m) => (m[1] ?? '').toLowerCase()),
  );
  assert.equal(resolveWorldSvgId('US', ids), 'usa');
  assert.equal(resolveWorldSvgId('GB', ids), 'britain');
  assert.equal(resolveWorldSvgId('DE', ids), 'germany');
  assert.equal(resolveWorldSvgId('KR', ids), 'south korea');
  assert.equal(resolveWorldSvgId('??', ids), null);
  assert.equal(resolveWorldSvgId('T1', ids), null);
});

test('partitionCountryStats puts real countries first, network chips next, and obeys unknownDisplay', () => {
  const input = [
    { c: '??', views: 4975, uniques: 4471 },
    { c: 'T1', views: 2, uniques: 2 },
    { c: 'US', views: 2555, uniques: 1705 },
    { c: 'DE', views: 203, uniques: 172 },
  ];

  const trailing = partitionCountryStats(input, 'trailing');
  assert.deepEqual(
    trailing.chips.map((x) => x.c),
    ['US', 'DE', 'T1', '??'],
  );
  assert.equal(trailing.unknown?.views, 4975);

  const footnote = partitionCountryStats(input, 'footnote');
  assert.deepEqual(
    footnote.chips.map((x) => x.c),
    ['US', 'DE', 'T1'],
  );
  assert.equal(footnote.unknown?.views, 4975);

  const hidden = partitionCountryStats(input, 'hide');
  assert.deepEqual(
    hidden.chips.map((x) => x.c),
    ['US', 'DE', 'T1'],
  );
});

test('US choropleth sqrt scaling and opacity clamps behave as expected', () => {
  assert.equal(usTrafficRatio(0, 100), 0);
  assert.equal(usTrafficRatio(25, 100), 0.5);
  assert.equal(usTrafficRatio(100, 100), 1);

  assert.equal(usVeilOpacity(0), 0.94);
  assert.equal(usVeilOpacity(1), 0.12);
  assert.equal(usStarsOpacity(0), 0);
  assert.ok(usStarsOpacity(1) <= 0.85);
  assert.equal(usDenseStarsOpacity(0.5), 0);
  assert.ok(usDenseStarsOpacity(1) > 0.6);
});

test('Loupe geometry computes tangent segments between US ellipse and world circle', () => {
  const container = { left: 0, top: 0, right: 980, width: 980, height: 340 };
  const us = { left: 40, top: 20, right: 480, width: 440, height: 300 };
  const world = { left: 560, top: 40, right: 940, width: 380, height: 248 };

  const geom = computeLoupeGeometry(container, us, world);
  assert.ok(geom.circle !== null);
  assert.equal(geom.lines.length, 2);
  assert.ok(geom.beamPolygon !== null && geom.beamPolygon.length > 0);

  const up = solveEllipseCircleTangent(geom.ellipse, geom.circle, true);
  assert.ok(up !== null);
  const [x1, y1, x2, y2] = up;
  const dist =
    Math.abs((x2 - x1) * (geom.circle.cy - y1) - (y2 - y1) * (geom.circle.cx - x1)) /
    Math.hypot(x2 - x1, y2 - y1);
  assert.ok(Math.abs(dist - geom.circle.r) < 0.05);
});

test('Brand icon SVGs and commercial license verifier work', () => {
  for (const size of ['sm', 'md', 'lg'] as const) {
    const svg = getBrandIconSvg(size, { theme: 'dark' });
    assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'));
  }

  const sig = computeCommercialLicenseSignature('EXAMPLECOM', 'A1B2');
  const validKey = `FRX-FT-EXAMPLECOM-A1B2-${sig}`;
  assert.equal(verifyCommercialLicenseKey(validKey, 'example.com'), true);
  assert.equal(verifyCommercialLicenseKey(validKey, 'other.org'), false);
  assert.equal(verifyCommercialLicenseKey('FRX-FT-EXAMPLECOM-A1B2-00000000', 'example.com'), false);
});

test('Demo visitor dataset provides 144 buckets and sorted regional stats', () => {
  const demo = createDemoVisitorData(1_780_000_000);
  assert.equal(demo.buckets.length, 144);
  assert.ok(demo.views > 0 && demo.uniques > 0);
  assert.ok(demo.countries.length > 10);
  assert.ok(demo.us_states.length > 10);
  assert.equal(demo.unknown_views, 18);
});

test('Runtime manifest normalizer and safe attribution registration handle non-browser envs', () => {
  assert.equal(normalizeFalconReachManifest(null), null);
  assert.equal(
    normalizeFalconReachManifest({ active: false, commitSha: 'abc1234', assets: { js: 'a.js' } }),
    null,
  );

  const normalized = normalizeFalconReachManifest({
    version: '1.1.0',
    commitSha: 'deadbeef1234',
    jsUrl: '/falcon-reach-runtime/falcon-reach-runtime.deadbeef.js',
    cssUrl: '/falcon-reach-runtime/falcon-reach-runtime.deadbeef.css',
  });
  assert.ok(normalized !== null);
  assert.equal(normalized.shortSha, 'deadbeef');
  assert.equal(normalized.assets.js, '/falcon-reach-runtime/falcon-reach-runtime.deadbeef.js');

  const handle = registerFalconReachAttribution();
  handle.updateTheme(false);
  handle.unregister();
});

test('Auto-update policy engine evaluates modes, maintenance windows, and triggers', () => {
  const normalized = normalizeUpdatePolicy({
    mode: 'auto-minor',
    unknownDisplay: 'footnote',
    pollIntervalMinutes: 99999,
  });
  assert.equal(normalized.unknownDisplay, 'footnote');
  assert.equal(normalized.pollIntervalMinutes, 10080);
  assert.equal(normalized.repo, DEFAULT_UPDATE_POLICY.repo);

  const dPatch = evaluateUpdateDecision(
    normalized,
    { version: '1.1.0', commitSha: 'aaaa000011112222' },
    { version: '1.1.1', commitSha: 'bbbb1111cccc2222' },
    new Date('2026-12-08T03:00:00Z'),
  );
  assert.equal(dPatch.shouldApply, true);
  assert.equal(dPatch.bump, 'patch');

  const dMajor = evaluateUpdateDecision(
    normalized,
    { version: '1.1.0', commitSha: 'aaaa000011112222' },
    { version: '2.0.0', commitSha: 'dddd3333eeee4444' },
    new Date('2026-12-08T03:00:00Z'),
  );
  assert.equal(dMajor.hasUpdate, true);
  assert.equal(dMajor.shouldApply, false);

  const overnightWin = { enabled: true, startHourUtc: 22, endHourUtc: 4, daysOfWeek: [0, 1, 2, 3, 4, 5, 6] };
  assert.equal(isWithinMaintenanceWindow(overnightWin, new Date('2026-12-08T23:30:00Z')), true);
  assert.equal(isWithinMaintenanceWindow(overnightWin, new Date('2026-12-08T12:00:00Z')), false);

  const webhookOnly = normalizeUpdatePolicy({ trigger: 'webhook' });
  assert.equal(isTriggerPermitted(webhookOnly, 'webhook'), true);
  assert.equal(isTriggerPermitted(webhookOnly, 'poll'), false);
  assert.equal(isTriggerPermitted(webhookOnly, 'manual'), true);

  const runtimeManifest = normalizeRuntimeManifest({
    version: '1.2.0',
    commitSha: '1234567890abcdef',
    unknownDisplay: 'hide',
    updatedAt: 1780000000,
    assets: { js: '/falcon-reach-runtime/1234567890abcdef/falcon-reach-runtime.js', css: '' },
  });
  assert.equal(runtimeManifest?.unknownDisplay, 'hide');
  assert.equal(runtimeManifest?.updatedAt, 1780000000);
});
