// SPDX-License-Identifier: AGPL-3.0-only

import { useId } from 'react';
import { FRX_BRAND_ADDENDUM, FRX_BRAND_NAME, type BrandIconSize } from '../core/brandMark';

export interface FalconReachBrandMarkProps {
  readonly size?: BrandIconSize | undefined;
  readonly px?: number | undefined;
  readonly showWordmark?: boolean | undefined;
  readonly theme?: 'dark' | 'light' | undefined;
  readonly className?: string | undefined;
}

export function FalconReachBrandMark({
  size = 'md',
  px,
  showWordmark = false,
  theme = 'dark',
  className = '',
}: FalconReachBrandMarkProps) {
  const uid = useId().replace(/:/g, '');
  const isLight = theme === 'light';

  const amber = isLight ? '#d97706' : '#ffb454';
  const cyan = isLight ? '#0284c7' : '#62b6cb';
  const ice = isLight ? '#0369a1' : '#bae6fd';
  const rim = isLight ? 'rgba(15,23,42,0.22)' : 'rgba(186,230,253,0.26)';
  const surfaceBg = isLight ? '#f8fafc' : '#0b0f14';
  const titleColor = isLight ? '#0f172a' : '#f8fafc';
  const subColor = isLight ? '#475569' : '#94a3b8';

  const dim = px ?? (size === 'sm' ? 20 : size === 'md' ? 40 : 88);

  const renderIcon = () => {
    if (size === 'sm') {
      return (
        <svg
          width={dim}
          height={dim}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          style={{ flexShrink: 0, display: 'block' }}
        >
          <circle cx="10.5" cy="12" r="7.5" stroke={cyan} strokeOpacity={0.72} strokeWidth="1.5" />
          <path
            d="M5 12H16M10.5 4.8C12.8 7.5 12.8 16.5 10.5 19.2"
            stroke={ice}
            strokeOpacity={0.45}
            strokeWidth="1.1"
          />
          <path d="M4.2 14.5L13.4 6.2L20.2 8.2L12.6 11.4L17.4 13.1L8.2 17.6Z" fill={amber} />
          <circle cx="18.6" cy="16.8" r="2.2" fill={cyan} stroke={surfaceBg} strokeWidth="1.1" />
        </svg>
      );
    }

    if (size === 'md') {
      const gradId = `frx-md-${uid}`;
      return (
        <svg
          width={dim}
          height={dim}
          viewBox="0 0 48 48"
          fill="none"
          aria-hidden="true"
          style={{ flexShrink: 0, display: 'block' }}
        >
          <defs>
            <linearGradient id={gradId} x1="8" y1="12" x2="38" y2="34" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor={ice} />
              <stop offset="50%" stopColor={cyan} />
              <stop offset="100%" stopColor={amber} />
            </linearGradient>
          </defs>
          <circle cx="24" cy="24" r="20.5" fill={surfaceBg} stroke={rim} strokeWidth="1.4" />
          <circle cx="22.5" cy="24" r="13.5" stroke={cyan} strokeOpacity={0.48} strokeWidth="1.3" />
          <ellipse cx="22.5" cy="24" rx="6.5" ry="13.5" stroke={ice} strokeOpacity={0.32} strokeWidth="1.1" />
          <path d="M9.5 24H35.5M12 17.5H33M12 30.5H33" stroke={ice} strokeOpacity={0.28} strokeWidth="1" />
          <path
            d="M10.5 28L25.5 12L38.2 15.5L24.8 22L34.2 25.2L18.8 33.4L10.5 28Z"
            fill={`url(#${gradId})`}
          />
          <path
            d="M13 28.5L23.2 23.2L19.4 31.2"
            stroke={surfaceBg}
            strokeOpacity={0.65}
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="35.5" cy="31.5" r="5" fill={surfaceBg} fillOpacity={0.88} stroke={amber} strokeWidth="1.5" />
          <circle cx="35.5" cy="31.5" r="2" fill={amber} />
        </svg>
      );
    }

    const glowId = `frx-lg-glow-${uid}`;
    const wingId = `frx-lg-wing-${uid}`;
    return (
      <svg
        width={dim}
        height={dim}
        viewBox="0 0 96 96"
        fill="none"
        aria-hidden="true"
        style={{ flexShrink: 0, display: 'block' }}
      >
        <defs>
          <radialGradient id={glowId} cx="48" cy="44" r="44" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor={cyan} stopOpacity="0.22" />
            <stop offset="70%" stopColor={surfaceBg} stopOpacity="0.96" />
            <stop offset="100%" stopColor={surfaceBg} />
          </radialGradient>
          <linearGradient id={wingId} x1="18" y1="24" x2="76" y2="62" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor={ice} />
            <stop offset="48%" stopColor={cyan} />
            <stop offset="100%" stopColor={amber} />
          </linearGradient>
        </defs>
        <circle cx="48" cy="48" r="45.5" fill={`url(#${glowId})`} stroke={rim} strokeWidth="1.5" />
        <circle cx="48" cy="48" r="37" stroke={cyan} strokeOpacity={0.28} strokeWidth="1" strokeDasharray="3 3" />
        {Array.from({ length: 24 }, (_, i) => {
          const rad = ((i * 15 - 90) * Math.PI) / 180;
          const major = i % 3 === 0;
          const r1 = major ? 39 : 41;
          const r2 = 44.5;
          return (
            <line
              key={i}
              x1={(48 + Math.cos(rad) * r1).toFixed(1)}
              y1={(48 + Math.sin(rad) * r1).toFixed(1)}
              x2={(48 + Math.cos(rad) * r2).toFixed(1)}
              y2={(48 + Math.sin(rad) * r2).toFixed(1)}
              stroke={major ? amber : ice}
              strokeOpacity={major ? 0.88 : 0.42}
              strokeWidth={major ? 1.6 : 1}
              strokeLinecap="round"
            />
          );
        })}
        <circle cx="44" cy="48" r="24" stroke={cyan} strokeOpacity={0.42} strokeWidth="1.4" />
        <ellipse cx="44" cy="48" rx="11.5" ry="24" stroke={ice} strokeOpacity={0.3} strokeWidth="1.1" />
        <path d="M20 48H68M24 35.5H64M24 60.5H64" stroke={ice} strokeOpacity={0.26} strokeWidth="1.1" />
        <path
          d="M62 28L71 54M55 34L64 63"
          stroke={amber}
          strokeOpacity={0.34}
          strokeWidth="1.2"
          strokeDasharray="2.5 2.5"
        />
        <path
          d="M20 53.5L51 23L75.5 29.8L50.8 41.2L69.5 46.2L47 54.5L60 57.5L36 62L20 53.5Z"
          fill={`url(#${wingId})`}
        />
        <path
          d="M24.8 54L46.5 42.5M30.5 57.5L47.5 49.5M47.5 48L59 34.5"
          stroke={surfaceBg}
          strokeOpacity={0.65}
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <circle cx="67.5" cy="59.5" r="9.5" fill={surfaceBg} fillOpacity={0.9} stroke={amber} strokeWidth="1.8" />
        <path d="M63.5 59.5H71.5M67.5 55.5V63.5" stroke={ice} strokeOpacity={0.45} strokeWidth="1" />
        <circle cx="67.5" cy="59.5" r="3.1" fill={amber} />
      </svg>
    );
  };

  if (!showWordmark) {
    return className ? (
      <span className={className} style={{ display: 'inline-flex' }}>
        {renderIcon()}
      </span>
    ) : (
      renderIcon()
    );
  }

  return (
    <span
      className={className}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: size === 'sm' ? 7 : size === 'md' ? 10 : 14,
      }}
    >
      {renderIcon()}
      <span style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.15 }}>
        <span
          style={{
            fontWeight: 800,
            letterSpacing: '-0.02em',
            fontSize: size === 'sm' ? 12 : size === 'md' ? 15 : 22,
            color: titleColor,
          }}
        >
          {FRX_BRAND_NAME}
        </span>
        <span
          style={{
            fontWeight: 600,
            letterSpacing: '0.06em',
            textTransform: 'uppercase',
            fontSize: size === 'sm' ? 8.5 : size === 'md' ? 9.5 : 11.5,
            color: subColor,
          }}
        >
          {FRX_BRAND_ADDENDUM}
        </span>
      </span>
    </span>
  );
}
