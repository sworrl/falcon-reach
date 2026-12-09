// SPDX-License-Identifier: AGPL-3.0-only

package falconreach

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestEvaluateUpdateDecisionModesAndMaintenance(t *testing.T) {
	p := DefaultUpdatePolicy()
	p.Mode = "auto-minor"
	patchRemote := RuntimeManifest{Version: "1.1.1", CommitSHA: "bbbb1111cccc2222"}
	majorRemote := RuntimeManifest{Version: "2.0.0", CommitSHA: "dddd3333eeee4444"}

	dPatch := EvaluateUpdateDecision(p, "1.1.0", "aaaa000011112222", patchRemote, "v1.1.1", time.Now())
	if !dPatch.ShouldApply {
		t.Fatalf("expected auto-minor to apply patch, got: %+v", dPatch)
	}
	dMajor := EvaluateUpdateDecision(p, "1.1.0", "aaaa000011112222", majorRemote, "v2.0.0", time.Now())
	if dMajor.ShouldApply || !dMajor.HasUpdate {
		t.Fatalf("expected auto-minor to defer major, got: %+v", dMajor)
	}

	p.MaintenanceWindow = MaintenanceWindow{
		Enabled:      true,
		StartHourUTC: 2,
		EndHourUTC:   5,
		DaysOfWeek:   []int{0, 1, 2, 3, 4, 5, 6},
	}
	outside := time.Date(2026, 12, 8, 15, 0, 0, 0, time.UTC)
	if IsWithinMaintenanceWindow(p.MaintenanceWindow, outside) {
		t.Fatal("expected 15:00 UTC outside 02-05 window")
	}
	dDeferred := EvaluateUpdateDecision(p, "1.1.0", "aaaa000011112222", patchRemote, "v1.1.1", outside)
	if dDeferred.ShouldApply || !dDeferred.HasUpdate {
		t.Fatalf("expected deferred update outside window, got: %+v", dDeferred)
	}
}

