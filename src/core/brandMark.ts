// SPDX-License-Identifier: AGPL-3.0-only

import { detectAttributionDarkMode, registerFtAttribution } from './attributionRegistry';

export const FRX_BRAND_NAME = 'FalconReach';
export const FRX_VERSION = '1.3.1';
export const FRX_BRAND_ADDENDUM = 'by Falcon Technix';
export const FRX_BRAND_FULL = 'FalconReach by Falcon Technix';
export const FRX_BRAND_URL = 'https://falcontechnix.com/#falcon-reach';
export const FRX_REPO_URL = 'https://github.com/sworrl/falcon-reach';
export const FRX_LICENSE_SPDX = 'AGPL-3.0-only';

export type BrandIconSize = 'sm' | 'md' | 'lg';

export interface BrandIconOptions {
  readonly theme?: 'dark' | 'light' | undefined;
  readonly className?: string | undefined;
}

export function getBrandIconDimensions(size: BrandIconSize): { viewBox: string; px: number } {
  switch (size) {
    case 'sm':
      return { viewBox: '0 0 24 24', px: 20 };
    case 'md':
      return { viewBox: '0 0 48 48', px: 40 };
    case 'lg':
      return { viewBox: '0 0 96 96', px: 88 };
  }
}

/**
 * Three-tier vector emblem set with progressive detail per size:
 * - sm (24x24): crisp 20px meridian arc + geometric falcon wing + beacon pin
 * - md (48x48): sculpted gradient wing over lat/lon globe reticle, loupe ring, and amber pin
 * - lg (96x96): full cartographic dial with 24 compass ticks, globe parallels, loupe beam, and pin
 */
