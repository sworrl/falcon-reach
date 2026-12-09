// SPDX-License-Identifier: AGPL-3.0-only

package falconreach

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	_ "modernc.org/sqlite"
)

var transparentGif1x1 = []byte{
	0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0xff, 0xff, 0xff,
	0x00, 0x00, 0x00, 0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00,
	0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
}

type Config struct {
	ListenAddr       string
	DBPath           string
	HashSalt         string
	SaltMode         string // "static" | "daily"
	Timezone         string
	TrustProxyIPs    []string
	TrustEdgeHeaders bool
	GeoIPFallback    string // "none" | "ip-api"
	RateLimitPerMin  int
	RateLimitBurst   int
	DedupSecs        int
	CacheTTLSecs     int
	CORSOrigins      []string
	AdminToken       string
	StaticDir        string
	IgnoreBots       bool
}

func DefaultConfig() Config {
	return Config{
		ListenAddr:       "127.0.0.1:8096",
		DBPath:           "./data/falcon-reach.sqlite",
		SaltMode:         "static",
		Timezone:         "UTC",
		TrustProxyIPs:    []string{"127.0.0.1", "::1"},
		TrustEdgeHeaders: true,
		GeoIPFallback:    "none",
		RateLimitPerMin:  60,
		RateLimitBurst:   20,
		DedupSecs:        0,
		CacheTTLSecs:     5,
		CORSOrigins:      []string{"*"},
		IgnoreBots:       true,
	}
}

func ConfigFromEnv() (Config, error) {
	cfg := DefaultConfig()
	if v := strings.TrimSpace(os.Getenv("FALCON_REACH_LISTEN_ADDR")); v != "" {
		cfg.ListenAddr = v
	}
	if v := strings.TrimSpace(os.Getenv("FALCON_REACH_DB_PATH")); v != "" {
		cfg.DBPath = v
	}
	if v := strings.TrimSpace(os.Getenv("FALCON_REACH_SALT_MODE")); v != "" {
		if strings.EqualFold(v, "daily") {
			cfg.SaltMode = "daily"
		}
	}
	if v := strings.TrimSpace(os.Getenv("FALCON_REACH_TIMEZONE")); v != "" {
		cfg.Timezone = v
	}
	if v := strings.TrimSpace(os.Getenv("FALCON_REACH_TRUST_PROXY_IPS")); v != "" {
		for _, p := range strings.Split(v, ",") {
			p = strings.TrimSpace(p)
			if p != "" {
				cfg.TrustProxyIPs = append(cfg.TrustProxyIPs, p)
			}
		}
	}
	if v := strings.TrimSpace(os.Getenv("FALCON_REACH_TRUST_EDGE_HEADERS")); v != "" {
		cfg.TrustEdgeHeaders = parseBool(v, true)
	}
	if v := strings.TrimSpace(os.Getenv("FALCON_REACH_GEOIP_FALLBACK")); v != "" {
		if strings.EqualFold(v, "ip-api") || strings.EqualFold(v, "ipapi") {
			cfg.GeoIPFallback = "ip-api"
		}
	}
	if v := strings.TrimSpace(os.Getenv("FALCON_REACH_RATE_LIMIT_PER_MIN")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 {
			cfg.RateLimitPerMin = n
		}
	}
	if v := strings.TrimSpace(os.Getenv("FALCON_REACH_RATE_LIMIT_BURST")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			cfg.RateLimitBurst = n
		}
	}
	if v := strings.TrimSpace(os.Getenv("FALCON_REACH_DEDUP_SECS")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 {
			cfg.DedupSecs = n
		}
	}
	if v := strings.TrimSpace(os.Getenv("FALCON_REACH_CACHE_TTL_SECS")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 {
			cfg.CacheTTLSecs = n
		}
	}
	if v := strings.TrimSpace(os.Getenv("FALCON_REACH_CORS_ORIGINS")); v != "" {
		var list []string
		for _, o := range strings.Split(v, ",") {
			o = strings.TrimSpace(o)
			if o != "" {
				list = append(list, o)
			}
		}
		if len(list) > 0 {
			cfg.CORSOrigins = list
		}
	}
	if v := strings.TrimSpace(os.Getenv("FALCON_REACH_ADMIN_TOKEN")); v != "" {
		cfg.AdminToken = v
	}
	if v := strings.TrimSpace(os.Getenv("FALCON_REACH_STATIC_DIR")); v != "" {
		cfg.StaticDir = v
	}
	if v := strings.TrimSpace(os.Getenv("FALCON_REACH_IGNORE_BOTS")); v != "" {
		cfg.IgnoreBots = parseBool(v, true)
	}
	cfg.HashSalt = strings.TrimSpace(os.Getenv("FALCON_REACH_HASH_SALT"))
	return cfg, nil
}

