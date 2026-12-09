// SPDX-License-Identifier: AGPL-3.0-only

import type { SpecialRegionKind } from '../core/geo';

export interface SpecialRegionIconProps {
  readonly kind: SpecialRegionKind;
}

export function SpecialRegionIcon({ kind }: SpecialRegionIconProps) {
  switch (kind) {
    case 'tor':
      return (
        <svg
          className="frx-special-ico frx-ico-tor"
          viewBox="0 0 16 16"
          width={13}
          height={13}
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M8 2.2v1.6M6.6 3.5L8 2.2l1.4 1.3"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M8 4.2c2.8 0 4.6 2.1 4.6 4.7A4.6 4.6 0 1 1 3.4 8.9C3.4 6.3 5.2 4.2 8 4.2Z"
            stroke="currentColor"
            strokeWidth="1.3"
          />
          <path
            d="M8 6.2c1.6 0 2.7 1.2 2.7 2.8a2.7 2.7 0 1 1-5.4 0C5.3 7.4 6.4 6.2 8 6.2Z"
            stroke="currentColor"
            strokeWidth="1.15"
            strokeOpacity={0.82}
          />
          <circle cx="8" cy="9.2" r="1.1" fill="currentColor" />
        </svg>
      );
    case 'unknown':
      return (
        <svg
          className="frx-special-ico frx-ico-unknown"
          viewBox="0 0 16 16"
          width={13}
          height={13}
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M8 13.8s-3.8-3.4-3.8-6.7a3.8 3.8 0 1 1 7.6 0c0 1.4-.6 2.7-1.4 3.9"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
          <circle cx="8" cy="7" r="1.2" stroke="currentColor" strokeWidth="1.1" />
          <path
            d="M2.6 13.4L13.4 2.6"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'proxy':
      return (
        <svg
          className="frx-special-ico frx-ico-proxy"
          viewBox="0 0 16 16"
          width={13}
          height={13}
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M8 1.9L13 3.9v3.7c0 3.1-2.1 5.6-5 6.5-2.9-.9-5-3.4-5-6.5V3.9L8 1.9Z"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinejoin="round"
          />
          <path
            d="M5.7 8h4.6M8 5.7v4.6"
            stroke="currentColor"
            strokeWidth="1.15"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'satellite':
      return (
        <svg
          className="frx-special-ico frx-ico-satellite"
          viewBox="0 0 16 16"
          width={13}
          height={13}
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M3.4 5.2a6.6 6.6 0 0 0 7.4 7.4L3.4 5.2Z"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinejoin="round"
          />
          <path
            d="M9.5 3.2a3.3 3.3 0 0 1 3.3 3.3M9.5 5.4a1.2 1.2 0 0 1 1.1 1.1"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
          <path
            d="M2.8 13.2h5.2"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'other':
    default:
      return (
        <svg
          className="frx-globe"
          viewBox="0 0 16 16"
          width={12}
          height={12}
          fill="none"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="6.2" stroke="currentColor" strokeWidth="1.2" />
          <ellipse cx="8" cy="8" rx="2.9" ry="6.2" stroke="currentColor" strokeWidth="1" />
          <path d="M2 8h12M3 4.8h10M3 11.2h10" stroke="currentColor" strokeWidth="1" />
        </svg>
      );
  }
}
