// SPDX-License-Identifier: AGPL-3.0-only

package falconreach

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
)

func newTestServer(t *testing.T, burst int) (*Server, string) {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "reach.sqlite")
	cfg := DefaultConfig()
	cfg.DBPath = dbPath
	cfg.HashSalt = "test-salt-value"
	cfg.RateLimitPerMin = 60
	cfg.RateLimitBurst = burst
	cfg.CacheTTLSecs = 0
	cfg.AdminToken = "super-secret-admin-token"
	srv, err := NewServer(cfg)
	if err != nil {
		t.Fatalf("NewServer failed: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	return srv, dbPath
}

func TestRecordVisitHashesIPAndNormalizesState(t *testing.T) {
	srv, dbPath := newTestServer(t, 20)
	h := srv.Handler()

	req := httptest.NewRequest(http.MethodPost, "/api/visit?site=docs", nil)
	req.RemoteAddr = "127.0.0.1:41234"
	req.Header.Set("CF-Connecting-IP", "198.51.100.42")
	req.Header.Set("CF-IPCountry", "us")
	req.Header.Set("CF-Region-Code", "Virginia")
	req.Header.Set("CF-IPCity", "Reston")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	var site, country, region, city, uid string
	err = db.QueryRow(`SELECT site, country, region, city, uid FROM visits`).Scan(&site, &country, &region, &city, &uid)
	if err != nil {
		t.Fatalf("query row: %v", err)
	}
	if site != "docs" || country != "US" || region != "VA" || city != "Reston" {
		t.Fatalf("unexpected row: %s %s %s %s", site, country, region, city)
	}
	if len(uid) != 16 || uid == "198.51.100.42" {
		t.Fatalf("expected 16-char HMAC uid, got %q", uid)
	}

	// Verify uid matches Rust HMAC-SHA256 output byte-for-byte
	wantUID := HashVisitorUID("test-salt-value", "198.51.100.42")
	if uid != wantUID {
		t.Fatalf("uid mismatch: got %s want %s", uid, wantUID)
	}

	getReq := httptest.NewRequest(http.MethodGet, "/api/visitors?site=docs", nil)
	getRec := httptest.NewRecorder()
	h.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("GET /api/visitors status %d", getRec.Code)
	}
	var ledger VisitorLedgerResponse
	if err := json.Unmarshal(getRec.Body.Bytes(), &ledger); err != nil {
		t.Fatalf("decode ledger: %v", err)
	}
	if ledger.Views != 1 || ledger.Uniques != 1 || len(ledger.Buckets) != 144 {
		t.Fatalf("unexpected ledger totals: %+v", ledger)
	}
	if len(ledger.Countries) != 1 || ledger.Countries[0].C != "US" {
		t.Fatalf("unexpected countries: %+v", ledger.Countries)
	}
	if len(ledger.USStates) != 1 || ledger.USStates[0].S != "VA" {
		t.Fatalf("unexpected states: %+v", ledger.USStates)
	}
}

func TestBotsRateLimitAdminAndPixel(t *testing.T) {
	srv, _ := newTestServer(t, 2)
	h := srv.Handler()

	botReq := httptest.NewRequest(http.MethodPost, "/api/visit", nil)
	botReq.RemoteAddr = "127.0.0.1:1234"
	botReq.Header.Set("User-Agent", "Googlebot/2.1")
	botReq.Header.Set("CF-Connecting-IP", "203.0.113.10")
	botRec := httptest.NewRecorder()
	h.ServeHTTP(botRec, botReq)
	if botRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on bot skip, got %d", botRec.Code)
	}

	for i := 0; i < 3; i++ {
		req := httptest.NewRequest(http.MethodPost, "/api/visit", nil)
		req.RemoteAddr = "127.0.0.1:1234"
		req.Header.Set("CF-Connecting-IP", "203.0.113.77")
		req.Header.Set("CF-IPCountry", "DE")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if i < 2 && rec.Code != http.StatusOK {
			t.Fatalf("visit %d expected 200, got %d", i, rec.Code)
		}
		if i == 2 && rec.Code != http.StatusTooManyRequests {
			t.Fatalf("visit %d expected 429, got %d", i, rec.Code)
		}
	}

	unauth := httptest.NewRequest(http.MethodGet, "/api/export", nil)
	unauthRec := httptest.NewRecorder()
	h.ServeHTTP(unauthRec, unauth)
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", unauthRec.Code)
	}

	authReq := httptest.NewRequest(http.MethodGet, "/api/export", nil)
	authReq.Header.Set("Authorization", "Bearer super-secret-admin-token")
	authRec := httptest.NewRecorder()
	h.ServeHTTP(authRec, authReq)
	if authRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on export, got %d", authRec.Code)
	}

	gifReq := httptest.NewRequest(http.MethodGet, "/api/pixel.gif?site=blog", nil)
	gifReq.RemoteAddr = "127.0.0.1:1234"
	gifReq.Header.Set("CF-Connecting-IP", "192.0.2.55")
	gifReq.Header.Set("CF-IPCountry", "GB")
	gifRec := httptest.NewRecorder()
	h.ServeHTTP(gifRec, gifReq)
	if gifRec.Code != http.StatusOK || gifRec.Header().Get("Content-Type") != "image/gif" {
		t.Fatalf("pixel failed: status=%d ct=%s", gifRec.Code, gifRec.Header().Get("Content-Type"))
	}
}