type CountryStat struct {
	C       string `json:"c"`
	Views   int64  `json:"views"`
	Uniques int64  `json:"uniques"`
}

type StateStat struct {
	S       string `json:"s"`
	Views   int64  `json:"views"`
	Uniques int64  `json:"uniques"`
}

type TrafficBucket struct {
	T int64 `json:"t"`
	V int64 `json:"v"`
	U int64 `json:"u"`
}

type ShortCountryStat struct {
	C     string `json:"c"`
	Views int64  `json:"views"`
}

type ShortStateStat struct {
	S     string `json:"s"`
	Views int64  `json:"views"`
}

type VisitorLedgerResponse struct {
	Site         string             `json:"site"`
	Views        int64              `json:"views"`
	Uniques      int64              `json:"uniques"`
	TodayViews   int64              `json:"today_views"`
	TodayUniques int64              `json:"today_uniques"`
	Since        *int64             `json:"since"`
	Countries    []CountryStat      `json:"countries"`
	USStates     []StateStat        `json:"us_states"`
	Buckets      []TrafficBucket    `json:"buckets"`
	D24Views     int64              `json:"d24_views"`
	D24Uniques   int64              `json:"d24_uniques"`
	D24Countries []ShortCountryStat `json:"d24_countries"`
	D24States    []ShortStateStat   `json:"d24_states"`
}

type VisitRecord struct {
	TS      int64  `json:"ts"`
	Day     string `json:"day"`
	Site    string `json:"site"`
	Country string `json:"country"`
	Region  string `json:"region"`
	City    string `json:"city"`
	UID     string `json:"uid"`
}

type rateBucket struct {
	tokens float64
	last   time.Time
}

type geoCacheItem struct {
	country   string
	region    string
	city      string
	fetchedAt time.Time
}

type ledgerCacheItem struct {
	payload   VisitorLedgerResponse
	expiresAt time.Time
}

type Server struct {
	cfg           Config
	loc           *time.Location
	db            *sql.DB
	salt          string
	trustedProxies map[string]bool
	httpClient    *http.Client

	rateMu  sync.Mutex
	buckets map[string]*rateBucket

	dedupMu sync.Mutex
	dedups  map[string]time.Time

	presMu   sync.Mutex
	presence map[string]time.Time

	geoMu    sync.Mutex
	geoCache map[string]geoCacheItem

	cacheMu sync.RWMutex
	cache   map[string]ledgerCacheItem

	visitsRecorded    atomic.Uint64
	visitsSkippedBot  atomic.Uint64
	visitsDeduped     atomic.Uint64
	visitsRateLimited atomic.Uint64
	visitorQueries    atomic.Uint64
}

func NewServer(cfg Config) (*Server, error) {
	if cfg.DBPath == "" {
		cfg.DBPath = "./data/falcon-reach.sqlite"
	}
	if cfg.RateLimitBurst <= 0 {
		cfg.RateLimitBurst = 20
	}
	tzName := cfg.Timezone
	if tzName == "" {
		tzName = "UTC"
	}
	loc, err := time.LoadLocation(tzName)
	if err != nil {
		return nil, fmt.Errorf("invalid timezone %q: %w", tzName, err)
	}
	if dir := filepath.Dir(cfg.DBPath); dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, fmt.Errorf("mkdir %s: %w", dir, err)
		}
	}

	salt, err := resolveOrCreateSalt(cfg.DBPath, cfg.HashSalt)
	if err != nil {
		return nil, err
	}

	db, err := sql.Open("sqlite", cfg.DBPath)
	if err != nil {
		return nil, fmt.Errorf("open sqlite %s: %w", cfg.DBPath, err)
	}
	db.SetMaxOpenConns(1)

	pragmas := []string{
		"PRAGMA journal_mode=WAL;",
		"PRAGMA synchronous=NORMAL;",
		"PRAGMA busy_timeout=5000;",
	}
	for _, p := range pragmas {
		if _, err := db.Exec(p); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("%s: %w", p, err)
		}
	}

	const schema = `
CREATE TABLE IF NOT EXISTS visits(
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
CREATE INDEX IF NOT EXISTS iv_ts ON visits(ts);`

	if _, err := db.Exec(schema); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("init schema: %w", err)
	}

	trusted := map[string]bool{"127.0.0.1": true, "::1": true}
	for _, ip := range cfg.TrustProxyIPs {
		ip = strings.TrimSpace(ip)
		if ip != "" {
			trusted[ip] = true
		}
	}

	return &Server{
		cfg:            cfg,
		loc:            loc,
		db:             db,
		salt:           salt,
		trustedProxies: trusted,
		httpClient:     &http.Client{Timeout: 3 * time.Second},
		buckets:        make(map[string]*rateBucket),
		dedups:         make(map[string]time.Time),
		presence:       make(map[string]time.Time),
		geoCache:       make(map[string]geoCacheItem),
		cache:          make(map[string]ledgerCacheItem),
	}, nil
}

