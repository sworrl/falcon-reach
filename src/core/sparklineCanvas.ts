// SPDX-License-Identifier: AGPL-3.0-only

import type { TrafficBucket } from './types';

function readCssColor(style: CSSStyleDeclaration | null, name: string, fallback: string): string {
  const raw = style?.getPropertyValue(name).trim();
  return raw || fallback;
}

function colorToRgbTriplet(color: string): string {
  if (color.startsWith('#')) {
    const hex = color.slice(1);
    const full =
      hex.length === 3
        ? hex
            .split('')
            .map((ch) => ch + ch)
            .join('')
        : hex;
    const n = Number.parseInt(full, 16);
    if (Number.isFinite(n)) {
      return `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`;
    }
  }
  const nums = color.match(/[\d.]+/g);
  if (nums && nums.length >= 3) {
    return `${nums[0]},${nums[1]},${nums[2]}`;
  }
  return '238,244,247';
}

export interface SparklineDrawOptions {
  readonly detailed: boolean;
  readonly hoverIndex?: number | null | undefined;
  readonly themeRoot?: Element | null | undefined;
}

export function findPeakBucketIndex(buckets: readonly TrafficBucket[]): number {
  if (buckets.length === 0) return -1;
  let best = 0;
  let bestViews = buckets[0]?.v ?? 0;
  for (let i = 1; i < buckets.length; i++) {
    const v = buckets[i]?.v ?? 0;
    if (v > bestViews) {
      bestViews = v;
      best = i;
    }
  }
  return bestViews > 0 ? best : -1;
}

export function drawTrafficSparkline(
  canvas: HTMLCanvasElement,
  buckets: readonly TrafficBucket[],
  options: SparklineDrawOptions,
): void {
  if (!canvas || buckets.length === 0) return;

  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const width = canvas.clientWidth || (options.detailed ? 360 : 54);
  const height = canvas.clientHeight || (options.detailed ? 62 : 15);
  canvas.width = Math.max(1, Math.round(width * dpr));
  canvas.height = Math.max(1, Math.round(height * dpr));

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  const styleTarget = options.themeRoot ?? canvas;
  const cs = typeof getComputedStyle === 'function' ? getComputedStyle(styleTarget) : null;
  const series = readCssColor(cs, '--frx-series', '#ffb454');
  const drift = readCssColor(cs, '--frx-drift', '#62b6cb');
  const grid = readCssColor(cs, '--frx-grid', '#243140');
  const ink = readCssColor(cs, '--frx-ink', '#eef4f7');

  let maxViews = 1;
  for (const b of buckets) {
    if (b.v > maxViews) maxViews = b.v;
  }

  const n = buckets.length;
  const bw = width / n;
  const pad = options.detailed ? 3 : 0;
  const peakIdx = findPeakBucketIndex(buckets);

  if (options.detailed) {
    ctx.strokeStyle = grid;
    ctx.globalAlpha = 0.5;
    ctx.lineWidth = 1;
    for (let i = 6; i < n; i += 6) {
      const x = Math.round(i * bw) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  for (let i = 0; i < n; i++) {
    const b = buckets[i];
    if (!b) continue;
    const h = b.v > 0 ? Math.max(options.detailed ? 2 : 1, (b.v / maxViews) * (height - pad)) : 0;
    const isHover = options.hoverIndex === i;
    const isPeak = options.detailed && peakIdx === i;

    ctx.fillStyle = isHover ? ink : series;
    ctx.globalAlpha = isHover ? 1 : b.v > 0 ? (isPeak ? 1 : 0.85) : 0.25;
    if (h > 0) {
      ctx.fillRect(
        i * bw + (options.detailed ? 0.3 : 0),
        height - h,
        Math.max(0.8, bw - (options.detailed ? 0.6 : 0.3)),
        h,
      );
    } else if (!options.detailed) {
      ctx.fillRect(i * bw, height - 1, Math.max(0.8, bw - 0.3), 1);
    }
  }

  if (options.detailed) {
    ctx.globalAlpha = 1;
    ctx.strokeStyle = drift;
    ctx.lineWidth = 1.3;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < n; i++) {
      const b = buckets[i];
      if (!b) continue;
      const y = height - (b.u > 0 ? Math.max(1.5, (b.u / maxViews) * (height - pad)) : 0);
      const x = i * bw + bw / 2;
      if (started) ctx.lineTo(x, y);
      else {
        ctx.moveTo(x, y);
        started = true;
      }
    }
    ctx.stroke();

    if (peakIdx >= 0) {
      const pk = buckets[peakIdx];
      if (pk) {
        ctx.fillStyle = ink;
        ctx.beginPath();
        ctx.arc(peakIdx * bw + bw / 2, height - (pk.v / maxViews) * (height - pad), 2.4, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    if (options.hoverIndex !== null && options.hoverIndex !== undefined && options.hoverIndex >= 0 && options.hoverIndex < n) {
      const hx = Math.round(options.hoverIndex * bw + bw / 2) + 0.5;
      ctx.strokeStyle = `rgba(${colorToRgbTriplet(ink)},0.32)`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, 0);
      ctx.lineTo(hx, height);
      ctx.stroke();
    }
  }

  ctx.restore();
}
