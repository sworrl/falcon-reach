// SPDX-License-Identifier: AGPL-3.0-only

use chrono::{DateTime, Utc};
use chrono_tz::Tz;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CountryStat {
    pub c: String,
    pub views: i64,
    pub uniques: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StateStat {
    pub s: String,
    pub views: i64,
    pub uniques: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrafficBucket {
    pub t: i64,
    pub v: i64,
    pub u: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShortCountryStat {
    pub c: String,
    pub views: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShortStateStat {
    pub s: String,
    pub views: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisitorLedgerResponse {
    pub site: String,
    pub views: i64,
    pub uniques: i64,
    pub today_views: i64,
    pub today_uniques: i64,
    pub since: Option<i64>,
    pub countries: Vec<CountryStat>,
    pub us_states: Vec<StateStat>,
    pub buckets: Vec<TrafficBucket>,
    pub d24_views: i64,
    pub d24_uniques: i64,
    pub d24_countries: Vec<ShortCountryStat>,
    pub d24_states: Vec<ShortStateStat>,
    pub unknown_views: i64,
    pub unknown_uniques: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackfillReport {
    pub backfilled: usize,
    pub pruned: usize,
    pub remaining_unknowns: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisitRecord {
    pub ts: i64,
    pub day: String,
    pub site: String,
    pub country: String,
    pub region: String,
    pub city: String,
    pub uid: String,
}

struct CachedLedger {
    payload: VisitorLedgerResponse,
    expires_at: Instant,
}

pub struct VisitStore {
    conn: Mutex<Connection>,
    cache: Mutex<HashMap<String, CachedLedger>>,
    cache_ttl: Duration,
}

impl VisitStore {
    pub fn open(db_path: &Path, cache_ttl_secs: u64) -> Result<Self, String> {
        if let Some(parent) = db_path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("failed to create db dir: {e}"))?;
            }
        }
        let conn = Connection::open(db_path)
            .map_err(|e| format!("failed to open sqlite {}: {e}", db_path.display()))?;
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(|e| format!("failed to enable WAL: {e}"))?;
        conn.pragma_update(None, "synchronous", "NORMAL")
            .map_err(|e| format!("failed to set synchronous=NORMAL: {e}"))?;
        conn.busy_timeout(Duration::from_secs(5))
            .map_err(|e| format!("failed to set busy_timeout: {e}"))?;

        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS visits(
                ts INTEGER NOT NULL,
                day TEXT NOT NULL,
                site TEXT NOT NULL DEFAULT 'default',
                country TEXT NOT NULL,
                region TEXT NOT NULL DEFAULT '',
                city TEXT NOT NULL DEFAULT '',
                uid TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS iv_site_ts ON visits(site, ts);
            CREATE INDEX IF NOT EXISTS iv_site_day ON visits(site, day);
            CREATE INDEX IF NOT EXISTS iv_site_country ON visits(site, country);
            CREATE INDEX IF NOT EXISTS iv_ts ON visits(ts);
            CREATE INDEX IF NOT EXISTS iv_uid ON visits(uid);",
        )
        .map_err(|e| format!("failed to init schema: {e}"))?;

        Ok(Self {
            conn: Mutex::new(conn),
            cache: Mutex::new(HashMap::new()),
            cache_ttl: Duration::from_secs(cache_ttl_secs),
        })
    }

    pub fn record_visit(&self, rec: &VisitRecord) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "db mutex poisoned".to_string())?;
        conn.execute(
            "INSERT INTO visits(ts, day, site, country, region, city, uid) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![rec.ts, rec.day, rec.site, rec.country, rec.region, rec.city, rec.uid],
        )
        .map_err(|e| format!("insert visit failed: {e}"))?;
        drop(conn);

        if let Ok(mut c) = self.cache.lock() {
            c.clear();
        }
        Ok(())
    }

    pub fn lookup_known_geo_by_uid(
        &self,
        uid: &str,
    ) -> Result<Option<(String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|_| "db mutex poisoned".to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT country, region, city FROM visits WHERE uid = ?1 AND country != '??' ORDER BY ts DESC LIMIT 1",
            )
            .map_err(|e| format!("uid geo lookup prepare failed: {e}"))?;
        let mut rows = stmt
            .query_map(params![uid], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| format!("uid geo lookup query failed: {e}"))?;
        match rows.next() {
            Some(Ok(triple)) => Ok(Some(triple)),
            Some(Err(e)) => Err(format!("uid geo row failed: {e}")),
            None => Ok(None),
        }
    }

    pub fn backfill_unknowns(
        &self,
        site_filter: Option<&str>,
        prune_remaining: bool,
    ) -> Result<BackfillReport, String> {
        let mut conn = self.conn.lock().map_err(|_| "db mutex poisoned".to_string())?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("backfill transaction failed: {e}"))?;
        let site_key = normalize_site_filter(site_filter);

        let backfilled = if site_key == "all" {
            tx.execute(
                "UPDATE visits AS v
                 SET country = (
                     SELECT k.country FROM visits k
                     WHERE k.uid = v.uid AND k.country != '??'
                     ORDER BY k.ts DESC LIMIT 1
                 ),
                 region = COALESCE((
                     SELECT k.region FROM visits k
                     WHERE k.uid = v.uid AND k.country != '??'
                     ORDER BY k.ts DESC LIMIT 1
                 ), ''),
                 city = COALESCE((
                     SELECT k.city FROM visits k
                     WHERE k.uid = v.uid AND k.country != '??'
                     ORDER BY k.ts DESC LIMIT 1
                 ), '')
                 WHERE v.country = '??'
                   AND EXISTS (SELECT 1 FROM visits k WHERE k.uid = v.uid AND k.country != '??')",
                [],
            )
            .map_err(|e| format!("backfill update failed: {e}"))?
        } else {
            tx.execute(
                "UPDATE visits AS v
                 SET country = (
                     SELECT k.country FROM visits k
                     WHERE k.uid = v.uid AND k.country != '??'
                     ORDER BY k.ts DESC LIMIT 1
                 ),
                 region = COALESCE((
                     SELECT k.region FROM visits k
                     WHERE k.uid = v.uid AND k.country != '??'
                     ORDER BY k.ts DESC LIMIT 1
                 ), ''),
                 city = COALESCE((
                     SELECT k.city FROM visits k
                     WHERE k.uid = v.uid AND k.country != '??'
                     ORDER BY k.ts DESC LIMIT 1
                 ), '')
                 WHERE v.site = ?1
                   AND v.country = '??'
                   AND EXISTS (SELECT 1 FROM visits k WHERE k.uid = v.uid AND k.country != '??')",
                params![site_key],
            )
            .map_err(|e| format!("backfill update failed: {e}"))?
        };

        let pruned = if prune_remaining {
            if site_key == "all" {
                tx.execute("DELETE FROM visits WHERE country = '??'", [])
                    .map_err(|e| format!("prune failed: {e}"))?
            } else {
                tx.execute(
                    "DELETE FROM visits WHERE site = ?1 AND country = '??'",
                    params![site_key],
                )
                .map_err(|e| format!("prune failed: {e}"))?
            }
        } else {
            0
        };

        let remaining_unknowns: i64 = if site_key == "all" {
            tx.query_row(
                "SELECT COUNT(*) FROM visits WHERE country = '??'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| format!("count remaining unknowns failed: {e}"))?
        } else {
            tx.query_row(
                "SELECT COUNT(*) FROM visits WHERE site = ?1 AND country = '??'",
                params![site_key],
                |r| r.get(0),
            )
            .map_err(|e| format!("count remaining unknowns failed: {e}"))?
        };

        tx.commit().map_err(|e| format!("backfill commit failed: {e}"))?;
        drop(conn);

        if let Ok(mut c) = self.cache.lock() {
            c.clear();
        }
        Ok(BackfillReport {
            backfilled,
            pruned,
            remaining_unknowns,
        })
    }

    pub fn import_visits(&self, rows: &[VisitRecord]) -> Result<usize, String> {
        let mut conn = self.conn.lock().map_err(|_| "db mutex poisoned".to_string())?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("transaction start failed: {e}"))?;
        let mut inserted = 0usize;
        {
            let mut stmt = tx
                .prepare("INSERT INTO visits(ts, day, site, country, region, city, uid) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)")
                .map_err(|e| format!("prepare failed: {e}"))?;
            for r in rows {
                stmt.execute(params![
                    r.ts,
                    r.day,
                    if r.site.trim().is_empty() { "default" } else { r.site.trim() },
                    r.country,
                    r.region,
                    r.city,
                    r.uid
                ])
                .map_err(|e| format!("import insert failed: {e}"))?;
                inserted += 1;
            }
        }
        tx.commit().map_err(|e| format!("commit failed: {e}"))?;
        drop(conn);

        if let Ok(mut c) = self.cache.lock() {
            c.clear();
        }
        Ok(inserted)
    }

    pub fn export_visits(&self, site_filter: Option<&str>, limit: i64) -> Result<Vec<VisitRecord>, String> {
        let conn = self.conn.lock().map_err(|_| "db mutex poisoned".to_string())?;
        let site_key = normalize_site_filter(site_filter);
        let lim = limit.clamp(1, 100_000);

        let mut out = Vec::new();
        if site_key == "all" {
            let mut stmt = conn
                .prepare("SELECT ts, day, site, country, region, city, uid FROM visits ORDER BY ts DESC LIMIT ?1")
                .map_err(|e| format!("export prepare failed: {e}"))?;
            let rows = stmt
                .query_map(params![lim], row_to_visit)
                .map_err(|e| format!("export query failed: {e}"))?;
            for r in rows {
                out.push(r.map_err(|e| format!("export row failed: {e}"))?);
            }
        } else {
            let mut stmt = conn
                .prepare("SELECT ts, day, site, country, region, city, uid FROM visits WHERE site = ?1 ORDER BY ts DESC LIMIT ?2")
                .map_err(|e| format!("export prepare failed: {e}"))?;
            let rows = stmt
                .query_map(params![site_key, lim], row_to_visit)
                .map_err(|e| format!("export query failed: {e}"))?;
            for r in rows {
                out.push(r.map_err(|e| format!("export row failed: {e}"))?);
            }
        }
        Ok(out)
    }

    pub fn get_visitors(
        &self,
        site_filter: Option<&str>,
        exclude_unknown: bool,
        tz: Tz,
        now_unix: i64,
    ) -> Result<VisitorLedgerResponse, String> {
        let site_key = normalize_site_filter(site_filter);
        let cache_key = format!("{site_key}|excl={exclude_unknown}");

        if !self.cache_ttl.is_zero() {
            if let Ok(guard) = self.cache.lock() {
                if let Some(hit) = guard.get(&cache_key) {
                    if Instant::now() < hit.expires_at {
                        return Ok(hit.payload.clone());
                    }
                }
            }
        }

        let today = format_day(now_unix, tz);
        let cut = now_unix - 24 * 3600;
        let base = (now_unix / 600) * 600;
        let all_sites = site_key == "all";
        let site_opt = if all_sites { None } else { Some(site_key.as_str()) };

        let conn = self.conn.lock().map_err(|_| "db mutex poisoned".to_string())?;

        let (views, uniques, since): (i64, i64, Option<i64>) = if all_sites {
            conn.query_row(
                "SELECT COUNT(*), COUNT(DISTINCT uid), MIN(ts) FROM visits",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(|e| format!("totals query failed: {e}"))?
        } else {
            conn.query_row(
                "SELECT COUNT(*), COUNT(DISTINCT uid), MIN(ts) FROM visits WHERE site = ?1",
                params![&site_key],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(|e| format!("totals query failed: {e}"))?
        };

        let (unknown_views, unknown_uniques): (i64, i64) = if all_sites {
            conn.query_row(
                "SELECT COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE country = '??'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| format!("unknown totals query failed: {e}"))?
        } else {
            conn.query_row(
                "SELECT COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE site = ?1 AND country = '??'",
                params![&site_key],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| format!("unknown totals query failed: {e}"))?
        };

        let (today_views, today_uniques): (i64, i64) = if all_sites {
            conn.query_row(
                "SELECT COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE day = ?1",
                params![&today],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| format!("today query failed: {e}"))?
        } else {
            conn.query_row(
                "SELECT COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE site = ?1 AND day = ?2",
                params![&site_key, &today],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| format!("today query failed: {e}"))?
        };

        let countries = query_countries(&conn, site_opt, exclude_unknown)?;
        let us_states = query_states(&conn, site_opt)?;
        let raw_buckets = query_buckets(&conn, site_opt, cut)?;

        let mut buckets = Vec::with_capacity(144);
        for i in 0..144 {
            let t = base - (143 - i) * 600;
            let (v, u) = raw_buckets.get(&t).copied().unwrap_or((0, 0));
            buckets.push(TrafficBucket { t, v, u });
        }

        let (d24_views, d24_uniques): (i64, i64) = if all_sites {
            conn.query_row(
                "SELECT COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE ts >= ?1",
                params![cut],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| format!("d24 totals failed: {e}"))?
        } else {
            conn.query_row(
                "SELECT COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE site = ?1 AND ts >= ?2",
                params![&site_key, cut],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| format!("d24 totals failed: {e}"))?
        };

        let d24_countries = query_d24_countries(&conn, site_opt, cut, exclude_unknown)?;
        let d24_states = query_d24_states(&conn, site_opt, cut)?;

        drop(conn);

        let payload = VisitorLedgerResponse {
            site: site_key,
            views,
            uniques,
            today_views,
            today_uniques,
            since,
            countries,
            us_states,
            buckets,
            d24_views,
            d24_uniques,
            d24_countries,
            d24_states,
            unknown_views,
            unknown_uniques,
        };

        if !self.cache_ttl.is_zero() {
            if let Ok(mut guard) = self.cache.lock() {
                guard.insert(
                    cache_key,
                    CachedLedger {
                        payload: payload.clone(),
                        expires_at: Instant::now() + self.cache_ttl,
                    },
                );
            }
        }

        Ok(payload)
    }
}

pub fn format_day(unix_secs: i64, tz: Tz) -> String {
    let dt = DateTime::<Utc>::from_timestamp(unix_secs, 0).unwrap_or_else(Utc::now);
    dt.with_timezone(&tz).format("%Y-%m-%d").to_string()
}

pub fn normalize_site_filter(raw: Option<&str>) -> String {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => s.chars().take(64).collect(),
        None => "default".to_string(),
    }
}

fn row_to_visit(row: &rusqlite::Row<'_>) -> rusqlite::Result<VisitRecord> {
    Ok(VisitRecord {
        ts: row.get(0)?,
        day: row.get(1)?,
        site: row.get(2)?,
        country: row.get(3)?,
        region: row.get(4)?,
        city: row.get(5)?,
        uid: row.get(6)?,
    })
}

const COUNTRY_ORDER_BY: &str =
    "CASE WHEN country = '??' THEN 2 WHEN country IN ('T1','A1','A2','O1') THEN 1 ELSE 0 END ASC, COUNT(*) DESC";

fn query_countries(
    conn: &Connection,
    site: Option<&str>,
    exclude_unknown: bool,
) -> Result<Vec<CountryStat>, String> {
    let mut out = Vec::new();
    let unknown_clause = if exclude_unknown { "country != '??'" } else { "1=1" };
    if let Some(s) = site {
        let sql = format!(
            "SELECT country, COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE site = ?1 AND {unknown_clause} GROUP BY country ORDER BY {COUNTRY_ORDER_BY}"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| format!("countries query failed: {e}"))?;
        let rows = stmt
            .query_map(params![s], |r| {
                Ok(CountryStat {
                    c: r.get(0)?,
                    views: r.get(1)?,
                    uniques: r.get(2)?,
                })
            })
            .map_err(|e| format!("countries map failed: {e}"))?;
        for r in rows {
            out.push(r.map_err(|e| format!("country row failed: {e}"))?);
        }
    } else {
        let sql = format!(
            "SELECT country, COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE {unknown_clause} GROUP BY country ORDER BY {COUNTRY_ORDER_BY}"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| format!("countries query failed: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(CountryStat {
                    c: r.get(0)?,
                    views: r.get(1)?,
                    uniques: r.get(2)?,
                })
            })
            .map_err(|e| format!("countries map failed: {e}"))?;
        for r in rows {
            out.push(r.map_err(|e| format!("country row failed: {e}"))?);
        }
    }
    Ok(out)
}