func (s *Server) Close() error {
	if s.db != nil {
		return s.db.Close()
	}
	return nil
}

func (s *Server) RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/healthz", s.handleHealthz)
	mux.HandleFunc("/api/visit", s.handlePostVisit)
	mux.HandleFunc("/api/pixel.gif", s.handlePixelGif)
	mux.HandleFunc("/api/visitors", s.handleGetVisitors)
	mux.HandleFunc("/api/live", s.handleLive)
	mux.HandleFunc("/api/export", s.handleExport)
	mux.HandleFunc("/api/import", s.handleImport)
	mux.HandleFunc("/metrics", s.handleMetrics)
	if s.cfg.StaticDir != "" {
		fs := http.StripPrefix("/assets/", http.FileServer(http.Dir(s.cfg.StaticDir)))
		mux.Handle("/assets/", fs)
	}
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	s.RegisterRoutes(mux)
	return s.withCORS(mux)
}

func (s *Server) withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		allowOrigin := ""
		if len(s.cfg.CORSOrigins) == 0 {
			allowOrigin = "*"
		} else {
			for _, o := range s.cfg.CORSOrigins {
				if o == "*" {
					allowOrigin = "*"
					break
				}
				if origin != "" && strings.EqualFold(o, origin) {
					allowOrigin = origin
					break
				}
			}
		}
		if allowOrigin != "" {
			w.Header().Set("Access-Control-Allow-Origin", allowOrigin)
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handlePostVisit(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method_not_allowed"})
		return
	}
	site := strings.TrimSpace(r.URL.Query().Get("site"))
	if site == "" && r.Body != nil {
		var body struct {
			Site string `json:"site"`
		}
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&body)
		site = strings.TrimSpace(body.Site)
	}
	site = normalizeSite(site)
	if site == "all" {
		site = "default"
	}
	status, payload := s.recordVisitFromRequest(r, site)
	writeJSON(w, status, payload)
}

func (s *Server) handlePixelGif(w http.ResponseWriter, r *http.Request) {
	site := normalizeSite(r.URL.Query().Get("site"))
	if site == "all" {
		site = "default"
	}
	status, _ := s.recordVisitFromRequest(r, site)
	if status == http.StatusTooManyRequests {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusTooManyRequests)
		return
	}
	w.Header().Set("Content-Type", "image/gif")
	w.Header().Set("Cache-Control", "no-store, no-cache, must-revalidate")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(transparentGif1x1)
}

func (s *Server) recordVisitFromRequest(r *http.Request, site string) (int, map[string]any) {
	if s.cfg.IgnoreBots && isBotOrPrefetch(r) {
		s.visitsSkippedBot.Add(1)
		return http.StatusOK, map[string]any{"ok": true, "ignored": "bot_or_prefetch"}
	}

	ip := s.extractClientIP(r)
	if !s.allowRate(ip) {
		s.visitsRateLimited.Add(1)
		return http.StatusTooManyRequests, map[string]any{"ok": false, "error": "rate_limited"}
	}

	now := time.Now().Unix()
	day := time.Unix(now, 0).In(s.loc).Format("2006-01-02")
	effectiveSalt := s.salt
	if s.cfg.SaltMode == "daily" {
		effectiveSalt = s.salt + ":" + day
	}
	uid := HashVisitorUID(effectiveSalt, ip)

	if s.shouldDedup(site, uid) {
		s.visitsDeduped.Add(1)
		return http.StatusOK, map[string]any{"ok": true, "deduped": true}
	}

	country, region, city := "??", "", ""
	if s.cfg.TrustEdgeHeaders {
		country, region, city = extractEdgeGeo(r)
	}
	if s.cfg.GeoIPFallback == "ip-api" && (country == "??" || (country == "US" && region == "")) {
		if c, reg, ct, ok := s.lookupIPAPI(r.Context(), ip); ok {
			if country == "??" && c != "" {
				country = c
			}
			if region == "" && reg != "" {
				region = reg
			}
			if city == "" && ct != "" {
				city = ct
			}
		}
	}

	if err := s.InsertVisit(r.Context(), VisitRecord{
		TS:      now,
		Day:     day,
		Site:    site,
		Country: country,
		Region:  region,
		City:    city,
		UID:     uid,
	}); err != nil {
		return http.StatusInternalServerError, map[string]any{"ok": false, "error": "storage_error"}
	}

	s.visitsRecorded.Add(1)
	return http.StatusOK, map[string]any{"ok": true}
}

