// SPDX-License-Identifier: AGPL-3.0-only

import type { CountryStat, UnknownDisplayMode } from './types';

export const US_STATES: Readonly<Record<string, string>> = {
  AL: 'Alabama',
  AK: 'Alaska',
  AZ: 'Arizona',
  AR: 'Arkansas',
  CA: 'California',
  CO: 'Colorado',
  CT: 'Connecticut',
  DE: 'Delaware',
  DC: 'District of Columbia',
  FL: 'Florida',
  GA: 'Georgia',
  HI: 'Hawaii',
  ID: 'Idaho',
  IL: 'Illinois',
  IN: 'Indiana',
  IA: 'Iowa',
  KS: 'Kansas',
  KY: 'Kentucky',
  LA: 'Louisiana',
  ME: 'Maine',
  MD: 'Maryland',
  MA: 'Massachusetts',
  MI: 'Michigan',
  MN: 'Minnesota',
  MS: 'Mississippi',
  MO: 'Missouri',
  MT: 'Montana',
  NE: 'Nebraska',
  NV: 'Nevada',
  NH: 'New Hampshire',
  NJ: 'New Jersey',
  NM: 'New Mexico',
  NY: 'New York',
  NC: 'North Carolina',
  ND: 'North Dakota',
  OH: 'Ohio',
  OK: 'Oklahoma',
  OR: 'Oregon',
  PA: 'Pennsylvania',
  RI: 'Rhode Island',
  SC: 'South Carolina',
  SD: 'South Dakota',
  TN: 'Tennessee',
  TX: 'Texas',
  UT: 'Utah',
  VT: 'Vermont',
  VA: 'Virginia',
  WA: 'Washington',
  WV: 'West Virginia',
  WI: 'Wisconsin',
  WY: 'Wyoming',
  PR: 'Puerto Rico',
  GU: 'Guam',
  VI: 'US Virgin Islands',
  AS: 'American Samoa',
  MP: 'Northern Mariana Islands',
};

const STATE_NAME_TO_CODE: Readonly<Record<string, string>> = Object.fromEntries([
  ...Object.entries(US_STATES).map(([abbr, name]) => [name.toLowerCase(), abbr]),
  ['washington dc', 'DC'],
  ['washington, d.c.', 'DC'],
  ['washington d.c.', 'DC'],
  ['u.s. virgin islands', 'VI'],
  ['united states virgin islands', 'VI'],
]);

export const NO_FLAG_CODES: ReadonlySet<string> = new Set([
  'us-dc',
  'us-pr',
  'us-gu',
  'us-vi',
  'us-as',
  'us-mp',
]);

export const WORLD_SVG_OVERRIDES: Readonly<Record<string, string>> = {
  us: 'usa',
  gb: 'britain',
  uk: 'britain',
  cz: 'czech',
  ba: 'bosnia',
  cd: 'drc',
  cf: 'car',
  ae: 'uae',
  do: 'dominican',
  kr: 'south korea',
  kp: 'north korea',
  ru: 'russia',
  tr: 'turkey',
};

export type SpecialRegionKind = 'tor' | 'unknown' | 'proxy' | 'satellite' | 'other';

export interface SpecialRegionMeta {
  readonly kind: SpecialRegionKind;
  readonly label: string;
  readonly title: string;
}

const SPECIAL_REGIONS: Readonly<Record<string, SpecialRegionMeta>> = {
  T1: { kind: 'tor', label: 'TOR', title: 'Tor Network (T1)' },
  '??': { kind: 'unknown', label: 'Unlocated', title: 'Unlocated / No GeoIP' },
  XX: { kind: 'unknown', label: 'Unlocated', title: 'Unlocated / No GeoIP' },
  A1: { kind: 'proxy', label: 'PROXY', title: 'Anonymous Proxy (A1)' },
  A2: { kind: 'satellite', label: 'SAT', title: 'Satellite Provider (A2)' },
  O1: { kind: 'other', label: 'OTHER', title: 'Other Region (O1)' },
};

export function getSpecialRegionMeta(code: string): SpecialRegionMeta | null {
  const upper = String(code || '').trim().toUpperCase();
  if (!upper) return SPECIAL_REGIONS['??'] ?? null;
  return SPECIAL_REGIONS[upper] ?? null;
}

