// SPDX-License-Identifier: AGPL-3.0-only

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
  if (!upper || upper === '??' || upper === 'XX') return 'Unknown Region';
  if (upper === 'T1') return 'Tor Network';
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
  if (!c || c === '??' || c === 'xx' || c === 't1') return null;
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
  if (!cc || cc === '??' || cc === 't1') return null;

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