func (s *Server) InsertVisit(ctx context.Context, rec VisitRecord) error {
	site := normalizeSite(rec.Site)
	_, err := s.db.ExecContext(
		ctx,
		`INSERT INTO visits(ts, day, site, country, region, city, uid) VALUES(?, ?, ?, ?, ?, ?, ?)`,
		rec.TS, rec.Day, site, rec.Country, rec.Region, rec.City, rec.UID,
	)
	if err != nil {
		return err
	}
	s.cacheMu.Lock()
	clear(s.cache)
	s.cacheMu.Unlock()
	return nil
}

func (s *Server) handleGetVisitors(w http.ResponseWriter, r *http.Request) {
	s.visitorQueries.Add(1)
	site := normalizeSite(r.URL.Query().Get("site"))
	ledger, err := s.GetVisitors(r.Context(), site, time.Now().Unix())
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "query_failed"})
		return
	}
	writeJSON(w, http.StatusOK, ledger)
}

func (s *Server) GetVisitors(ctx context.Context, site string, nowUnix int64) (VisitorLedgerResponse, error) {
	siteKey := normalizeSite(site)
	if s.cfg.CacheTTLSecs > 0 {
		s.cacheMu.RLock()
		if hit, ok := s.cache[siteKey]; ok && time.Now().Before(hit.expiresAt) {
			s.cacheMu.RUnlock()
			return hit.payload, nil
		}
		s.cacheMu.RUnlock()
	}

	today := time.Unix(nowUnix, 0).In(s.loc).Format("2006-01-02")
	cut := nowUnix - 24*3600
	base := (nowUnix / 600) * 600
	allSites := siteKey == "all"

	var views, uniques int64
	var sinceNull sql.NullInt64
	var err error
	if allSites {
		err = s.db.QueryRowContext(ctx, `SELECT COUNT(*), COUNT(DISTINCT uid), MIN(ts) FROM visits`).Scan(&views, &uniques, &sinceNull)
	} else {
		err = s.db.QueryRowContext(ctx, `SELECT COUNT(*), COUNT(DISTINCT uid), MIN(ts) FROM visits WHERE site = ?`, siteKey).Scan(&views, &uniques, &sinceNull)
	}
	if err != nil {
		return VisitorLedgerResponse{}, err
	}

	var since *int64
	if sinceNull.Valid {
		v := sinceNull.Int64
		since = &v
	}

	var todayViews, todayUniques int64
	if allSites {
		err = s.db.QueryRowContext(ctx, `SELECT COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE day = ?`, today).Scan(&todayViews, &todayUniques)
	} else {
		err = s.db.QueryRowContext(ctx, `SELECT COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE site = ? AND day = ?`, siteKey, today).Scan(&todayViews, &todayUniques)
	}
	if err != nil {
		return VisitorLedgerResponse{}, err
	}

	countries, err := s.queryCountries(ctx, siteKey, allSites)
	if err != nil {
		return VisitorLedgerResponse{}, err
	}
	states, err := s.queryStates(ctx, siteKey, allSites)
	if err != nil {
		return VisitorLedgerResponse{}, err
	}
	rawBuckets, err := s.queryBuckets(ctx, siteKey, allSites, cut)
	if err != nil {
		return VisitorLedgerResponse{}, err
	}

	buckets := make([]TrafficBucket, 144)
	for i := 0; i < 144; i++ {
		t := base - int64(143-i)*600
		pair := rawBuckets[t]
		buckets[i] = TrafficBucket{T: t, V: pair[0], U: pair[1]}
	}

	var d24Views, d24Uniques int64
	if allSites {
		err = s.db.QueryRowContext(ctx, `SELECT COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE ts >= ?`, cut).Scan(&d24Views, &d24Uniques)
	} else {
		err = s.db.QueryRowContext(ctx, `SELECT COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE site = ? AND ts >= ?`, siteKey, cut).Scan(&d24Views, &d24Uniques)
	}
	if err != nil {
		return VisitorLedgerResponse{}, err
	}

	d24Countries, err := s.queryD24Countries(ctx, siteKey, allSites, cut)
	if err != nil {
		return VisitorLedgerResponse{}, err
	}
	d24States, err := s.queryD24States(ctx, siteKey, allSites, cut)
	if err != nil {
		return VisitorLedgerResponse{}, err
	}

	resp := VisitorLedgerResponse{
		Site:         siteKey,
		Views:        views,
		Uniques:      uniques,
		TodayViews:   todayViews,
		TodayUniques: todayUniques,
		Since:        since,
		Countries:    countries,
		USStates:     states,
		Buckets:      buckets,
		D24Views:     d24Views,
		D24Uniques:   d24Uniques,
		D24Countries: d24Countries,
		D24States:    d24States,
	}

	if s.cfg.CacheTTLSecs > 0 {
		s.cacheMu.Lock()
		s.cache[siteKey] = ledgerCacheItem{
			payload:   resp,
			expiresAt: time.Now().Add(time.Duration(s.cfg.CacheTTLSecs) * time.Second),
		}
		s.cacheMu.Unlock()
	}

	return resp, nil
}

