// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Auto-update policy engine for @falcontechnix/falcon-reach consumers.
 * Pure TypeScript with zero runtime dependencies so host apps, CLIs, and UI
 * panels share identical policy validation and update evaluation logic.
 */

import type { UnknownDisplayMode } from './types';

export type UpdateMode =
  | 'off'
  | 'notify'
  | 'auto-patch'
  | 'auto-minor'
  | 'auto-major'
  | 'auto-latest'
  | 'pinned';

export type UpdateTrigger = 'manual' | 'poll' | 'webhook' | 'both';

export type UpdateChannel = 'main' | 'stable' | 'beta' | 'custom';

export interface MaintenanceWindow {
  enabled: boolean;
  startHourUtc: number;
  endHourUtc: number;
  daysOfWeek: number[];
}

export interface FalconReachUpdatePolicy {
  enabled: boolean;
  mode: UpdateMode;
  trigger: UpdateTrigger;
  channel: UpdateChannel;
  branch: string;
  pollIntervalMinutes: number;
  pinnedRef: string;
  allowPrerelease: boolean;
  requireVerifiedChecksum: boolean;
  autoRollback: boolean;
  maintenanceWindow: MaintenanceWindow;
  unknownDisplay: UnknownDisplayMode;
  repo: string;
  manifestUrl?: string | undefined;
  notifyWebhookUrl?: string | undefined;
}

export interface InstalledReleaseInfo {
  version: string;
  commitSha: string;
  installedAt?: string | undefined;
}

export interface RemoteReleaseInfo {
  version: string;
  commitSha: string;
  tagName?: string | undefined;
  branch?: string | undefined;
  prerelease?: boolean | undefined;
  publishedAt?: string | undefined;
}

export interface RuntimeManifest {
  active?: boolean | undefined;
  version: string;
  commitSha: string;
  shortSha: string;
  branch: string;
  builtAt: string;
  prerelease: boolean;
  assets: {
    js: string;
    css: string;
  };
  sha256: {
    js: string;
    css: string;
  };
  jsUrl?: string | undefined;
  cssUrl?: string | undefined;
  updatedAt?: number | undefined;
  unknownDisplay?: UnknownDisplayMode | undefined;
}

export type SemverBump = 'none' | 'patch' | 'minor' | 'major' | 'downgrade';

export interface UpdateDecision {
  hasUpdate: boolean;
  shouldNotify: boolean;
  shouldApply: boolean;
  bump: SemverBump;
  reason: string;
}

export const UPDATE_MODES: readonly UpdateMode[] = [
  'off',
  'notify',
  'auto-patch',
  'auto-minor',
  'auto-major',
  'auto-latest',
  'pinned',
] as const;

export const UPDATE_TRIGGERS: readonly UpdateTrigger[] = [
  'manual',
  'poll',
  'webhook',
  'both',
] as const;

export const UPDATE_CHANNELS: readonly UpdateChannel[] = [
  'main',
  'stable',
  'beta',
  'custom',
] as const;

export const UNKNOWN_DISPLAY_MODES: readonly UnknownDisplayMode[] = [
  'trailing',
  'footnote',
  'hide',
] as const;

export function isValidUnknownDisplayMode(raw: unknown): raw is UnknownDisplayMode {
  return raw === 'trailing' || raw === 'footnote' || raw === 'hide';
}

export const DEFAULT_UPDATE_POLICY: FalconReachUpdatePolicy = {
  enabled: true,
  mode: 'auto-latest',
  trigger: 'both',
  channel: 'main',
  branch: 'main',
  pollIntervalMinutes: 30,
  pinnedRef: '',
  allowPrerelease: false,
  requireVerifiedChecksum: true,
  autoRollback: true,
  maintenanceWindow: {
    enabled: false,
    startHourUtc: 2,
    endHourUtc: 6,
    daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
  },
  unknownDisplay: 'trailing',
  repo: 'sworrl/falcon-reach',
};

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^v/i, '');
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(cleaned);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? '',
  };
}

export function compareSemver(aRaw: string, bRaw: string): number {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) return aRaw.localeCompare(bRaw);
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  if (!a.prerelease && b.prerelease) return 1;
  if (a.prerelease && !b.prerelease) return -1;
  return a.prerelease.localeCompare(b.prerelease);
}

export function classifySemverBump(fromVersion: string, toVersion: string): SemverBump {
  const from = parseSemver(fromVersion);
  const to = parseSemver(toVersion);
  if (!from || !to) {
    return fromVersion === toVersion ? 'none' : 'patch';
  }
  const cmp = compareSemver(toVersion, fromVersion);
  if (cmp === 0) return 'none';
  if (cmp < 0) return 'downgrade';
  if (to.major > from.major) return 'major';
  if (to.minor > from.minor) return 'minor';
  return 'patch';
}

