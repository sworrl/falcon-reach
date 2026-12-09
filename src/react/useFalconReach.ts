// SPDX-License-Identifier: AGPL-3.0-only

import { useCallback, useEffect, useMemo, useState } from 'react';
import { FalconReachClient } from '../core/client';
import type { VisitorLedgerData } from '../core/types';

export interface UseFalconReachOptions {
  readonly apiBase?: string | undefined;
  readonly site?: string | undefined;
  readonly recordOnMount?: boolean | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly initialData?: VisitorLedgerData | null | undefined;
}

export interface UseFalconReachResult {
  readonly data: VisitorLedgerData | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly refresh: () => Promise<void>;
}

export function useFalconReach(options: UseFalconReachOptions = {}): UseFalconReachResult {
  const {
    apiBase,
    site,
    recordOnMount = true,
    pollIntervalMs = 300_000,
    initialData = null,
  } = options;

  const [data, setData] = useState<VisitorLedgerData | null>(initialData);
  const [loading, setLoading] = useState<boolean>(Boolean(apiBase !== undefined && !initialData));
  const [error, setError] = useState<string | null>(null);

  const client = useMemo(
    () => (apiBase !== undefined ? new FalconReachClient({ apiBase, site }) : null),
    [apiBase, site],
  );

  const refresh = useCallback(async () => {
    if (!client) return;
    try {
      const next = await client.fetchVisitors();
      setData(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    if (!client) return;
    let active = true;

    const init = async () => {
      try {
        if (recordOnMount) {
          await client.recordVisit().catch(() => false);
        }
        const next = await client.fetchVisitors();
        if (active) {
          setData(next);
          setError(null);
        }
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (active) setLoading(false);
      }
    };

    void init();

    if (pollIntervalMs <= 0) {
      return () => {
        active = false;
      };
    }

    const iv = window.setInterval(() => {
      void refresh();
    }, pollIntervalMs);

    return () => {
      active = false;
      window.clearInterval(iv);
    };
  }, [client, recordOnMount, pollIntervalMs, refresh]);

  return { data, loading, error, refresh };
}