func (s *Server) queryCountries(ctx context.Context, siteKey string, allSites bool) ([]CountryStat, error) {
	var rows *sql.Rows
	var err error
	if allSites {
		rows, err = s.db.QueryContext(ctx, `SELECT country, COUNT(*), COUNT(DISTINCT uid) FROM visits GROUP BY country ORDER BY 2 DESC`)
	} else {
		rows, err = s.db.QueryContext(ctx, `SELECT country, COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE site = ? GROUP BY country ORDER BY 2 DESC`, siteKey)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []CountryStat{}
	for rows.Next() {
		var c CountryStat
		if err := rows.Scan(&c.C, &c.Views, &c.Uniques); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Server) queryStates(ctx context.Context, siteKey string, allSites bool) ([]StateStat, error) {
	var rows *sql.Rows
	var err error
	if allSites {
		rows, err = s.db.QueryContext(ctx, `SELECT region, COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE country = 'US' AND region != '' GROUP BY region ORDER BY 2 DESC`)
	} else {
		rows, err = s.db.QueryContext(ctx, `SELECT region, COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE site = ? AND country = 'US' AND region != '' GROUP BY region ORDER BY 2 DESC`, siteKey)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []StateStat{}
	for rows.Next() {
		var st StateStat
		if err := rows.Scan(&st.S, &st.Views, &st.Uniques); err != nil {
			return nil, err
		}
		out = append(out, st)
	}
	return out, rows.Err()
}

func (s *Server) queryBuckets(ctx context.Context, siteKey string, allSites bool, cut int64) (map[int64][2]int64, error) {
	var rows *sql.Rows
	var err error
	if allSites {
		rows, err = s.db.QueryContext(ctx, `SELECT (ts / 600) * 600 AS b, COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE ts >= ? GROUP BY b`, cut)
	} else {
		rows, err = s.db.QueryContext(ctx, `SELECT (ts / 600) * 600 AS b, COUNT(*), COUNT(DISTINCT uid) FROM visits WHERE site = ? AND ts >= ? GROUP BY b`, siteKey, cut)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[int64][2]int64)
	for rows.Next() {
		var b, v, u int64
		if err := rows.Scan(&b, &v, &u); err != nil {
			return nil, err
		}
		out[b] = [2]int64{v, u}
	}
	return out, rows.Err()
}

func (s *Server) queryD24Countries(ctx context.Context, siteKey string, allSites bool, cut int64) ([]ShortCountryStat, error) {
	var rows *sql.Rows
	var err error
	if allSites {
		rows, err = s.db.QueryContext(ctx, `SELECT country, COUNT(*) FROM visits WHERE ts >= ? GROUP BY country ORDER BY 2 DESC LIMIT 5`, cut)
	} else {
		rows, err = s.db.QueryContext(ctx, `SELECT country, COUNT(*) FROM visits WHERE site = ? AND ts >= ? GROUP BY country ORDER BY 2 DESC LIMIT 5`, siteKey, cut)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ShortCountryStat{}
	for rows.Next() {
		var item ShortCountryStat
		if err := rows.Scan(&item.C, &item.Views); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Server) queryD24States(ctx context.Context, siteKey string, allSites bool, cut int64) ([]ShortStateStat, error) {
	var rows *sql.Rows
	var err error
	if allSites {
		rows, err = s.db.QueryContext(ctx, `SELECT region, COUNT(*) FROM visits WHERE ts >= ? AND country = 'US' AND region != '' GROUP BY region ORDER BY 2 DESC LIMIT 5`, cut)
	} else {
		rows, err = s.db.QueryContext(ctx, `SELECT region, COUNT(*) FROM visits WHERE site = ? AND ts >= ? AND country = 'US' AND region != '' GROUP BY region ORDER BY 2 DESC LIMIT 5`, siteKey, cut)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ShortStateStat{}
	for rows.Next() {
		var item ShortStateStat
		if err := rows.Scan(&item.S, &item.Views); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Server) handleLive(w http.ResponseWriter, r *http.Request) {
	sid := strings.TrimSpace(r.URL.Query().Get("sid"))
	now := time.Now()

	s.presMu.Lock()
	for k, ts := range s.presence {
		if now.Sub(ts) >= 60*time.Second {
			delete(s.presence, k)
		}
	}
	if len(s.presence) > 50_000 {
		clear(s.presence)
	}
	hasSid := sid != "" && len(sid) <= 128
	if hasSid {
		s.presence[sid] = now
	}
	online := len(s.presence)
	s.presMu.Unlock()

	others := online
	if hasSid && online > 0 {
		others = online - 1
	}
	writeJSON(w, http.StatusOK, map[string]any{"online": online, "others": others})
}

func (s *Server) handleExport(w http.ResponseWriter, r *http.Request) {
	if !s.isAdminAuthorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "unauthorized"})
		return
	}
	site := normalizeSite(r.URL.Query().Get("site"))
	limit := 10_000
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			if n < 1 {
				n = 1
			} else if n > 100_000 {
				n = 100_000
			}
			limit = n
		}
	}

	var rows *sql.Rows
	var err error
	if site == "all" {
		rows, err = s.db.QueryContext(r.Context(), `SELECT ts, day, site, country, region, city, uid FROM visits ORDER BY ts DESC LIMIT ?`, limit)
	} else {
		rows, err = s.db.QueryContext(r.Context(), `SELECT ts, day, site, country, region, city, uid FROM visits WHERE site = ? ORDER BY ts DESC LIMIT ?`, site, limit)
	}
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	defer rows.Close()

	list := []VisitRecord{}
	for rows.Next() {
		var rec VisitRecord
		if err := rows.Scan(&rec.TS, &rec.Day, &rec.Site, &rec.Country, &rec.Region, &rec.City, &rec.UID); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		list = append(list, rec)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "count": len(list), "visits": list})
}

func (s *Server) handleImport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method_not_allowed"})
		return
	}
	if !s.isAdminAuthorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "unauthorized"})
		return
	}
	var payload struct {
		Visits []VisitRecord `json:"visits"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<20)).Decode(&payload); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid_json"})
		return
	}
	tx, err := s.db.BeginTx(r.Context(), nil)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	stmt, err := tx.PrepareContext(r.Context(), `INSERT INTO visits(ts, day, site, country, region, city, uid) VALUES(?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		_ = tx.Rollback()
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	defer stmt.Close()
	for _, rec := range payload.Visits {
		if _, err := stmt.ExecContext(r.Context(), rec.TS, rec.Day, normalizeSite(rec.Site), rec.Country, rec.Region, rec.City, rec.UID); err != nil {
			_ = tx.Rollback()
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
	}
	if err := tx.Commit(); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	s.cacheMu.Lock()
	clear(s.cache)
	s.cacheMu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "imported": len(payload.Visits)})
}

