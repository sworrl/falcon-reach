// SPDX-License-Identifier: AGPL-3.0-only

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

struct Bucket {
    tokens: f64,
    last: Instant,
}

pub struct TrafficGuards {
    rate_per_min: u32,
    burst: u32,
    dedup_secs: u64,
    buckets: Mutex<HashMap<String, Bucket>>,
    dedups: Mutex<HashMap<String, Instant>>,
    presence: Mutex<HashMap<String, Instant>>,
}

impl TrafficGuards {
    pub fn new(rate_per_min: u32, burst: u32, dedup_secs: u64) -> Self {
        Self {
            rate_per_min,
            burst: burst.max(1),
            dedup_secs,
            buckets: Mutex::new(HashMap::new()),
            dedups: Mutex::new(HashMap::new()),
            presence: Mutex::new(HashMap::new()),
        }
    }

    pub fn allow_rate(&self, key: &str) -> bool {
        if self.rate_per_min == 0 {
            return true;
        }
        let now = Instant::now();
        let cap = f64::from(self.burst);
        let rate_per_sec = f64::from(self.rate_per_min) / 60.0;

        let Ok(mut map) = self.buckets.lock() else {
            return true;
        };

        if map.len() > 20_000 {
            map.retain(|_, b| now.duration_since(b.last) < Duration::from_secs(600));
        }

        let entry = map.entry(key.to_string()).or_insert(Bucket {
            tokens: cap,
            last: now,
        });
        let elapsed = now.duration_since(entry.last).as_secs_f64();
        entry.tokens = (entry.tokens + elapsed * rate_per_sec).min(cap);
        entry.last = now;

        if entry.tokens >= 1.0 {
            entry.tokens -= 1.0;
            true
        } else {
            false
        }
    }

    pub fn should_dedup(&self, site: &str, uid: &str) -> bool {
        if self.dedup_secs == 0 {
            return false;
        }
        let now = Instant::now();
        let window = Duration::from_secs(self.dedup_secs);
        let key = format!("{site}|{uid}");

        let Ok(mut map) = self.dedups.lock() else {
            return false;
        };

        if map.len() > 50_000 {
            map.retain(|_, ts| now.duration_since(*ts) < window);
        }

        if let Some(prev) = map.get(&key) {
            if now.duration_since(*prev) < window {
                return true;
            }
        }
        map.insert(key, now);
        false
    }

    pub fn heartbeat_presence(&self, sid: Option<&str>) -> (usize, usize) {
        let now = Instant::now();
        let ttl = Duration::from_secs(60);

        let Ok(mut map) = self.presence.lock() else {
            return (0, 0);
        };

        map.retain(|_, ts| now.duration_since(*ts) < ttl);
        if map.len() > 50_000 {
            map.clear();
        }

        if let Some(clean_sid) = sid.map(str::trim).filter(|s| !s.is_empty() && s.len() <= 128) {
            map.insert(clean_sid.to_string(), now);
        }

        let online = map.len();
        let others = if sid.is_some() && online > 0 {
            online - 1
        } else {
            online
        };
        (online, others)
    }
}
