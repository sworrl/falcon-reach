// SPDX-License-Identifier: AGPL-3.0-only

package falconreach

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func mmdbWriteCtrl(buf *bytes.Buffer, typ byte, size int) {
	if typ <= 7 {
		buf.WriteByte((typ << 5) | byte(size))
	} else {
		buf.WriteByte(byte(size))
		buf.WriteByte(typ - 7)
	}
}

func mmdbEncodeStr(buf *bytes.Buffer, s string) {
	mmdbWriteCtrl(buf, 2, len(s))
	buf.WriteString(s)
}

func mmdbEncodeUint(buf *bytes.Buffer, typ byte, val uint64) {
	if val == 0 {
		mmdbWriteCtrl(buf, typ, 0)
		return
	}
	var be [8]byte
	binary.BigEndian.PutUint64(be[:], val)
	first := 0
	for first < 8 && be[first] == 0 {
		first++
	}
	mmdbWriteCtrl(buf, typ, 8-first)
	buf.Write(be[first:])
}

func mmdbEncodeGeoRecord(country, stateISO, city string) []byte {
	var out bytes.Buffer
	topLen := 1
	if stateISO != "" {
		topLen++
	}
	if city != "" {
		topLen++
	}
	mmdbWriteCtrl(&out, 7, topLen)
	mmdbEncodeStr(&out, "country")
	mmdbWriteCtrl(&out, 7, 1)
	mmdbEncodeStr(&out, "iso_code")
	mmdbEncodeStr(&out, country)

	if stateISO != "" {
		mmdbEncodeStr(&out, "subdivisions")
		mmdbWriteCtrl(&out, 11, 1)
		mmdbWriteCtrl(&out, 7, 1)
		mmdbEncodeStr(&out, "iso_code")
		mmdbEncodeStr(&out, stateISO)
	}
	if city != "" {
		mmdbEncodeStr(&out, "city")
		mmdbWriteCtrl(&out, 7, 1)
		mmdbEncodeStr(&out, "names")
		mmdbWriteCtrl(&out, 7, 1)
		mmdbEncodeStr(&out, "en")
		mmdbEncodeStr(&out, city)
	}
	return out.Bytes()
}

type mmdbTestEntry struct {
	ip    [4]byte
	cc    string
	state string
	city  string
}

type testTrieEdge struct {
	kind byte // 0=empty, 1=node, 2=data
	val  uint32
}

func buildTestMMDB(entries []mmdbTestEntry) []byte {
	var dataBuf bytes.Buffer
	nodes := [][2]testTrieEdge{{{kind: 0}, {kind: 0}}}

	for _, e := range entries {
		off := uint32(dataBuf.Len())
		dataBuf.Write(mmdbEncodeGeoRecord(e.cc, e.state, e.city))
		ipNum := binary.BigEndian.Uint32(e.ip[:])
		nodeIdx := 0
		for bitIdx := 0; bitIdx < 32; bitIdx++ {
			bit := int((ipNum >> (31 - bitIdx)) & 1)
			if bitIdx == 31 {
				nodes[nodeIdx][bit] = testTrieEdge{kind: 2, val: off}
			} else {
				edge := nodes[nodeIdx][bit]
				if edge.kind == 1 {
					nodeIdx = int(edge.val)
				} else {
					next := len(nodes)
					nodes = append(nodes, [2]testTrieEdge{})
					nodes[nodeIdx][bit] = testTrieEdge{kind: 1, val: uint32(next)}
					nodeIdx = next
				}
			}
		}
	}

	nodeCount := uint32(len(nodes))
	var out bytes.Buffer
	for _, n := range nodes {
		for _, edge := range n {
			var v uint32
			switch edge.kind {
			case 0:
				v = nodeCount
			case 1:
				v = edge.val
			case 2:
				v = nodeCount + 16 + edge.val
			}
			out.WriteByte(byte((v >> 16) & 0xff))
			out.WriteByte(byte((v >> 8) & 0xff))
			out.WriteByte(byte(v & 0xff))
		}
	}
	out.Write(make([]byte, 16))
	out.Write(dataBuf.Bytes())
	out.WriteString("\xab\xcd\xefMaxMind.com")

	mmdbWriteCtrl(&out, 7, 9)
	mmdbEncodeStr(&out, "binary_format_major_version")
	mmdbEncodeUint(&out, 5, 2)
	mmdbEncodeStr(&out, "binary_format_minor_version")
	mmdbEncodeUint(&out, 5, 0)
	mmdbEncodeStr(&out, "build_epoch")
	mmdbEncodeUint(&out, 9, 1780000000)
	mmdbEncodeStr(&out, "database_type")
	mmdbEncodeStr(&out, "FalconReach-Test-City")
	mmdbEncodeStr(&out, "description")
	mmdbWriteCtrl(&out, 7, 1)
	mmdbEncodeStr(&out, "en")
	mmdbEncodeStr(&out, "FalconReach Test DB")
	mmdbEncodeStr(&out, "ip_version")
	mmdbEncodeUint(&out, 5, 4)
	mmdbEncodeStr(&out, "languages")
	mmdbWriteCtrl(&out, 11, 1)
	mmdbEncodeStr(&out, "en")
	mmdbEncodeStr(&out, "node_count")
	mmdbEncodeUint(&out, 6, uint64(nodeCount))
	mmdbEncodeStr(&out, "record_size")
	mmdbEncodeUint(&out, 5, 24)
	return out.Bytes()
}