func (s *Server) handleMetrics(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = fmt.Fprintf(w,
		"# TYPE falcon_reach_visits_recorded_total counter\n"+
			"falcon_reach_visits_recorded_total %d\n"+
			"# TYPE falcon_reach_visits_skipped_bot_total counter\n"+
			"falcon_reach_visits_skipped_bot_total %d\n"+
			"# TYPE falcon_reach_visits_deduped_total counter\n"+
			"falcon_reach_visits_deduped_total %d\n"+
			"# TYPE falcon_reach_visits_rate_limited_total counter\n"+
			"falcon_reach_visits_rate_limited_total %d\n"+
			"# TYPE falcon_reach_visitor_queries_total counter\n"+
			"falcon_reach_visitor_queries_total %d\n",
		s.visitsRecorded.Load(),
		s.visitsSkippedBot.Load(),
		s.visitsDeduped.Load(),
		s.visitsRateLimited.Load(),
		s.visitorQueries.Load(),
	)
}

func (s *Server) isAdminAuthorized(r *http.Request) bool {
	if s.cfg.AdminToken == "" {
		return false
	}
	auth := r.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "Bearer ") {
		return false
	}
	provided := strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
	return len(provided) == len(s.cfg.AdminToken) &&
		subtle.ConstantTimeCompare([]byte(provided), []byte(s.cfg.AdminToken)) == 1
}

func (s *Server) extractClientIP(r *http.Request) string {
	remote := r.RemoteAddr
	if host, _, err := net.SplitHostPort(remote); err == nil {
		remote = host
	}
	if remote == "" || s.trustedProxies[remote] {
		for _, hdr := range []string{"CF-Connecting-IP", "X-Real-IP"} {
			if v := strings.TrimSpace(r.Header.Get(hdr)); v != "" {
				if ip := net.ParseIP(v); ip != nil {
					return ip.String()
				}
			}
		}
		if fwd := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); fwd != "" {
			first := strings.TrimSpace(strings.SplitN(fwd, ",", 2)[0])
			if ip := net.ParseIP(first); ip != nil {
				return ip.String()
			}
		}
	}
	if remote == "" {
		return "unknown"
	}
	return remote
}