export function getBrandIconSvg(size: BrandIconSize, options: BrandIconOptions = {}): string {
  const isLight = options.theme === 'light';
  const clsAttr = options.className ? ` class="${options.className.replace(/"/g, '')}"` : '';
  const amber = isLight ? '#d97706' : '#ffb454';
  const cyan = isLight ? '#0284c7' : '#62b6cb';
  const ice = isLight ? '#0369a1' : '#bae6fd';
  const rim = isLight ? 'rgba(15,23,42,0.22)' : 'rgba(186,230,253,0.26)';
  const surfaceBg = isLight ? '#f8fafc' : '#0b0f14';

  if (size === 'sm') {
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="20" height="20" fill="none" aria-hidden="true"${clsAttr}>` +
      `<circle cx="10.5" cy="12" r="7.5" stroke="${cyan}" stroke-opacity="0.72" stroke-width="1.5"/>` +
      `<path d="M5 12H16M10.5 4.8C12.8 7.5 12.8 16.5 10.5 19.2" stroke="${ice}" stroke-opacity="0.45" stroke-width="1.1"/>` +
      `<path d="M4.2 14.5L13.4 6.2L20.2 8.2L12.6 11.4L17.4 13.1L8.2 17.6Z" fill="${amber}"/>` +
      `<circle cx="18.6" cy="16.8" r="2.2" fill="${cyan}" stroke="${surfaceBg}" stroke-width="1.1"/>` +
      `</svg>`
    );
  }

  if (size === 'md') {
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="40" height="40" fill="none" aria-hidden="true"${clsAttr}>` +
      `<defs>` +
      `<linearGradient id="frxMdWing" x1="8" y1="12" x2="38" y2="34" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="${ice}"/>` +
      `<stop offset="50%" stop-color="${cyan}"/>` +
      `<stop offset="100%" stop-color="${amber}"/>` +
      `</linearGradient>` +
      `</defs>` +
      `<circle cx="24" cy="24" r="20.5" fill="${surfaceBg}" stroke="${rim}" stroke-width="1.4"/>` +
      `<circle cx="22.5" cy="24" r="13.5" stroke="${cyan}" stroke-opacity="0.48" stroke-width="1.3"/>` +
      `<ellipse cx="22.5" cy="24" rx="6.5" ry="13.5" stroke="${ice}" stroke-opacity="0.32" stroke-width="1.1"/>` +
      `<path d="M9.5 24H35.5M12 17.5H33M12 30.5H33" stroke="${ice}" stroke-opacity="0.28" stroke-width="1"/>` +
      `<path d="M10.5 28L25.5 12L38.2 15.5L24.8 22L34.2 25.2L18.8 33.4L10.5 28Z" fill="url(#frxMdWing)"/>` +
      `<path d="M13 28.5L23.2 23.2L19.4 31.2" stroke="${surfaceBg}" stroke-opacity="0.65" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>` +
      `<circle cx="35.5" cy="31.5" r="5" fill="${surfaceBg}" fill-opacity="0.88" stroke="${amber}" stroke-width="1.5"/>` +
      `<circle cx="35.5" cy="31.5" r="2" fill="${amber}"/>` +
      `</svg>`
    );
  }

  const ticks: string[] = [];
  for (let i = 0; i < 24; i++) {
    const rad = ((i * 15 - 90) * Math.PI) / 180;
    const major = i % 3 === 0;
    const r1 = major ? 39 : 41;
    const r2 = 44.5;
    const x1 = (48 + Math.cos(rad) * r1).toFixed(1);
    const y1 = (48 + Math.sin(rad) * r1).toFixed(1);
    const x2 = (48 + Math.cos(rad) * r2).toFixed(1);
    const y2 = (48 + Math.sin(rad) * r2).toFixed(1);
    ticks.push(
      `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${major ? amber : ice}" stroke-opacity="${major ? '0.88' : '0.42'}" stroke-width="${major ? '1.6' : '1'}" stroke-linecap="round"/>`,
    );
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="88" height="88" fill="none" aria-hidden="true"${clsAttr}>` +
    `<defs>` +
    `<radialGradient id="frxLgGlow" cx="48" cy="44" r="44" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0%" stop-color="${cyan}" stop-opacity="0.22"/>` +
    `<stop offset="70%" stop-color="${surfaceBg}" stop-opacity="0.96"/>` +
    `<stop offset="100%" stop-color="${surfaceBg}"/>` +
    `</radialGradient>` +
    `<linearGradient id="frxLgWing" x1="18" y1="24" x2="76" y2="62" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0%" stop-color="${ice}"/>` +
    `<stop offset="48%" stop-color="${cyan}"/>` +
    `<stop offset="100%" stop-color="${amber}"/>` +
    `</linearGradient>` +
    `</defs>` +
    `<circle cx="48" cy="48" r="45.5" fill="url(#frxLgGlow)" stroke="${rim}" stroke-width="1.5"/>` +
    `<circle cx="48" cy="48" r="37" stroke="${cyan}" stroke-opacity="0.28" stroke-width="1" stroke-dasharray="3 3"/>` +
    ticks.join('') +
    `<circle cx="44" cy="48" r="24" stroke="${cyan}" stroke-opacity="0.42" stroke-width="1.4"/>` +
    `<ellipse cx="44" cy="48" rx="11.5" ry="24" stroke="${ice}" stroke-opacity="0.3" stroke-width="1.1"/>` +
    `<path d="M20 48H68M24 35.5H64M24 60.5H64" stroke="${ice}" stroke-opacity="0.26" stroke-width="1.1"/>` +
    `<path d="M62 28L71 54M55 34L64 63" stroke="${amber}" stroke-opacity="0.34" stroke-width="1.2" stroke-dasharray="2.5 2.5"/>` +
    `<path d="M20 53.5L51 23L75.5 29.8L50.8 41.2L69.5 46.2L47 54.5L60 57.5L36 62L20 53.5Z" fill="url(#frxLgWing)"/>` +
    `<path d="M24.8 54L46.5 42.5M30.5 57.5L47.5 49.5M47.5 48L59 34.5" stroke="${surfaceBg}" stroke-opacity="0.65" stroke-width="1.6" stroke-linecap="round"/>` +
    `<circle cx="67.5" cy="59.5" r="9.5" fill="${surfaceBg}" fill-opacity="0.9" stroke="${amber}" stroke-width="1.8"/>` +
    `<path d="M63.5 59.5H71.5M67.5 55.5V63.5" stroke="${ice}" stroke-opacity="0.45" stroke-width="1"/>` +
    `<circle cx="67.5" cy="59.5" r="3.1" fill="${amber}"/>` +
    `</svg>`
  );
}