fn query_states(conn: &Connection, site: Option<&str>) -> Result<Vec<StateStat>, String> {
    let mut out = Vec::new();
    if let Some(s) = site {
        let mut stmt = conn
            .prepare("SELECT region, COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE site = ?1 AND country = 'US' AND region != '' GROUP BY region ORDER BY 2 DESC")
            .map_err(|e| format!("states query failed: {e}"))?;
        let rows = stmt
            .query_map(params![s], |r| {
                Ok(StateStat {
                    s: r.get(0)?,
                    views: r.get(1)?,
                    uniques: r.get(2)?,
                })
            })
            .map_err(|e| format!("states map failed: {e}"))?;
        for r in rows {
            out.push(r.map_err(|e| format!("state row failed: {e}"))?);
        }
    } else {
        let mut stmt = conn
            .prepare("SELECT region, COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE country = 'US' AND region != '' GROUP BY region ORDER BY 2 DESC")
            .map_err(|e| format!("states query failed: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(StateStat {
                    s: r.get(0)?,
                    views: r.get(1)?,
                    uniques: r.get(2)?,
                })
            })
            .map_err(|e| format!("states map failed: {e}"))?;
        for r in rows {
            out.push(r.map_err(|e| format!("state row failed: {e}"))?);
        }
    }
    Ok(out)
}