export function normalizeUpdatePolicy(
  raw: Partial<FalconReachUpdatePolicy> | null | undefined,
): FalconReachUpdatePolicy {
  const src = raw ?? {};
  const mode: UpdateMode = UPDATE_MODES.includes(src.mode as UpdateMode)
    ? (src.mode as UpdateMode)
    : DEFAULT_UPDATE_POLICY.mode;
  const trigger: UpdateTrigger = UPDATE_TRIGGERS.includes(src.trigger as UpdateTrigger)
    ? (src.trigger as UpdateTrigger)
    : DEFAULT_UPDATE_POLICY.trigger;
  const channel: UpdateChannel = UPDATE_CHANNELS.includes(src.channel as UpdateChannel)
    ? (src.channel as UpdateChannel)
    : DEFAULT_UPDATE_POLICY.channel;

  const pollRaw = Number(src.pollIntervalMinutes ?? DEFAULT_UPDATE_POLICY.pollIntervalMinutes);
  const pollIntervalMinutes = Number.isFinite(pollRaw)
    ? Math.max(1, Math.min(10080, Math.round(pollRaw)))
    : DEFAULT_UPDATE_POLICY.pollIntervalMinutes;

  const mwSrc = src.maintenanceWindow ?? DEFAULT_UPDATE_POLICY.maintenanceWindow;
  const startRaw = Number(mwSrc.startHourUtc ?? 2);
  const endRaw = Number(mwSrc.endHourUtc ?? 6);
  const startHourUtc = Number.isFinite(startRaw) ? ((Math.round(startRaw) % 24) + 24) % 24 : 2;
  const endHourUtc = Number.isFinite(endRaw) ? ((Math.round(endRaw) % 24) + 24) % 24 : 6;
  const daysRaw = Array.isArray(mwSrc.daysOfWeek) ? mwSrc.daysOfWeek : [0, 1, 2, 3, 4, 5, 6];
  const daysSet = new Set<number>();
  for (const d of daysRaw) {
    const n = Number(d);
    if (Number.isInteger(n) && n >= 0 && n <= 6) daysSet.add(n);
  }

  const unknownDisplay: UnknownDisplayMode = isValidUnknownDisplayMode(src.unknownDisplay)
    ? src.unknownDisplay
    : DEFAULT_UPDATE_POLICY.unknownDisplay;

  const branch = (src.branch ?? DEFAULT_UPDATE_POLICY.branch).trim() || 'main';
  const repo = (src.repo ?? DEFAULT_UPDATE_POLICY.repo).trim() || 'sworrl/falcon-reach';
  const manifestUrl = typeof src.manifestUrl === 'string' ? src.manifestUrl.trim() : '';
  const notifyWebhookUrl =
    typeof src.notifyWebhookUrl === 'string' ? src.notifyWebhookUrl.trim() : '';

  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_UPDATE_POLICY.enabled,
    mode,
    trigger,
    channel,
    branch,
    pollIntervalMinutes,
    pinnedRef: (src.pinnedRef ?? '').trim(),
    allowPrerelease:
      typeof src.allowPrerelease === 'boolean'
        ? src.allowPrerelease
        : DEFAULT_UPDATE_POLICY.allowPrerelease,
    requireVerifiedChecksum:
      typeof src.requireVerifiedChecksum === 'boolean'
        ? src.requireVerifiedChecksum
        : DEFAULT_UPDATE_POLICY.requireVerifiedChecksum,
    autoRollback:
      typeof src.autoRollback === 'boolean' ? src.autoRollback : DEFAULT_UPDATE_POLICY.autoRollback,
    maintenanceWindow: {
      enabled: Boolean(mwSrc.enabled),
      startHourUtc,
      endHourUtc,
      daysOfWeek:
        daysSet.size > 0 ? Array.from(daysSet).sort((a, b) => a - b) : [0, 1, 2, 3, 4, 5, 6],
    },
    unknownDisplay,
    repo,
    ...(manifestUrl ? { manifestUrl } : {}),
    ...(notifyWebhookUrl ? { notifyWebhookUrl } : {}),
  };
}

export function isWithinMaintenanceWindow(
  win: MaintenanceWindow,
  now: Date = new Date(),
): boolean {
  if (!win.enabled) return true;
  const dow = now.getUTCDay();
  if (!win.daysOfWeek.includes(dow)) return false;
  const hour = now.getUTCHours();
  if (win.startHourUtc === win.endHourUtc) return true;
  if (win.startHourUtc < win.endHourUtc) {
    return hour >= win.startHourUtc && hour < win.endHourUtc;
  }
  return hour >= win.startHourUtc || hour < win.endHourUtc;
}

export function isTriggerPermitted(
  policy: FalconReachUpdatePolicy,
  source: 'manual' | 'poll' | 'webhook',
): boolean {
  if (source === 'manual') return true;
  if (!policy.enabled || policy.mode === 'off') return false;
  if (policy.trigger === 'both') return true;
  return policy.trigger === source;
}

