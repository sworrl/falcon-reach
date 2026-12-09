// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useMemo, useRef, useState } from 'react';
import { getFlagUrl, getSpecialRegionMeta, getUsStateFlagUrl, normalizeAssetBase } from '../core/geo';
import { drawTrafficSparkline, findPeakBucketIndex } from '../core/sparklineCanvas';
import type { ShortCountryStat, ShortStateStat, TrafficBucket } from '../core/types';
import { SpecialRegionIcon } from './SpecialRegionIcon';

export interface VisitorSparklineProps {
  readonly buckets: readonly TrafficBucket[];
  readonly d24Views: number;
  readonly d24Uniques: number;
  readonly d24Countries?: readonly ShortCountryStat[] | undefined;
  readonly d24States?: readonly ShortStateStat[] | undefined;
  readonly assetBase?: string | undefined;
  readonly defaultPinned?: boolean | undefined;
  readonly themeKey?: string | undefined;
}

const timeFmt = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
const hourFmt = new Intl.DateTimeFormat('en-US', { hour: 'numeric' });

export function VisitorSparkline({
  buckets,
  d24Views,
  d24Uniques,
  d24Countries = [],
  d24States = [],
  assetBase = '',
  defaultPinned = false,
  themeKey = 'default',
}: VisitorSparklineProps) {
  const [hover, setHover] = useState(false);
  const [pin, setPin] = useState(defaultPinned);
  const [prevDefaultPinned, setPrevDefaultPinned] = useState(defaultPinned);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const miniRef = useRef<HTMLCanvasElement | null>(null);
  const detailRef = useRef<HTMLCanvasElement | null>(null);

  if (prevDefaultPinned !== defaultPinned) {
    setPrevDefaultPinned(defaultPinned);
    setPin(defaultPinned);
  }

  const open = hover || pin;
  const cleanAsset = normalizeAssetBase(assetBase);

  const peak = useMemo(() => {
    const idx = findPeakBucketIndex(buckets);
    if (idx < 0) return null;
    const item = buckets[idx];
    return item ? { i: idx, ...item } : null;
  }, [buckets]);

  const nowBucket = buckets.length > 0 ? buckets[buckets.length - 1] : undefined;
  const activeSlices = useMemo(() => buckets.filter((b) => b.v > 0).length, [buckets]);

  useEffect(() => {
    if (miniRef.current && buckets.length > 0) {
      drawTrafficSparkline(miniRef.current, buckets, { detailed: false });
    }
  }, [buckets, themeKey]);

  useEffect(() => {
    if (open && detailRef.current && buckets.length > 0) {
      drawTrafficSparkline(detailRef.current, buckets, {
        detailed: true,
        hoverIndex: hoverIdx,
      });
    }
  }, [open, buckets, hoverIdx, themeKey]);

  if (buckets.length === 0) return null;

  const hoveredBucket = hoverIdx !== null ? buckets[hoverIdx] : undefined;
  const firstBucket = buckets[0];

  return (
    <span
      className="frx-vg"
      role="group"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        setHoverIdx(null);
      }}
    >
      <button
        type="button"
        className={`frx-trig${pin ? ' is-on' : ''}`}
        onClick={() => setPin((p) => !p)}
        title="visitors over the last 24 hours. Click to pin"
      >
        <canvas className="frx-mini" ref={miniRef} />
        <span className="frx-lbl">24h</span>
      </button>

      {open && (
        <div className="frx-card" role="img" aria-label="visitors over the last 24 hours">
          {hoveredBucket ? (
            <div className="frx-top frx-tnum">
              <b>{hoveredBucket.v}</b> {hoveredBucket.v === 1 ? 'view' : 'views'} ·{' '}
              <b>{hoveredBucket.u}</b> {hoveredBucket.u === 1 ? 'person' : 'people'}
              <span className="frx-muted">
                · {timeFmt.format(new Date(hoveredBucket.t * 1000))}
              </span>
              {pin && (
                <button
                  type="button"
                  className="frx-x"
                  onClick={() => setPin(false)}
                  aria-label="close"
                >
                  ×
                </button>
              )}
            </div>
          ) : (
            <div className="frx-tiles frx-tnum">
              <span className="frx-tile">
                <b>{d24Views.toLocaleString()}</b>
                <i>views · 24h</i>
              </span>
              <span className="frx-tile">
                <b className="frx-drift">{d24Uniques.toLocaleString()}</b>
                <i>people</i>
              </span>
              {peak && (
                <span className="frx-tile">
                  <b>{peak.v}</b>
                  <i>
                    peak ·{' '}
                    {hourFmt
                      .format(new Date(peak.t * 1000))
                      .toLowerCase()
                      .replace(/\s+/g, '')}
                  </i>
                </span>
              )}
              <span className="frx-tile">
                <b className={nowBucket?.v ? 'frx-live' : undefined}>{nowBucket?.v ?? 0}</b>
                <i>now</i>
              </span>
              {pin && (
                <button
                  type="button"
                  className="frx-x"
                  onClick={() => setPin(false)}
                  aria-label="close"
                >
                  ×
                </button>
              )}
            </div>
          )}

          <canvas
            className="frx-detail"
            ref={detailRef}
            onMouseMove={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              if (r.width <= 0) return;
              const idx = Math.max(
                0,
                Math.min(
                  buckets.length - 1,
                  Math.floor(((e.clientX - r.left) / r.width) * buckets.length),
                ),
              );
              setHoverIdx(idx);
            }}
            onMouseLeave={() => setHoverIdx(null)}
          />

          <div className="frx-axis frx-mono">
            <span>{firstBucket ? timeFmt.format(new Date(firstBucket.t * 1000)) : ''}</span>
            <span className="frx-mid">
              {activeSlices} of {buckets.length} slices active · <b className="frx-drift">━</b> people
            </span>
            <span>now</span>
          </div>

          {d24Countries.length > 0 && (
            <div className="frx-places frx-mono">
              {d24Countries.map((c) => {
                const fl = getFlagUrl(c.c, cleanAsset);
                const special = getSpecialRegionMeta(c.c);
                const states = c.c === 'US' ? d24States.slice(0, 3) : [];
                return (
                  <span key={c.c} className="frx-pl">
                    {fl ? (
                      <img
                        className="frx-fl"
                        src={fl}
                        alt=""
                        onError={(ev) => {
                          ev.currentTarget.style.visibility = 'hidden';
                        }}
                      />
                    ) : special ? (
                      <SpecialRegionIcon kind={special.kind} />
                    ) : null}
                    <b>{special ? special.label : c.c}</b> {c.views}
                    {states.length > 0 && (
                      <span className="frx-st-inline">
                        {states.map((st) => {
                          const sfl = getUsStateFlagUrl(st.s, cleanAsset);
                          return (
                            <span key={st.s} className="frx-one">
                              {sfl && (
                                <img
                                  className="frx-fl frx-fl-sm"
                                  src={sfl}
                                  alt=""
                                  onError={(ev) => {
                                    ev.currentTarget.style.visibility = 'hidden';
                                  }}
                                />
                              )}
                              {st.s} {st.views}
                            </span>
                          );
                        })}
                      </span>
                    )}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      )}
    </span>
  );
}