fn query_buckets(
    conn: &Connection,
    site: Option<&str>,
    cut: i64,
) -> Result<HashMap<i64, (i64, i64)>, String> {
    let mut map = HashMap::new();
    if let Some(s) = site {
        let mut stmt = conn
            .prepare("SELECT (ts / 600) * 600 AS b, COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE site = ?1 AND ts >= ?2 GROUP BY b")
            .map_err(|e| format!("buckets query failed: {e}"))?;
        let rows = stmt
            .query_map(params![s, cut], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
            })
            .map_err(|e| format!("buckets map failed: {e}"))?;
        for r in rows {
            let (b, v, u) = r.map_err(|e| format!("bucket row failed: {e}"))?;
            map.insert(b, (v, u));
        }
    } else {
        let mut stmt = conn
            .prepare("SELECT (ts / 600) * 600 AS b, COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE ts >= ?1 GROUP BY b")
            .map_err(|e| format!("buckets query failed: {e}"))?;
        let rows = stmt
            .query_map(params![cut], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
            })
            .map_err(|e| format!("buckets map failed: {e}"))?;
        for r in rows {
            let (b, v, u) = r.map_err(|e| format!("bucket row failed: {e}"))?;
            map.insert(b, (v, u));
        }
    }
    Ok(map)
}