func (s *Server) allowRate(key string) bool {
	if s.cfg.RateLimitPerMin <= 0 {
		return true
	}
	now := time.Now()
	capTokens := float64(s.cfg.RateLimitBurst)
	ratePerSec := float64(s.cfg.RateLimitPerMin) / 60.0

	s.rateMu.Lock()
	defer s.rateMu.Unlock()

	if len(s.buckets) > 20_000 {
		for k, b := range s.buckets {
			if now.Sub(b.last) > 10*time.Minute {
				delete(s.buckets, k)
			}
		}
	}
	b, ok := s.buckets[key]
	if !ok {
		b = &rateBucket{tokens: capTokens, last: now}
		s.buckets[key] = b
	}
	elapsed := now.Sub(b.last).Seconds()
	b.tokens += elapsed * ratePerSec
	if b.tokens > capTokens {
		b.tokens = capTokens
	}
	b.last = now
	if b.tokens >= 1 {
		b.tokens -= 1
		return true
	}
	return false
}

func (s *Server) shouldDedup(site, uid string) bool {
	if s.cfg.DedupSecs <= 0 {
		return false
	}
	now := time.Now()
	win := time.Duration(s.cfg.DedupSecs) * time.Second
	key := site + "|" + uid

	s.dedupMu.Lock()
	defer s.dedupMu.Unlock()

	if len(s.dedups) > 50_000 {
		for k, ts := range s.dedups {
			if now.Sub(ts) >= win {
				delete(s.dedups, k)
			}
		}
	}
	if prev, ok := s.dedups[key]; ok && now.Sub(prev) < win {
		return true
	}
	s.dedups[key] = now
	return false
}

