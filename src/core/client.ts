// SPDX-License-Identifier: AGPL-3.0-only

import type { LivePresenceData, VisitorLedgerData } from './types';

export interface FalconReachClientOptions {
  readonly apiBase?: string | undefined;
  readonly site?: string | undefined;
}

export class FalconReachClient {
  private readonly apiBase: string;
  private readonly site: string | undefined;

  constructor(options: FalconReachClientOptions = {}) {
    this.apiBase = (options.apiBase ?? '').replace(/\/+$/, '');
    this.site = options.site?.trim() || undefined;
  }

  private url(path: string, params?: Record<string, string | undefined>): string {
    const qs = new URLSearchParams();
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== '') qs.set(k, v);
      }
    }
    const query = qs.toString();
    return `${this.apiBase}${path}${query ? `?${query}` : ''}`;
  }

  async recordVisit(siteOverride?: string): Promise<boolean> {
    const site = siteOverride?.trim() || this.site;
    const init: RequestInit = {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
    };
    if (site) {
      init.body = JSON.stringify({ site });
    }
    const res = await fetch(this.url('/api/visit', site ? { site } : undefined), init);
    return res.ok;
  }

  async fetchVisitors(siteOverride?: string): Promise<VisitorLedgerData> {
    const site = siteOverride?.trim() || this.site;
    const res = await fetch(this.url('/api/visitors', site ? { site } : undefined), {
      cache: 'no-store',
    });
    if (!res.ok) {
      throw new Error(`FalconReach /api/visitors returned HTTP ${res.status}`);
    }
    return (await res.json()) as VisitorLedgerData;
  }

  async heartbeatLive(sid: string): Promise<LivePresenceData> {
    const res = await fetch(this.url('/api/live', { sid }), {
      cache: 'no-store',
    });
    if (!res.ok) {
      throw new Error(`FalconReach /api/live returned HTTP ${res.status}`);
    }
    return (await res.json()) as LivePresenceData;
  }
}