fn query_d24_countries(
    conn: &Connection,
    site: Option<&str>,
    cut: i64,
    exclude_unknown: bool,
) -> Result<Vec<ShortCountryStat>, String> {
    let mut out = Vec::new();
    let unknown_clause = if exclude_unknown { "country != '??'" } else { "1=1" };
    if let Some(s) = site {
        let sql = format!(
            "SELECT country, COUNT(*) FROM visits WHERE site = ?1 AND ts >= ?2 AND {unknown_clause} GROUP BY country ORDER BY {COUNTRY_ORDER_BY} LIMIT 5"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| format!("d24 countries failed: {e}"))?;
        let rows = stmt
            .query_map(params![s, cut], |r| {
                Ok(ShortCountryStat {
                    c: r.get(0)?,
                    views: r.get(1)?,
                })
            })
            .map_err(|e| format!("d24 countries map failed: {e}"))?;
        for r in rows {
            out.push(r.map_err(|e| format!("d24 country row failed: {e}"))?);
        }
    } else {
        let sql = format!(
            "SELECT country, COUNT(*) FROM visits WHERE ts >= ?1 AND {unknown_clause} GROUP BY country ORDER BY {COUNTRY_ORDER_BY} LIMIT 5"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| format!("d24 countries failed: {e}"))?;
        let rows = stmt
            .query_map(params![cut], |r| {
                Ok(ShortCountryStat {
                    c: r.get(0)?,
                    views: r.get(1)?,
                })
            })
            .map_err(|e| format!("d24 countries map failed: {e}"))?;
        for r in rows {
            out.push(r.map_err(|e| format!("d24 country row failed: {e}"))?);
        }
    }
    Ok(out)
}