func TestPullVerifyInstallRollbackAndHTTP(t *testing.T) {
	jsV1 := []byte(strings.Repeat("console.log('frx-v1');", 10))
	cssV1 := []byte(strings.Repeat(".frx-chip{color:#fff;}", 4))
	jsV2 := []byte(strings.Repeat("console.log('frx-v2');", 10))
	cssV2 := []byte(strings.Repeat(".frx-chip{color:#0ff;}", 4))

	activeTag := 1
	tamperSHA := false

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/sworrl/falcon-reach/releases/tags/latest-runtime":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(ghRelease{
				TagName: "latest-runtime",
				Assets: []ghReleaseAsset{
					{Name: "manifest.json", URL: srv.URL + "/assets/manifest.json"},
					{Name: "falcon-reach-runtime.js", URL: srv.URL + "/assets/falcon-reach-runtime.js"},
					{Name: "falcon-reach-runtime.css", URL: srv.URL + "/assets/falcon-reach-runtime.css"},
				},
			})
		case "/assets/manifest.json":
			var m RuntimeManifest
			if activeTag == 1 {
				m.Version = "1.1.0"
				m.CommitSHA = "aaaa1111bbbb2222cccc3333"
				m.ShortSHA = "aaaa1111"
				m.SHA256.JS = sha256HexBytes(jsV1)
				m.SHA256.CSS = sha256HexBytes(cssV1)
			} else {
				m.Version = "1.2.0"
				m.CommitSHA = "dddd4444eeee5555ffff6666"
				m.ShortSHA = "dddd4444"
				m.SHA256.JS = sha256HexBytes(jsV2)
				m.SHA256.CSS = sha256HexBytes(cssV2)
			}
			if tamperSHA {
				m.SHA256.JS = strings.Repeat("0", 64)
			}
			_ = json.NewEncoder(w).Encode(m)
		case "/assets/falcon-reach-runtime.js":
			if activeTag == 1 {
				_, _ = w.Write(jsV1)
			} else {
				_, _ = w.Write(jsV2)
			}
		case "/assets/falcon-reach-runtime.css":
			if activeTag == 1 {
				_, _ = w.Write(cssV1)
			} else {
				_, _ = w.Write(cssV2)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	tmp := t.TempDir()
	cfg := DefaultConfig()
	cfg.DBPath = filepath.Join(tmp, "reach.sqlite")
	cfg.RuntimeDir = filepath.Join(tmp, "runtime")
	cfg.GitHubAPIBase = srv.URL
	cfg.WebhookSecret = "test-secret-123"
	cfg.AdminToken = "admin-tok"
	appSrv, err := NewServer(cfg)
	if err != nil {
		t.Fatalf("NewServer failed: %v", err)
	}
	defer appSrv.Close()
	u := appSrv.Updater()

	tamperSHA = true
	if _, err := u.CheckOrApply(context.Background(), "manual", true, ""); err == nil {
		t.Fatal("expected SHA-256 mismatch error")
	}
	tamperSHA = false

	body := []byte(`{"action":"completed","workflow_run":{"conclusion":"success"}}`)
	mac := hmac.New(sha256.New, []byte("test-secret-123"))
	mac.Write(body)
	sig := "sha256=" + hex.EncodeToString(mac.Sum(nil))

	handler := appSrv.Handler()

	whReq := httptest.NewRequest(http.MethodPost, "/webhooks/falcon-reach", bytes.NewReader(body))
	whReq.Header.Set("X-GitHub-Event", "workflow_run")
	whReq.Header.Set("X-Hub-Signature-256", sig)
	whRec := httptest.NewRecorder()
	handler.ServeHTTP(whRec, whReq)
	if whRec.Code != http.StatusOK {
		t.Fatalf("webhook failed (%d): %s", whRec.Code, whRec.Body.String())
	}

	activeTag = 2
	if _, err := u.CheckOrApply(context.Background(), "poll", false, ""); err != nil {
		t.Fatalf("v2 install failed: %v", err)
	}
	if st := u.Status(); st.ActiveVersion != "1.2.0" || st.PreviousVersion != "1.1.0" {
		t.Fatalf("unexpected state after v2 install: %+v", st)
	}

	mRec := httptest.NewRecorder()
	handler.ServeHTTP(mRec, httptest.NewRequest(http.MethodGet, "/falcon-reach-runtime/manifest.json", nil))
	if mRec.Code != http.StatusOK || !strings.Contains(mRec.Body.String(), `"1.2.0"`) {
		t.Fatalf("unexpected manifest response: %s", mRec.Body.String())
	}

	rbReq := httptest.NewRequest(http.MethodPost, "/api/falcon-reach/rollback", nil)
	rbReq.Header.Set("Authorization", "Bearer admin-tok")
	rbRec := httptest.NewRecorder()
	handler.ServeHTTP(rbRec, rbReq)
	if rbRec.Code != http.StatusOK {
		t.Fatalf("rollback failed (%d): %s", rbRec.Code, rbRec.Body.String())
	}
	if st := u.Status(); st.ActiveVersion != "1.1.0" {
		t.Fatalf("expected rollback to 1.1.0, got %s", st.ActiveVersion)
	}
}