func (s *Server) lookupIPAPI(ctx context.Context, ipStr string) (string, string, string, bool) {
	ip := net.ParseIP(ipStr)
	if !isPublicIP(ip) {
		return "", "", "", false
	}
	s.geoMu.Lock()
	if hit, ok := s.geoCache[ipStr]; ok && time.Since(hit.fetchedAt) < 24*time.Hour {
		s.geoMu.Unlock()
		return hit.country, hit.region, hit.city, true
	}
	s.geoMu.Unlock()

	c, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(c, http.MethodGet, "http://ip-api.com/json/"+ipStr+"?fields=status,countryCode,region,regionName,city", nil)
	resp, err := s.httpClient.Do(req)
	if err != nil {
		return "", "", "", false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", "", "", false
	}
	var raw struct {
		Status      string `json:"status"`
		CountryCode string `json:"countryCode"`
		Region      string `json:"region"`
		RegionName  string `json:"regionName"`
		City        string `json:"city"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&raw); err != nil || raw.Status != "success" {
		return "", "", "", false
	}
	country := normalizeCountry(raw.CountryCode)
	regRaw := strings.TrimSpace(raw.Region)
	if regRaw == "" {
		regRaw = strings.TrimSpace(raw.RegionName)
	}
	region := ""
	if country == "US" {
		region = NormalizeUSState(regRaw)
	} else {
		region = strings.ToUpper(truncateRunes(regRaw, 16))
	}
	city := truncateRunes(strings.TrimSpace(raw.City), 60)

	s.geoMu.Lock()
	if len(s.geoCache) > 20_000 {
		clear(s.geoCache)
	}
	s.geoCache[ipStr] = geoCacheItem{country: country, region: region, city: city, fetchedAt: time.Now()}
	s.geoMu.Unlock()
	return country, region, city, true
}

func HashVisitorUID(salt, ip string) string {
	mac := hmac.New(sha256.New, []byte(salt))
	mac.Write([]byte(ip))
	sum := mac.Sum(nil)
	return hex.EncodeToString(sum[:8])
}

func resolveOrCreateSalt(dbPath, explicit string) (string, error) {
	if explicit != "" {
		return explicit, nil
	}
	saltPath := dbPath + ".salt"
	if raw, err := os.ReadFile(saltPath); err == nil {
		if trimmed := strings.TrimSpace(string(raw)); trimmed != "" {
			return trimmed, nil
		}
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("rand salt: %w", err)
	}
	generated := hex.EncodeToString(buf)
	if err := os.WriteFile(saltPath, []byte(generated+"\n"), 0o600); err != nil && !errors.Is(err, os.ErrExist) {
		return "", fmt.Errorf("write salt file: %w", err)
	}
	return generated, nil
}

func extractEdgeGeo(r *http.Request) (country, region, city string) {
	cRaw := firstHeader(r, "X-Falcon-Country", "CF-IPCountry", "X-Geo-Country", "Fastly-Geo-Country", "X-Vercel-IP-Country")
	country = normalizeCountry(cRaw)
	regRaw := firstHeader(r, "X-Falcon-Region", "CF-Region-Code", "CF-Region", "X-Geo-Region")
	if country == "US" {
		region = NormalizeUSState(regRaw)
	} else {
		region = strings.ToUpper(truncateRunes(regRaw, 16))
	}
	city = truncateRunes(firstHeader(r, "X-Falcon-City", "CF-IPCity", "X-Geo-City"), 60)
	return
}

func normalizeCountry(raw string) string {
	clean := strings.ToUpper(strings.TrimSpace(raw))
	if len(clean) == 2 {
		for i := 0; i < 2; i++ {
			b := clean[i]
			if !((b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9')) {
				return "??"
			}
		}
		if clean == "XX" {
			return "??"
		}
		return clean
	}
	return "??"
}

var usStateNames = map[string]string{
	"alabama": "AL", "alaska": "AK", "arizona": "AZ", "arkansas": "AR",
	"california": "CA", "colorado": "CO", "connecticut": "CT", "delaware": "DE",
	"district of columbia": "DC", "washington dc": "DC", "washington, d.c.": "DC", "washington d.c.": "DC",
	"florida": "FL", "georgia": "GA", "hawaii": "HI", "idaho": "ID",
	"illinois": "IL", "indiana": "IN", "iowa": "IA", "kansas": "KS",
	"kentucky": "KY", "louisiana": "LA", "maine": "ME", "maryland": "MD",
	"massachusetts": "MA", "michigan": "MI", "minnesota": "MN", "mississippi": "MS",
	"missouri": "MO", "montana": "MT", "nebraska": "NE", "nevada": "NV",
	"new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY",
	"north carolina": "NC", "north dakota": "ND", "ohio": "OH", "oklahoma": "OK",
	"oregon": "OR", "pennsylvania": "PA", "rhode island": "RI", "south carolina": "SC",
	"south dakota": "SD", "tennessee": "TN", "texas": "TX", "utah": "UT",
	"vermont": "VT", "virginia": "VA", "washington": "WA", "west virginia": "WV",
	"wisconsin": "WI", "wyoming": "WY", "puerto rico": "PR", "guam": "GU",
	"us virgin islands": "VI", "u.s. virgin islands": "VI", "united states virgin islands": "VI",
	"american samoa": "AS", "northern mariana islands": "MP",
}

var usStateCodes = map[string]bool{
	"AL": true, "AK": true, "AZ": true, "AR": true, "CA": true, "CO": true, "CT": true, "DE": true,
	"DC": true, "FL": true, "GA": true, "HI": true, "ID": true, "IL": true, "IN": true, "IA": true,
	"KS": true, "KY": true, "LA": true, "ME": true, "MD": true, "MA": true, "MI": true, "MN": true,
	"MS": true, "MO": true, "MT": true, "NE": true, "NV": true, "NH": true, "NJ": true, "NM": true,
	"NY": true, "NC": true, "ND": true, "OH": true, "OK": true, "OR": true, "PA": true, "RI": true,
	"SC": true, "SD": true, "TN": true, "TX": true, "UT": true, "VT": true, "VA": true, "WA": true,
	"WV": true, "WI": true, "WY": true, "PR": true, "GU": true, "VI": true, "AS": true, "MP": true,
}

func NormalizeUSState(raw string) string {
	t := strings.TrimSpace(raw)
	if t == "" {
		return ""
	}
	u := strings.TrimPrefix(strings.ToUpper(t), "US-")
	if len(u) == 2 && usStateCodes[u] {
		return u
	}
	return usStateNames[strings.ToLower(t)]
}

func isBotOrPrefetch(r *http.Request) bool {
	for _, h := range []string{"Sec-Purpose", "Purpose"} {
		if strings.Contains(strings.ToLower(r.Header.Get(h)), "prefetch") {
			return true
		}
	}
	ua := strings.ToLower(r.UserAgent())
	if ua == "" {
		return false
	}
	for _, m := range []string{
		"googlebot", "bingbot", "slurp", "duckduckbot", "baiduspider", "yandexbot",
		"semrushbot", "ahrefsbot", "mj12bot", "dotbot", "bytespider", "gptbot",
		"claudebot", "applebot", "facebookexternalhit", "twitterbot", "headlesschrome", "lighthouse",
	} {
		if strings.Contains(ua, m) {
			return true
		}
	}
	return false
}

func isPublicIP(ip net.IP) bool {
	if ip == nil || ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return false
	}
	return true
}

func firstHeader(r *http.Request, names ...string) string {
	for _, n := range names {
		if v := strings.TrimSpace(r.Header.Get(n)); v != "" {
			return v
		}
	}
	return ""
}

func normalizeSite(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "default"
	}
	return truncateRunes(s, 64)
}

func truncateRunes(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max])
}

func parseBool(raw string, fallback bool) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return fallback
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