function fnv1aHex8(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).toUpperCase().padStart(8, '0');
}

/**
 * Computes the deterministic signature segment for a Falcon Technix commercial key.
 * Keys follow: `FRX-FT-<HOSTTAG>-<SERIAL4>-<SIG8>`
 */
export function computeCommercialLicenseSignature(hostTag: string, serial4: string): string {
  const payload = `FRX-COMMERCIAL|${hostTag.toUpperCase()}|${serial4.toUpperCase()}|FALCON-TECHNIX-2026`;
  const a = fnv1aHex8(payload);
  const b = fnv1aHex8(`${a}:${payload}:AGPL-DUAL`);
  return `${a.slice(0, 4)}${b.slice(4, 8)}`;
}

/**
 * Verifies a Falcon Technix commercial dual-license override key.
 * Returns `false` for missing, placeholder, or malformed tokens so standard AGPL builds
 * retain mandatory footer attribution.
 */
export function verifyCommercialLicenseKey(
  key?: string | null,
  hostname?: string | null,
): boolean {
  if (!key) return false;
  const trimmed = key.trim().toUpperCase();
  const match = /^FRX-FT-([A-Z0-9*]{2,24})-([A-Z0-9]{4})-([A-F0-9]{8})$/.exec(trimmed);
  if (!match) return false;
  const [, hostTag, serial4, sig] = match;
  if (!hostTag || !serial4 || !sig) return false;

  const expected = computeCommercialLicenseSignature(hostTag, serial4);
  if (sig !== expected) return false;

  if (hostTag === '*') return true;
  if (!hostname) return true;
  const cleanHost = hostname.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return cleanHost.includes(hostTag) || hostTag === 'FALCONTECHNIX';
}

export interface FalconReachAttributionOptions {
  readonly commercialLicenseKey?: string | undefined;
  readonly isDark?: boolean | undefined;
}

export interface AttributionHandle {
  updateTheme: (nextDark: boolean) => void;
  unregister: () => void;
}

/**
 * Registers FalconReach into the shared Falcon Technix sister attribution pill
 * (`__FT_ATTRIBUTION_REGISTRY__`). Safe to call from React, Svelte, or vanilla apps.
 */
export function registerFalconReachAttribution(
  options: FalconReachAttributionOptions = {},
): AttributionHandle {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return { updateTheme: () => {}, unregister: () => {} };
  }
  if (verifyCommercialLicenseKey(options.commercialLicenseKey, window.location.hostname)) {
    return { updateTheme: () => {}, unregister: () => {} };
  }

  const dark = options.isDark ?? detectAttributionDarkMode();
  return registerFtAttribution(
    {
      id: 'falcon-reach',
      order: 20,
      name: FRX_BRAND_NAME,
      brandUrl: FRX_BRAND_URL,
      repoUrl: FRX_REPO_URL,
      licenseLabel: 'AGPL-3.0',
      accentDark: '#ffb454',
      accentLight: '#b45309',
      borderDark: 'rgba(216, 150, 67, 0.28)',
      borderLight: 'rgba(217, 119, 6, 0.24)',
      legacyHostAttr: 'data-frx-attribution-host',
      currentVersion: FRX_VERSION,
      latestVersionUrl: 'https://raw.githubusercontent.com/sworrl/falcon-reach/main/package.json',
      runtimeManifestUrl: '/falcon-reach-runtime/manifest.json',
      getIconSvg: (iconTheme) => getBrandIconSvg('sm', { theme: iconTheme }),
    },
    dark,
  );
}