export function getSpecialRegionIconSvg(kind: SpecialRegionKind): string {
  switch (kind) {
    case 'tor':
      return (
        '<svg class="frx-special-ico frx-ico-tor" viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">' +
        '<path d="M8 2.2v1.6M6.6 3.5L8 2.2l1.4 1.3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>' +
        '<path d="M8 4.2c2.8 0 4.6 2.1 4.6 4.7A4.6 4.6 0 1 1 3.4 8.9C3.4 6.3 5.2 4.2 8 4.2Z" stroke="currentColor" stroke-width="1.3"/>' +
        '<path d="M8 6.2c1.6 0 2.7 1.2 2.7 2.8a2.7 2.7 0 1 1-5.4 0C5.3 7.4 6.4 6.2 8 6.2Z" stroke="currentColor" stroke-width="1.15" stroke-opacity="0.82"/>' +
        '<circle cx="8" cy="9.2" r="1.1" fill="currentColor"/>' +
        '</svg>'
      );
    case 'unknown':
      return (
        '<svg class="frx-special-ico frx-ico-unknown" viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">' +
        '<path d="M8 13.8s-3.8-3.4-3.8-6.7a3.8 3.8 0 1 1 7.6 0c0 1.4-.6 2.7-1.4 3.9" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/>' +
        '<circle cx="8" cy="7" r="1.2" stroke="currentColor" stroke-width="1.1"/>' +
        '<path d="M2.6 13.4L13.4 2.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>' +
        '</svg>'
      );
    case 'proxy':
      return (
        '<svg class="frx-special-ico frx-ico-proxy" viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">' +
        '<path d="M8 1.9L13 3.9v3.7c0 3.1-2.1 5.6-5 6.5-2.9-.9-5-3.4-5-6.5V3.9L8 1.9Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/>' +
        '<path d="M5.7 8h4.6M8 5.7v4.6" stroke="currentColor" stroke-width="1.15" stroke-linecap="round"/>' +
        '</svg>'
      );
    case 'satellite':
      return (
        '<svg class="frx-special-ico frx-ico-satellite" viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">' +
        '<path d="M3.4 5.2a6.6 6.6 0 0 0 7.4 7.4L3.4 5.2Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/>' +
        '<path d="M9.5 3.2a3.3 3.3 0 0 1 3.3 3.3M9.5 5.4a1.2 1.2 0 0 1 1.1 1.1" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>' +
        '<path d="M2.8 13.2h5.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>' +
        '</svg>'
      );
    case 'other':
    default:
      return (
        '<svg class="frx-globe" viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">' +
        '<circle cx="8" cy="8" r="6.2" stroke="currentColor" stroke-width="1.2"/>' +
        '<ellipse cx="8" cy="8" rx="2.9" ry="6.2" stroke="currentColor" stroke-width="1"/>' +
        '<path d="M2 8h12M3 4.8h10M3 11.2h10" stroke="currentColor" stroke-width="1"/>' +
        '</svg>'
      );
  }
}

export interface PartitionedCountries {
  readonly chips: readonly CountryStat[];
  readonly unknown: CountryStat | null;
}

/**
 * Splits country rows into real ISO countries (sorted desc by views),
 * special network entries (`T1`, `A1`, `A2`, `O1` sorted desc by views),
 * and aggregated unlocated (`??` / `XX`), appending unlocated at the tail
 * only when `unknownDisplay === 'trailing'`.
 */
export function partitionCountryStats(
  countries: readonly CountryStat[],
  unknownDisplay: UnknownDisplayMode = 'trailing',
): PartitionedCountries {
  const real: CountryStat[] = [];
  const network: CountryStat[] = [];
  let unknownViews = 0;
  let unknownUniques = 0;

  for (const row of countries) {
    const code = String(row.c || '').trim().toUpperCase();
    const special = getSpecialRegionMeta(code);
    if (special?.kind === 'unknown') {
      unknownViews += row.views;
      unknownUniques += row.uniques;
    } else if (special) {
      network.push({ c: code, views: row.views, uniques: row.uniques });
    } else {
      real.push({ c: code, views: row.views, uniques: row.uniques });
    }
  }

  real.sort((a, b) => b.views - a.views);
  network.sort((a, b) => b.views - a.views);

  const unknown: CountryStat | null =
    unknownViews > 0 ? { c: '??', views: unknownViews, uniques: unknownUniques } : null;

  const chips: CountryStat[] = [...real, ...network];
  if (unknown && unknownDisplay === 'trailing') {
    chips.push(unknown);
  }

  return { chips, unknown };
}

