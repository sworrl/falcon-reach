// SPDX-License-Identifier: AGPL-3.0-only

import type { CountryStat, StateStat, TrafficBucket, VisitorLedgerData } from './types';

const DEMO_COUNTRIES: readonly CountryStat[] = [
  { c: 'US', views: 2680, uniques: 1840 },
  { c: 'DE', views: 215, uniques: 184 },
  { c: 'GB', views: 192, uniques: 179 },
  { c: 'CA', views: 138, uniques: 112 },
  { c: 'NL', views: 98, uniques: 89 },
  { c: 'FR', views: 71, uniques: 67 },
  { c: 'AU', views: 64, uniques: 61 },
  { c: 'PL', views: 51, uniques: 49 },
  { c: 'SE', views: 46, uniques: 41 },
  { c: 'IT', views: 44, uniques: 40 },
  { c: 'ES', views: 42, uniques: 39 },
  { c: 'CH', views: 38, uniques: 33 },
  { c: 'BR', views: 34, uniques: 30 },
  { c: 'FI', views: 29, uniques: 27 },
  { c: 'BE', views: 26, uniques: 23 },
  { c: 'JP', views: 22, uniques: 20 },
  { c: 'AT', views: 21, uniques: 21 },
  { c: 'CZ', views: 17, uniques: 16 },
  { c: 'IN', views: 16, uniques: 15 },
  { c: 'NO', views: 15, uniques: 15 },
  { c: 'GR', views: 14, uniques: 12 },
  { c: 'IE', views: 14, uniques: 14 },
  { c: 'PT', views: 14, uniques: 14 },
  { c: 'DK', views: 13, uniques: 13 },
  { c: 'TW', views: 12, uniques: 11 },
  { c: 'NZ', views: 11, uniques: 11 },
  { c: 'KR', views: 10, uniques: 9 },
  { c: 'IL', views: 10, uniques: 9 },
  { c: 'SG', views: 8, uniques: 8 },
  { c: 'MX', views: 8, uniques: 8 },
  { c: 'RO', views: 8, uniques: 6 },
  { c: 'CL', views: 6, uniques: 6 },
  { c: 'ZA', views: 4, uniques: 3 },
  { c: 'UA', views: 2, uniques: 2 },
  { c: 'T1', views: 3, uniques: 2 },
  { c: '??', views: 18, uniques: 15 },
];

const DEMO_STATES: readonly StateStat[] = [
  { s: 'VA', views: 590, uniques: 465 },
  { s: 'CA', views: 312, uniques: 268 },
  { s: 'TX', views: 214, uniques: 181 },
  { s: 'NY', views: 165, uniques: 142 },
  { s: 'WA', views: 132, uniques: 114 },
  { s: 'NM', views: 118, uniques: 74 },
  { s: 'PA', views: 88, uniques: 69 },
  { s: 'IL', views: 79, uniques: 65 },
  { s: 'FL', views: 74, uniques: 61 },
  { s: 'OH', views: 68, uniques: 48 },
  { s: 'OR', views: 64, uniques: 56 },
  { s: 'MA', views: 58, uniques: 49 },
  { s: 'CO', views: 47, uniques: 41 },
  { s: 'GA', views: 43, uniques: 37 },
  { s: 'NC', views: 36, uniques: 31 },
  { s: 'MI', views: 32, uniques: 28 },
  { s: 'MN', views: 29, uniques: 25 },
  { s: 'NJ', views: 24, uniques: 22 },
  { s: 'AZ', views: 21, uniques: 18 },
  { s: 'MD', views: 19, uniques: 17 },
  { s: 'DC', views: 18, uniques: 13 },
  { s: 'WI', views: 16, uniques: 14 },
  { s: 'UT', views: 14, uniques: 13 },
  { s: 'IN', views: 13, uniques: 12 },
  { s: 'AK', views: 12, uniques: 6 },
  { s: 'OK', views: 11, uniques: 9 },
  { s: 'ME', views: 9, uniques: 7 },
  { s: 'CT', views: 9, uniques: 8 },
  { s: 'NV', views: 8, uniques: 7 },
  { s: 'TN', views: 6, uniques: 6 },
  { s: 'KY', views: 5, uniques: 5 },
  { s: 'MO', views: 4, uniques: 4 },
  { s: 'LA', views: 4, uniques: 3 },
  { s: 'HI', views: 3, uniques: 2 },
];

export function createDemoVisitorData(nowUnix?: number): VisitorLedgerData {
  const now = nowUnix ?? Math.floor(Date.now() / 1000);
  const base = Math.floor(now / 600) * 600;
  const buckets: TrafficBucket[] = [];

  let d24Views = 0;
  let d24Uniques = 0;
  for (let i = 0; i < 144; i++) {
    const t = base - (143 - i) * 600;
    const wave = Math.sin((i / 144) * Math.PI * 2 - 1.1) * 0.5 + 0.5;
    const spike = i === 108 ? 6 : i === 72 ? 3 : i === 131 ? 4 : 0;
    const mod = (i * 17 + 5) % 9;
    const v = mod === 0 ? 0 : Math.max(0, Math.round(wave * 3.2 + (mod > 6 ? 1 : 0) + spike));
    const u = v === 0 ? 0 : Math.max(1, Math.round(v * 0.72));
    d24Views += v;
    d24Uniques += u;
    buckets.push({ t, v, u });
  }

  return {
    site: 'demo',
    views: 4007,
    uniques: 3022,
    today_views: 28,
    today_uniques: 21,
    since: Date.UTC(2026, 6, 15) / 1000,
    countries: DEMO_COUNTRIES,
    us_states: DEMO_STATES,
    buckets,
    d24_views: d24Views,
    d24_uniques: Math.max(1, Math.round(d24Uniques * 0.78)),
    d24_countries: [
      { c: 'US', views: Math.max(1, Math.round(d24Views * 0.54)) },
      { c: 'DE', views: Math.max(1, Math.round(d24Views * 0.14)) },
      { c: 'GB', views: Math.max(1, Math.round(d24Views * 0.11)) },
      { c: 'CA', views: Math.max(1, Math.round(d24Views * 0.09)) },
      { c: 'NL', views: Math.max(1, Math.round(d24Views * 0.06)) },
    ],
    d24_states: [
      { s: 'VA', views: Math.max(1, Math.round(d24Views * 0.18)) },
      { s: 'CA', views: Math.max(1, Math.round(d24Views * 0.12)) },
      { s: 'TX', views: Math.max(1, Math.round(d24Views * 0.09)) },
    ],
    unknown_views: 18,
    unknown_uniques: 15,
  };
}
