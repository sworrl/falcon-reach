// SPDX-License-Identifier: AGPL-3.0-only

export interface CountryStat {
  readonly c: string;
  readonly views: number;
  readonly uniques: number;
}

export interface StateStat {
  readonly s: string;
  readonly views: number;
  readonly uniques: number;
}

export interface TrafficBucket {
  readonly t: number;
  readonly v: number;
  readonly u: number;
}

export interface ShortCountryStat {
  readonly c: string;
  readonly views: number;
}

export interface ShortStateStat {
  readonly s: string;
  readonly views: number;
}

export type UnknownDisplayMode = 'trailing' | 'footnote' | 'hide';

export interface VisitorLedgerData {
  readonly site?: string | undefined;
  readonly views: number;
  readonly uniques: number;
  readonly today_views: number;
  readonly today_uniques: number;
  readonly since: number | null;
  readonly countries: readonly CountryStat[];
  readonly us_states: readonly StateStat[];
  readonly buckets: readonly TrafficBucket[];
  readonly d24_views: number;
  readonly d24_uniques: number;
  readonly d24_countries: readonly ShortCountryStat[];
  readonly d24_states: readonly ShortStateStat[];
  readonly unknown_views?: number | undefined;
  readonly unknown_uniques?: number | undefined;
}

export interface LivePresenceData {
  readonly online: number;
  readonly others: number;
}

export type FalconReachTheme = 'obsidian' | 'midnight' | 'slate' | 'light';
export type FalconReachAccent = 'amber' | 'cyan' | 'emerald' | 'crimson';

export interface FalconReachOptions {
  readonly apiBase?: string | undefined;
  readonly site?: string | undefined;
  readonly assetBase?: string | undefined;
  readonly recordOnMount?: boolean | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly title?: string | undefined;
  readonly showWorld?: boolean | undefined;
  readonly showUsMap?: boolean | undefined;
  readonly showLoupe?: boolean | undefined;
  readonly showSparkline?: boolean | undefined;
  readonly showCountryPills?: boolean | undefined;
  readonly showStatePills?: boolean | undefined;
  readonly unknownDisplay?: UnknownDisplayMode | undefined;
  readonly defaultSparklinePinned?: boolean | undefined;
  readonly commercialLicenseKey?: string | undefined;
  readonly theme?: FalconReachTheme | undefined;
  readonly accent?: FalconReachAccent | undefined;
  readonly compact?: boolean | undefined;
  readonly initialData?: VisitorLedgerData | null | undefined;
}