let displayNamesCache: Intl.DisplayNames | null = null;
function getDisplayNames(): Intl.DisplayNames | null {
  if (displayNamesCache) return displayNamesCache;
  try {
    displayNamesCache = new Intl.DisplayNames(['en'], { type: 'region' });
    return displayNamesCache;
  } catch {
    return null;
  }
}

export function normalizeUsStateCode(input: string): string | null {
  const trimmed = String(input || '').trim();
  if (!trimmed) return null;
  if (/^[A-Za-z]{2}$/.test(trimmed)) {
    const upper = trimmed.toUpperCase();
    return upper in US_STATES ? upper : null;
  }
  const stripped = trimmed.toUpperCase().replace(/^US-/, '');
  if (stripped.length === 2 && stripped in US_STATES) {
    return stripped;
  }
  return STATE_NAME_TO_CODE[trimmed.toLowerCase()] ?? null;
}

export function getStateName(code: string): string {
  const upper = String(code || '').trim().toUpperCase();
  return US_STATES[upper] ?? upper;
}

export function getCountryName(code: string): string {
  const upper = String(code || '').trim().toUpperCase();
  const special = getSpecialRegionMeta(upper);
  if (special) return special.title;
  try {
    return getDisplayNames()?.of(upper) ?? upper;
  } catch {
    return upper;
  }
}

export function normalizeAssetBase(assetBase = ''): string {
  return assetBase.replace(/\/+$/, '');
}

export function getFlagUrl(code: string, assetBase = ''): string | null {
  const c = String(code || '').trim().toLowerCase();
  if (!c) return null;
  if (getSpecialRegionMeta(c) !== null) return null;
  if (NO_FLAG_CODES.has(c)) return null;
  if (!/^[a-z]{2}(-[a-z]{2,3})?$/.test(c)) return null;
  const base = normalizeAssetBase(assetBase);
  return `${base}/flags/${c}.png`;
}

export function getUsStateFlagUrl(stateCode: string, assetBase = ''): string | null {
  const s = String(stateCode || '').trim().toLowerCase();
  if (!s) return null;
  return getFlagUrl(`us-${s}`, assetBase);
}

export function resolveWorldSvgId(
  countryCode: string,
  availableIds: ReadonlySet<string>,
): string | null {
  const cc = String(countryCode || '').trim().toLowerCase();
  if (!cc || getSpecialRegionMeta(cc) !== null) return null;

  const override = WORLD_SVG_OVERRIDES[cc];
  if (override) {
    return availableIds.has(override) ? override : null;
  }

  let name: string;
  try {
    name = getDisplayNames()?.of(cc.toUpperCase()) ?? '';
  } catch {
    return null;
  }
  if (!name) return null;

  const base = name.toLowerCase().replace(/[^a-z ]/g, '').trim();
  if (!base) return null;

  for (const candidate of [base, base.replace(/ +/g, '_')]) {
    if (availableIds.has(candidate)) return candidate;
  }
  return null;
}

export function usTrafficRatio(views: number, maxViews: number): number {
  if (views <= 0) return 0;
  return Math.sqrt(views / Math.max(1, maxViews));
}

export function usVeilOpacity(ratio: number): number {
  if (ratio <= 0) return 0.94;
  return Number((0.86 - 0.74 * ratio).toFixed(2));
}

export function usStarsOpacity(ratio: number): number {
  if (ratio <= 0) return 0;
  return Number(Math.min(0.85, 0.15 + ratio * 0.7).toFixed(2));
}

export function usDenseStarsOpacity(ratio: number): number {
  if (ratio <= 0.55) return 0;
  return Number(Math.min(0.7, (ratio - 0.55) * 1.55).toFixed(2));
}

export function formatUtcDate(unixSeconds: number | null): string | null {
  if (unixSeconds === null || !Number.isFinite(unixSeconds) || unixSeconds <= 0) {
    return null;
  }
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}