func TestHardenedChecksEtagQuarantineAndPolicyFileReload(t *testing.T) {
	jsV1 := []byte(strings.Repeat("console.log('frx-go-v1');", 10))
	cssV1 := []byte(strings.Repeat(".frx-chip{color:#fff;}", 4))
	jsV2 := []byte(strings.Repeat("console.log('frx-go-v2');", 10))
	cssV2 := []byte(strings.Repeat(".frx-chip{color:#0ff;}", 4))

	activeTag := 1
	omitChecksum := false
	sawETag := false

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/sworrl/falcon-reach/releases/tags/latest-runtime":
			etag := `"etag-v1"`
			if activeTag == 2 {
				etag = `"etag-v2"`
			}
			if r.Header.Get("If-None-Match") == etag {
				sawETag = true
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("ETag", etag)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(ghRelease{
				TagName: "latest-runtime",
				Assets: []ghReleaseAsset{
					{Name: "manifest.json", URL: srv.URL + "/assets/manifest.json"},
					{Name: "falcon-reach-runtime.js", URL: srv.URL + "/assets/falcon-reach-runtime.js"},
					{Name: "falcon-reach-runtime.css", URL: srv.URL + "/assets/falcon-reach-runtime.css"},
				},
			})
		case "/assets/manifest.json":
			var m RuntimeManifest
			if activeTag == 1 {
				m.Version = "1.1.0"
				m.CommitSHA = "1111222233334444aaaa5555"
				m.ShortSHA = "11112222"
				m.SHA256.JS = sha256HexBytes(jsV1)
				m.SHA256.CSS = sha256HexBytes(cssV1)
			} else {
				m.Version = "1.2.0"
				m.CommitSHA = "6666777788889999bbbb0000"
				m.ShortSHA = "66667777"
				if !omitChecksum {
					m.SHA256.JS = sha256HexBytes(jsV2)
					m.SHA256.CSS = sha256HexBytes(cssV2)
				}
			}
			_ = json.NewEncoder(w).Encode(m)
		case "/assets/falcon-reach-runtime.js":
			if activeTag == 1 {
				_, _ = w.Write(jsV1)
			} else {
				_, _ = w.Write(jsV2)
			}
		case "/assets/falcon-reach-runtime.css":
			if activeTag == 1 {
				_, _ = w.Write(cssV1)
			} else {
				_, _ = w.Write(cssV2)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	tmpDir := t.TempDir()
	policyPath := filepath.Join(tmpDir, "policy.json")
	_ = os.WriteFile(policyPath, []byte(`{"enabled":true,"mode":"auto-latest","trigger":"both","channel":"main","branch":"main","pollIntervalMinutes":15,"requireVerifiedChecksum":true,"autoRollback":true,"unknownDisplay":"footnote","repo":"sworrl/falcon-reach"}`), 0o644)

	u, err := NewRuntimeUpdater(UpdaterConfig{
		DataDir:          filepath.Join(tmpDir, "data"),
		GitHubAPIBase:    srv.URL,
		PolicyFilePath:   policyPath,
		FailureThreshold: 2,
	})
	if err != nil {
		t.Fatalf("NewRuntimeUpdater failed: %v", err)
	}
	if u.Status().Policy.UnknownDisplay != "footnote" {
		t.Fatalf("expected policy file sync on startup, got %s", u.Status().Policy.UnknownDisplay)
	}

	if _, err := u.CheckOrApply(context.Background(), "poll", false, ""); err != nil {
		t.Fatalf("v1 install failed: %v", err)
	}
	res304, err := u.CheckOrApply(context.Background(), "poll", false, "")
	if err != nil || !sawETag || res304["applied"] != false {
		t.Fatalf("expected ETag 304 short-circuit, got res=%v err=%v sawETag=%v", res304, err, sawETag)
	}

	activeTag = 2
	omitChecksum = true
	if _, err := u.CheckOrApply(context.Background(), "manual", true, ""); err == nil {
		t.Fatal("expected fail-closed error when manifest checksums are missing")
	}
	omitChecksum = false

	if _, err := u.CheckOrApply(context.Background(), "poll", false, ""); err != nil {
		t.Fatalf("v2 install failed: %v", err)
	}
	mux := http.NewServeMux()
	u.RegisterRoutes(mux, "tok")

	mRec := httptest.NewRecorder()
	mux.ServeHTTP(mRec, httptest.NewRequest(http.MethodGet, "/falcon-reach-runtime/manifest.json", nil))
	if !strings.Contains(mRec.Body.String(), `"assets"`) || !strings.Contains(mRec.Body.String(), `"sha256"`) {
		t.Fatalf("expected unified manifest schema with assets and sha256, got: %s", mRec.Body.String())
	}

	for _, ip := range []string{"10.0.0.1", "10.0.0.2"} {
		req := httptest.NewRequest(http.MethodPost, "/falcon-reach-runtime/report-failure", strings.NewReader(`{"commitSha":"6666777788889999bbbb0000","reason":"smoke fail"}`))
		req.Header.Set("X-Forwarded-For", ip)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("report-failure returned %d", rec.Code)
		}
	}

	st := u.Status()
	if st.ActiveVersion != "1.1.0" || !containsSHA(st.QuarantinedSHAs, "6666777788889999bbbb0000") {
		t.Fatalf("expected auto-rollback to 1.1.0 and quarantine of v2, got: %+v", st)
	}

	res304Again, err := u.CheckOrApply(context.Background(), "poll", false, "")
	if err != nil || res304Again["applied"] != false {
		t.Fatalf("expected non-apply on quarantined ETag 304, got: %v err=%v", res304Again, err)
	}
	restarted, err := NewRuntimeUpdater(UpdaterConfig{
		DataDir:        filepath.Join(tmpDir, "data"),
		GitHubAPIBase:  srv.URL,
		PolicyFilePath: policyPath,
	})
	if err != nil {
		t.Fatalf("restart NewRuntimeUpdater failed: %v", err)
	}
	resSkip, err := restarted.CheckOrApply(context.Background(), "poll", false, "")
	if err != nil || resSkip["applied"] != false || !strings.Contains(resSkip["reason"].(string), "quarantined") {
		t.Fatalf("expected quarantined SHA to be skipped after restart, got: %v err=%v", resSkip, err)
	}
}