fn query_d24_states(
    conn: &Connection,
    site: Option<&str>,
    cut: i64,
) -> Result<Vec<ShortStateStat>, String> {
    let mut out = Vec::new();
    if let Some(s) = site {
        let mut stmt = conn
            .prepare("SELECT region, COUNT(*) FROM visits WHERE site = ?1 AND ts >= ?2 AND country = 'US' AND region != '' GROUP BY region ORDER BY 2 DESC LIMIT 5")
            .map_err(|e| format!("d24 states failed: {e}"))?;
        let rows = stmt
            .query_map(params![s, cut], |r| {
                Ok(ShortStateStat {
                    s: r.get(0)?,
                    views: r.get(1)?,
                })
            })
            .map_err(|e| format!("d24 states map failed: {e}"))?;
        for r in rows {
            out.push(r.map_err(|e| format!("d24 state row failed: {e}"))?);
        }
    } else {
        let mut stmt = conn
            .prepare("SELECT region, COUNT(*) FROM visits WHERE ts >= ?1 AND country = 'US' AND region != '' GROUP BY region ORDER BY 2 DESC LIMIT 5")
            .map_err(|e| format!("d24 states failed: {e}"))?;
        let rows = stmt
            .query_map(params![cut], |r| {
                Ok(ShortStateStat {
                    s: r.get(0)?,
                    views: r.get(1)?,
                })
            })
            .map_err(|e| format!("d24 states map failed: {e}"))?;
        for r in rows {
            out.push(r.map_err(|e| format!("d24 state row failed: {e}"))?);
        }
    }
    Ok(out)
}