func gzipTestBytes(raw []byte) []byte {
	var b bytes.Buffer
	gz := gzip.NewWriter(&b)
	_, _ = gz.Write(raw)
	_ = gz.Close()
	return b.Bytes()
}

func tarGzTestBytes(filename string, raw []byte) []byte {
	var tb bytes.Buffer
	tw := tar.NewWriter(&tb)
	_ = tw.WriteHeader(&tar.Header{Name: filename, Mode: 0o644, Size: int64(len(raw))})
	_, _ = tw.Write(raw)
	_ = tw.Close()
	return gzipTestBytes(tb.Bytes())
}

func TestCIDRProxyPresetsAndCanonicalization(t *testing.T) {
	proxies := ParseTrustedProxies([]string{"private", "cloudflare"})
	mapped, _ := netip.ParseAddr("::ffff:127.0.0.1")
	if !proxies.Contains(mapped) {
		t.Fatal("expected ::ffff:127.0.0.1 to match private preset")
	}
	docker, _ := netip.ParseAddr("172.18.0.5")
	cf, _ := netip.ParseAddr("104.16.12.5")
	pub, _ := netip.ParseAddr("8.8.8.8")
	if !proxies.Contains(docker) || !proxies.Contains(cf) || proxies.Contains(pub) {
		t.Fatal("unexpected CIDR proxy preset matches")
	}
}