export function evaluateUpdateDecision(
  rawPolicy: FalconReachUpdatePolicy,
  installed: InstalledReleaseInfo,
  remote: RemoteReleaseInfo,
  now: Date = new Date(),
): UpdateDecision {
  const policy = normalizeUpdatePolicy(rawPolicy);
  const bump = classifySemverBump(installed.version, remote.version);

  const sameCommit =
    Boolean(installed.commitSha && remote.commitSha) &&
    installed.commitSha.toLowerCase() === remote.commitSha.toLowerCase();

  if (policy.mode === 'pinned') {
    const pin = policy.pinnedRef.toLowerCase();
    if (!pin) {
      return {
        hasUpdate: false,
        shouldNotify: false,
        shouldApply: false,
        bump: 'none',
        reason: 'pinned mode selected without a target ref',
      };
    }
    const remoteMatchesPin =
      (remote.commitSha && remote.commitSha.toLowerCase().startsWith(pin)) ||
      (remote.tagName && remote.tagName.toLowerCase() === pin) ||
      remote.version.toLowerCase() === pin;
    const alreadyOnPin =
      (installed.commitSha && installed.commitSha.toLowerCase().startsWith(pin)) ||
      installed.version.toLowerCase() === pin ||
      sameCommit;

    if (alreadyOnPin) {
      return {
        hasUpdate: false,
        shouldNotify: false,
        shouldApply: false,
        bump: 'none',
        reason: 'installed build already matches pinned ref',
      };
    }
    if (!remoteMatchesPin) {
      return {
        hasUpdate: false,
        shouldNotify: false,
        shouldApply: false,
        bump: 'none',
        reason: 'remote candidate does not match pinned ref',
      };
    }
    if (!policy.enabled) {
      return {
        hasUpdate: true,
        shouldNotify: true,
        shouldApply: false,
        bump,
        reason: 'auto-update disabled while pinned ref differs',
      };
    }
    const inWin = isWithinMaintenanceWindow(policy.maintenanceWindow, now);
    return {
      hasUpdate: true,
      shouldNotify: true,
      shouldApply: inWin,
      bump,
      reason: inWin ? 'applying pinned ref' : 'deferred outside maintenance window',
    };
  }

  const remoteIsPrerelease =
    Boolean(remote.prerelease) || Boolean(parseSemver(remote.version)?.prerelease);
  if (remoteIsPrerelease && !policy.allowPrerelease && policy.channel !== 'beta') {
    return {
      hasUpdate: false,
      shouldNotify: false,
      shouldApply: false,
      bump: 'none',
      reason: 'prerelease ignored by policy',
    };
  }

  const changed =
    !sameCommit &&
    (Boolean(remote.commitSha && remote.commitSha !== installed.commitSha) || bump !== 'none');
  if (!changed) {
    return {
      hasUpdate: false,
      shouldNotify: false,
      shouldApply: false,
      bump: 'none',
      reason: 'already up to date',
    };
  }

  if (!policy.enabled || policy.mode === 'off') {
    return {
      hasUpdate: true,
      shouldNotify: false,
      shouldApply: false,
      bump,
      reason: 'updates disabled by policy',
    };
  }

  if (policy.mode === 'notify') {
    return {
      hasUpdate: true,
      shouldNotify: true,
      shouldApply: false,
      bump,
      reason: 'notify-only policy',
    };
  }

  const inWin = isWithinMaintenanceWindow(policy.maintenanceWindow, now);
  if (!inWin) {
    return {
      hasUpdate: true,
      shouldNotify: true,
      shouldApply: false,
      bump,
      reason: 'deferred outside maintenance window',
    };
  }

  if (policy.mode === 'auto-latest') {
    return {
      hasUpdate: true,
      shouldNotify: true,
      shouldApply: true,
      bump,
      reason: `auto-latest applying commit ${remote.commitSha.slice(0, 7) || remote.version}`,
    };
  }

  if (bump === 'downgrade' || bump === 'none') {
    return {
      hasUpdate: false,
      shouldNotify: false,
      shouldApply: false,
      bump,
      reason: 'remote semver is not newer than installed',
    };
  }

  const allowed =
    (policy.mode === 'auto-patch' && bump === 'patch') ||
    (policy.mode === 'auto-minor' && (bump === 'patch' || bump === 'minor')) ||
    (policy.mode === 'auto-major' && (bump === 'patch' || bump === 'minor' || bump === 'major'));

  return {
    hasUpdate: true,
    shouldNotify: true,
    shouldApply: allowed,
    bump,
    reason: allowed ? `${policy.mode} allows ${bump} update` : `${bump} update exceeds ${policy.mode} policy`,
  };
}
