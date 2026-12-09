// SPDX-License-Identifier: AGPL-3.0-only

use chrono::{DateTime, Datelike, Timelike, Utc};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MaintenanceWindow {
    pub enabled: bool,
    pub start_hour_utc: i32,
    pub end_hour_utc: i32,
    pub days_of_week: Vec<i32>,
}

impl Default for MaintenanceWindow {
    fn default() -> Self {
        Self {
            enabled: false,
            start_hour_utc: 2,
            end_hour_utc: 6,
            days_of_week: vec![0, 1, 2, 3, 4, 5, 6],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    pub enabled: bool,
    pub mode: String,
    pub trigger: String,
    pub channel: String,
    pub branch: String,
    pub poll_interval_minutes: i32,
    pub pinned_ref: String,
    pub allow_prerelease: bool,
    pub require_verified_checksum: bool,
    pub auto_rollback: bool,
    pub maintenance_window: MaintenanceWindow,
    #[serde(default = "default_unknown_display")]
    pub unknown_display: String,
    pub repo: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub manifest_url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub notify_webhook_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
}

fn default_unknown_display() -> String {
    "trailing".to_string()
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            enabled: true,
            mode: "auto-latest".to_string(),
            trigger: "both".to_string(),
            channel: "main".to_string(),
            branch: "main".to_string(),
            poll_interval_minutes: 30,
            pinned_ref: String::new(),
            allow_prerelease: false,
            require_verified_checksum: true,
            auto_rollback: true,
            maintenance_window: MaintenanceWindow::default(),
            unknown_display: default_unknown_display(),
            repo: "sworrl/falcon-reach".to_string(),
            manifest_url: String::new(),
            notify_webhook_url: String::new(),
            updated_by: None,
            updated_at: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ManifestAssets {
    #[serde(default)]
    pub js: String,
    #[serde(default)]
    pub css: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ManifestChecksums {
    #[serde(default)]
    pub js: String,
    #[serde(default)]
    pub css: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub version: String,
    pub commit_sha: String,
    #[serde(default)]
    pub short_sha: String,
    #[serde(default)]
    pub branch: String,
    #[serde(default)]
    pub built_at: String,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub assets: ManifestAssets,
    #[serde(default)]
    pub sha256: ManifestChecksums,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub has_update: bool,
    pub should_notify: bool,
    pub should_apply: bool,
    pub bump: String,
    pub reason: String,
}

const VALID_MODES: &[&str] = &[
    "off",
    "notify",
    "auto-patch",
    "auto-minor",
    "auto-major",
    "auto-latest",
    "pinned",
];
const VALID_TRIGGERS: &[&str] = &["manual", "poll", "webhook", "both"];
const VALID_CHANNELS: &[&str] = &["main", "stable", "beta", "custom"];
const VALID_UNKNOWN_DISPLAYS: &[&str] = &["trailing", "footnote", "hide"];

pub fn is_valid_unknown_display(v: &str) -> bool {
    VALID_UNKNOWN_DISPLAYS.contains(&v)
}

pub fn normalize_policy(mut policy: Policy) -> Policy {
    let def = Policy::default();
    if !VALID_MODES.contains(&policy.mode.as_str()) {
        policy.mode = def.mode;
    }
    if !VALID_TRIGGERS.contains(&policy.trigger.as_str()) {
        policy.trigger = def.trigger;
    }
    if !VALID_CHANNELS.contains(&policy.channel.as_str()) {
        policy.channel = def.channel;
    }
    if !VALID_UNKNOWN_DISPLAYS.contains(&policy.unknown_display.as_str()) {
        policy.unknown_display = def.unknown_display;
    }
    policy.branch = policy.branch.trim().to_string();
    if policy.branch.is_empty() {
        policy.branch = def.branch;
    }
    policy.pinned_ref = policy.pinned_ref.trim().to_string();
    policy.manifest_url = policy.manifest_url.trim().to_string();
    policy.notify_webhook_url = policy.notify_webhook_url.trim().to_string();
    policy.repo = policy.repo.trim().to_string();
    if policy.repo.is_empty() || !policy.repo.contains('/') {
        policy.repo = def.repo;
    }
    policy.poll_interval_minutes = policy.poll_interval_minutes.clamp(1, 10_080);
    policy.maintenance_window.start_hour_utc =
        policy.maintenance_window.start_hour_utc.rem_euclid(24);
    policy.maintenance_window.end_hour_utc =
        policy.maintenance_window.end_hour_utc.rem_euclid(24);

    let mut days: Vec<i32> = policy
        .maintenance_window
        .days_of_week
        .into_iter()
        .filter(|d| (0..=6).contains(d))
        .collect();
    days.sort_unstable();
    days.dedup();
    if days.is_empty() {
        days = vec![0, 1, 2, 3, 4, 5, 6];
    }
    policy.maintenance_window.days_of_week = days;
    policy
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64, String)> {
    let s = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
    let (core, pre) = match s.split_once('-') {
        Some((c, p)) => (c, p.to_string()),
        None => (s, String::new()),
    };
    let mut parts = core.split('.');
    let maj = parts.next()?.parse::<u64>().ok()?;
    let min = parts.next()?.parse::<u64>().ok()?;
    let pat_raw = parts.next()?;
    let pat_digits: String = pat_raw.chars().take_while(|c| c.is_ascii_digit()).collect();
    let pat = pat_digits.parse::<u64>().ok()?;
    Some((maj, min, pat, pre))
}

fn compare_semver(a: &str, b: &str) -> Ordering {
    match (parse_semver(a), parse_semver(b)) {
        (Some((am, an, ap, apre)), Some((bm, bn, bp, bpre))) => {
            (am, an, ap).cmp(&(bm, bn, bp)).then_with(|| {
                match (apre.is_empty(), bpre.is_empty()) {
                    (true, false) => Ordering::Greater,
                    (false, true) => Ordering::Less,
                    _ => apre.cmp(&bpre),
                }
            })
        }
        _ => a.cmp(b),
    }
}

pub fn classify_semver_bump(from_ver: &str, to_ver: &str) -> String {
    let (Some((fmaj, fmin, _, _)), Some((tmaj, tmin, _, _))) =
        (parse_semver(from_ver), parse_semver(to_ver))
    else {
        return if from_ver == to_ver {
            "none".to_string()
        } else {
            "patch".to_string()
        };
    };

    match compare_semver(to_ver, from_ver) {
        Ordering::Equal => "none".to_string(),
        Ordering::Less => "downgrade".to_string(),
        Ordering::Greater => {
            if tmaj > fmaj {
                "major".to_string()
            } else if tmin > fmin {
                "minor".to_string()
            } else {
                "patch".to_string()
            }
        }
    }
}

pub fn is_within_maintenance_window(win: &MaintenanceWindow, now: DateTime<Utc>) -> bool {
    if !win.enabled {
        return true;
    }
    let dow = now.weekday().num_days_from_sunday() as i32;
    if !win.days_of_week.contains(&dow) {
        return false;
    }
    let hour = now.hour() as i32;
    if win.start_hour_utc == win.end_hour_utc {
        return true;
    }
    if win.start_hour_utc < win.end_hour_utc {
        hour >= win.start_hour_utc && hour < win.end_hour_utc
    } else {
        hour >= win.start_hour_utc || hour < win.end_hour_utc
    }
}

pub fn is_trigger_permitted(policy: &Policy, source: &str) -> bool {
    if source == "manual" {
        return true;
    }
    if !policy.enabled || policy.mode == "off" {
        return false;
    }
    if policy.trigger == "both" {
        return true;
    }
    policy.trigger == source
}

pub fn evaluate_decision(
    raw_policy: &Policy,
    active_ver: &str,
    active_sha: &str,
    remote: &Manifest,
    tag_name: &str,
    now: DateTime<Utc>,
) -> Decision {
    let policy = normalize_policy(raw_policy.clone());
    let mut bump = classify_semver_bump(active_ver, &remote.version);
    if active_ver.is_empty() {
        bump = "minor".to_string();
    }
    let same_commit = !active_sha.is_empty()
        && !remote.commit_sha.is_empty()
        && active_sha.eq_ignore_ascii_case(&remote.commit_sha);

    if policy.mode == "pinned" {
        let pin = policy.pinned_ref.trim().to_ascii_lowercase();
        if pin.is_empty() {
            return Decision {
                has_update: false,
                should_notify: false,
                should_apply: false,
                bump: "none".to_string(),
                reason: "pinned mode without target ref".to_string(),
            };
        }
        let remote_matches = (!remote.commit_sha.is_empty()
            && remote.commit_sha.to_ascii_lowercase().starts_with(&pin))
            || (!tag_name.is_empty() && tag_name.eq_ignore_ascii_case(&pin))
            || remote.version.eq_ignore_ascii_case(&pin);
        let already_on_pin = (!active_sha.is_empty()
            && active_sha.to_ascii_lowercase().starts_with(&pin))
            || (!active_ver.is_empty() && active_ver.eq_ignore_ascii_case(&pin))
            || same_commit;

        if already_on_pin {
            return Decision {
                has_update: false,
                should_notify: false,
                should_apply: false,
                bump: "none".to_string(),
                reason: "installed build already matches pinned ref".to_string(),
            };
        }
        if !remote_matches {
            return Decision {
                has_update: false,
                should_notify: false,
                should_apply: false,
                bump: "none".to_string(),
                reason: "remote release does not match pinned ref".to_string(),
            };
        }
        if !policy.enabled {
            return Decision {
                has_update: true,
                should_notify: true,
                should_apply: false,
                bump,
                reason: "updater disabled".to_string(),
            };
        }
        if !is_within_maintenance_window(&policy.maintenance_window, now) {
            return Decision {
                has_update: true,
                should_notify: true,
                should_apply: false,
                bump,
                reason: "deferred outside maintenance window".to_string(),
            };
        }
        return Decision {
            has_update: true,
            should_notify: true,
            should_apply: true,
            bump,
            reason: "applying pinned ref".to_string(),
        };
    }

    let is_pre = remote.prerelease
        || parse_semver(&remote.version)
            .map(|(_, _, _, pre)| !pre.is_empty())
            .unwrap_or(false);
    if is_pre && !policy.allow_prerelease && policy.channel != "beta" {
        return Decision {
            has_update: false,
            should_notify: false,
            should_apply: false,
            bump: "none".to_string(),
            reason: "prerelease ignored by policy".to_string(),
        };
    }

    let changed = !same_commit && (remote.commit_sha != active_sha || bump != "none");
    if !changed {
        return Decision {
            has_update: false,
            should_notify: false,
            should_apply: false,
            bump: "none".to_string(),
            reason: "already up to date".to_string(),
        };
    }
    if !policy.enabled || policy.mode == "off" {
        return Decision {
            has_update: true,
            should_notify: false,
            should_apply: false,
            bump,
            reason: "updates disabled by policy".to_string(),
        };
    }
    if policy.mode == "notify" {
        return Decision {
            has_update: true,
            should_notify: true,
            should_apply: false,
            bump,
            reason: "notify-only policy".to_string(),
        };
    }
    if !is_within_maintenance_window(&policy.maintenance_window, now) {
        return Decision {
            has_update: true,
            should_notify: true,
            should_apply: false,
            bump,
            reason: "deferred outside maintenance window".to_string(),
        };
    }
    if policy.mode == "auto-latest" {
        let short = if !remote.short_sha.is_empty() {
            remote.short_sha.clone()
        } else if remote.commit_sha.len() >= 7 {
            remote.commit_sha[..7].to_string()
        } else {
            remote.commit_sha.clone()
        };
        return Decision {
            has_update: true,
            should_notify: true,
            should_apply: true,
            bump,
            reason: format!("auto-latest applying {short}"),
        };
    }
    if bump == "downgrade" || bump == "none" {
        return Decision {
            has_update: false,
            should_notify: false,
            should_apply: false,
            bump,
            reason: "remote semver is not newer".to_string(),
        };
    }
    let allowed = (policy.mode == "auto-patch" && bump == "patch")
        || (policy.mode == "auto-minor" && (bump == "patch" || bump == "minor"))
        || (policy.mode == "auto-major"
            && (bump == "patch" || bump == "minor" || bump == "major"));
    if !allowed {
        let mode = policy.mode;
        return Decision {
            has_update: true,
            should_notify: true,
            should_apply: false,
            reason: format!("{bump} update exceeds {mode}"),
            bump,
        };
    }
    Decision {
        has_update: true,
        should_notify: true,
        should_apply: true,
        reason: format!("{} allows {bump}", policy.mode),
        bump,
    }
}