func TestSelfUpdatingMMDBTorProxyPrivateSkipAndBackfill(t *testing.T) {
	mmdbRaw := buildTestMMDB([]mmdbTestEntry{
		{ip: [4]byte{8, 8, 8, 8}, cc: "US", state: "CA", city: "Mountain View"},
		{ip: [4]byte{9, 9, 9, 9}, cc: "US", state: "VA", city: "Reston"},
		{ip: [4]byte{1, 1, 1, 1}, cc: "AU", city: "Sydney"},
	})
	gzPayload := gzipTestBytes(mmdbRaw)
	tarGzPayload := tarGzTestBytes("FalconReach/GeoLite2-City.mmdb", mmdbRaw)

	var corrupt atomic.Bool
	corrupt.Store(true)
	var useTar atomic.Bool
	var etagHits atomic.Int32

	upSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/db.mmdb.gz":
			if corrupt.Load() {
				_, _ = w.Write([]byte("corrupt-data"))
				return
			}
			tag := `"gz-v1"`
			body := gzPayload
			if useTar.Load() {
				tag = `"tar-v2"`
				body = tarGzPayload
			}
			if r.Header.Get("If-None-Match") == tag {
				etagHits.Add(1)
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("ETag", tag)
			_, _ = w.Write(body)
		case "/tor-exits.txt":
			_, _ = w.Write([]byte("# Tor exits\n198.18.0.1\n185.220.101.4\n"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upSrv.Close()

	tmp := t.TempDir()
	cfg := DefaultConfig()
	cfg.DBPath = filepath.Join(tmp, "reach.sqlite")
	cfg.RuntimeDir = filepath.Join(tmp, "runtime")
	cfg.HashSalt = "geo-test-salt"
	cfg.GeoIPFallback = "mmdb"
	cfg.GeoIPMMDBURL = upSrv.URL + "/db.mmdb.gz"
	cfg.GeoIPTorURL = upSrv.URL + "/tor-exits.txt"
	cfg.CacheTTLSecs = 0
	cfg.AdminToken = "geo-admin-tok"

	srv, err := NewServer(cfg)
	if err != nil {
		t.Fatalf("NewServer failed: %v", err)
	}
	defer srv.Close()
	h := srv.Handler()

	if _, err := srv.GeoIP().UpdateNow(context.Background(), true); err == nil {
		t.Fatal("expected corrupt MMDB to be rejected")
	}
	torIP, _ := netip.ParseAddr("185.220.101.4")
	if !srv.GeoIP().IsTorExit(torIP) {
		t.Fatal("expected Tor exit list to load even when MMDB rejected")
	}

	corrupt.Store(false)
	updReq := httptest.NewRequest(http.MethodPost, "/api/falcon-reach/geoip/update", nil)
	updReq.Header.Set("Authorization", "Bearer geo-admin-tok")
	updRec := httptest.NewRecorder()
	h.ServeHTTP(updRec, updReq)
	if updRec.Code != http.StatusOK || !srv.GeoIP().HasMMDB() {
		t.Fatalf("geoip update failed (%d): %s", updRec.Code, updRec.Body.String())
	}

	useTar.Store(true)
	if _, err := srv.GeoIP().UpdateMMDB(context.Background(), true); err != nil {
		t.Fatalf("tar.gz unpack failed: %v", err)
	}
	st304, err := srv.GeoIP().UpdateMMDB(context.Background(), false)
	if err != nil || st304.LastStatus != "up_to_date" || etagHits.Load() != 1 {
		t.Fatalf("expected ETag 304 on repeat MMDB check, got st=%+v err=%v", st304, err)
	}

	// Visit from ::ffff:8.8.8.8 behind Docker proxy without CF headers
	r1 := httptest.NewRequest(http.MethodPost, "/api/visit?site=geo", nil)
	r1.RemoteAddr = "172.18.0.2:41234"
	r1.Header.Set("X-Forwarded-For", "::ffff:8.8.8.8, 172.18.0.2")
	rec1 := httptest.NewRecorder()
	h.ServeHTTP(rec1, r1)
	if rec1.Code != http.StatusOK {
		t.Fatalf("mmdb visit failed: %d", rec1.Code)
	}

	// Visit from RFC 7239 Forwarded 9.9.9.9 -> US/VA
	r2 := httptest.NewRequest(http.MethodPost, "/api/visit?site=geo", nil)
	r2.RemoteAddr = "127.0.0.1:41234"
	r2.Header.Set("Forwarded", `for="[9.9.9.9]:54321";proto=https`)
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, r2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("forwarded visit failed: %d", rec2.Code)
	}

	// Visit from Tor exit IP without CF-IPCountry -> T1
	rTor := httptest.NewRequest(http.MethodPost, "/api/visit?site=geo", nil)
	rTor.RemoteAddr = "127.0.0.1:41234"
	rTor.Header.Set("X-Real-IP", "185.220.101.4")
	recTor := httptest.NewRecorder()
	h.ServeHTTP(recTor, rTor)
	if recTor.Code != http.StatusOK {
		t.Fatalf("tor visit failed: %d", recTor.Code)
	}

	// Private IP without geo headers ignored cleanly
	rPriv := httptest.NewRequest(http.MethodPost, "/api/visit?site=geo", nil)
	rPriv.RemoteAddr = "[::ffff:127.0.0.1]:4444"
	recPriv := httptest.NewRecorder()
	h.ServeHTTP(recPriv, rPriv)
	if !strings.Contains(recPriv.Body.String(), `"private_ip"`) {
		t.Fatalf("expected private_ip skip, got: %s", recPriv.Body.String())
	}

	// curl probe ignored
	rCurl := httptest.NewRequest(http.MethodPost, "/api/visit?site=geo", nil)
	rCurl.RemoteAddr = "127.0.0.1:4444"
	rCurl.Header.Set("User-Agent", "curl/8.5.0")
	rCurl.Header.Set("CF-Connecting-IP", "1.1.1.1")
	recCurl := httptest.NewRecorder()
	h.ServeHTTP(recCurl, rCurl)
	if !strings.Contains(recCurl.Body.String(), `"bot_or_prefetch"`) {
		t.Fatalf("expected bot skip for curl, got: %s", recCurl.Body.String())
	}

	// Backfill historical ?? matching resolved uid + prune remaining ??
	_ = srv.InsertVisit(context.Background(), VisitRecord{TS: 1780000001, Day: "2026-05-27", Site: "geo", Country: "??", UID: "abcd1234abcd1234"})
	_ = srv.InsertVisit(context.Background(), VisitRecord{TS: 1780000002, Day: "2026-05-27", Site: "geo", Country: "US", Region: "CA", City: "Mountain View", UID: "abcd1234abcd1234"})
	_ = srv.InsertVisit(context.Background(), VisitRecord{TS: 1780000003, Day: "2026-05-27", Site: "geo", Country: "??", UID: "orphan0000111122"})

	bfReq := httptest.NewRequest(http.MethodPost, "/api/falcon-reach/backfill-unknowns", strings.NewReader(`{"site":"geo","pruneRemaining":true}`))
	bfReq.Header.Set("Authorization", "Bearer geo-admin-tok")
	bfRec := httptest.NewRecorder()
	h.ServeHTTP(bfRec, bfReq)
	var bfOut BackfillReport
	_ = json.Unmarshal(bfRec.Body.Bytes(), &bfOut)
	if bfRec.Code != http.StatusOK || bfOut.Backfilled != 1 || bfOut.Pruned != 1 || bfOut.RemainingUnknowns != 0 {
		t.Fatalf("unexpected backfill output (%d): %s", bfRec.Code, bfRec.Body.String())
	}

	// Final ledger shows 0 unknowns and US + T1
	ledRec := httptest.NewRecorder()
	h.ServeHTTP(ledRec, httptest.NewRequest(http.MethodGet, "/api/visitors?site=geo", nil))
	var ledger VisitorLedgerResponse
	_ = json.Unmarshal(ledRec.Body.Bytes(), &ledger)
	if ledger.UnknownViews != 0 || len(ledger.Countries) < 2 || ledger.Countries[0].C != "US" || ledger.Countries[1].C != "T1" {
		t.Fatalf("unexpected ledger: %+v", ledger)
	}
}
