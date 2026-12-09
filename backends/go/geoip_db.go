// SPDX-License-Identifier: AGPL-3.0-only

package falconreach

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/oschwald/maxminddb-golang"
)

const (
	defaultDBIPJsdelivrURL    = "https://cdn.jsdelivr.net/npm/dbip-city-lite/dbip-city-lite.mmdb.gz"
	defaultGeoLiteP3terxURL   = "https://github.com/P3TERX/GeoLite.mmdb/releases/latest/download/GeoLite2-City.mmdb"
	defaultGeoLiteJsdelivrURL = "https://cdn.jsdelivr.net/npm/geolite2-city/GeoLite2-City.mmdb.gz"
	defaultTorExitURL         = "https://check.torproject.org/torbulkexitlist"
	backupTorExitURL          = "https://www.dan.me.uk/torlist/?exit"
)

var privateCIDRList = []string{
	"127.0.0.0/8",
	"::1/128",
	"10.0.0.0/8",
	"172.16.0.0/12",
	"192.168.0.0/16",
	"100.64.0.0/10",
	"169.254.0.0/16",
	"fc00::/7",
	"fe80::/10",
}

var cloudflareCIDRList = []string{
	"173.245.48.0/20",
	"103.21.244.0/22",
	"103.22.200.0/22",
	"103.31.4.0/22",
	"141.101.64.0/18",
	"108.162.192.0/18",
	"190.93.240.0/20",
	"188.114.96.0/20",
	"197.234.240.0/22",
	"198.41.128.0/17",
	"162.158.0.0/15",
	"104.16.0.0/13",
	"104.24.0.0/14",
	"172.64.0.0/13",
	"131.0.72.0/22",
	"2400:cb00::/32",
	"2606:4700::/32",
	"2803:f800::/32",
	"2405:b500::/32",
	"2405:8100::/32",
	"2a06:98c0::/29",
	"2c0f:f248::/32",
}

type TrustedProxies struct {
	prefixes []netip.Prefix
}

func CanonicalizeAddr(addr netip.Addr) netip.Addr {
	return addr.Unmap()
}

func CanonicalizeIPStr(raw string) (netip.Addr, bool) {
	cleaned := stripIPPort(raw)
	addr, err := netip.ParseAddr(cleaned)
	if err != nil {
		return netip.Addr{}, false
	}
	return addr.Unmap(), true
}

func ParseTrustedProxies(entries []string) TrustedProxies {
	var prefixes []netip.Prefix
	addRule := func(token string) {
		token = strings.TrimSpace(token)
		if token == "" {
			return
		}
		if strings.Contains(token, "/") {
			if p, err := netip.ParsePrefix(token); err == nil {
				prefixes = append(prefixes, netip.PrefixFrom(p.Addr().Unmap(), p.Bits()))
			}
			return
		}
		if addr, err := netip.ParseAddr(token); err == nil {
			u := addr.Unmap()
			bits := 32
			if u.Is6() {
				bits = 128
			}
			prefixes = append(prefixes, netip.PrefixFrom(u, bits))
		}
	}

	for _, item := range entries {
		for _, tok := range strings.Split(item, ",") {
			tok = strings.TrimSpace(tok)
			if tok == "" {
				continue
			}
			switch strings.ToLower(tok) {
			case "private", "local":
				for _, c := range privateCIDRList {
					addRule(c)
				}
			case "cloudflare", "cf":
				for _, c := range cloudflareCIDRList {
					addRule(c)
				}
			default:
				addRule(tok)
			}
		}
	}
	return TrustedProxies{prefixes: prefixes}
}

func (tp TrustedProxies) Contains(addr netip.Addr) bool {
	u := addr.Unmap()
	for _, p := range tp.prefixes {
		if p.Contains(u) {
			return true
		}
	}
	return false
}

type GeoIpDbConfig struct {
	DataDir           string
	ExplicitMMDB      string
	AutoUpdate        bool
	UpdateHours       int
	MMDBURL           string
	MaxMindLicenseKey string
	MaxMindEditionID  string
	TorListEnabled    bool
	TorListURL        string
	FallbackMode      string
	HTTPClient        *http.Client
}

type GeoIpDbState struct {
	Loaded          bool   `json:"loaded"`
	OperatorManaged bool   `json:"operatorManaged"`
	MMDBPath        string `json:"mmdbPath"`
	SourceURL       string `json:"sourceUrl"`
	SHA256          string `json:"sha256"`
	SizeBytes       uint64 `json:"sizeBytes"`
	UpdatedAt       int64  `json:"updatedAt"`
	LastCheckAt     int64  `json:"lastCheckAt"`
	LastStatus      string `json:"lastStatus"`
	LastError       string `json:"lastError"`
	ETag            string `json:"etag"`
	LastModified    string `json:"lastModified"`
	AutoUpdate      bool   `json:"autoUpdate"`
	UpdateHours     int    `json:"updateHours"`
	FallbackMode    string `json:"fallbackMode"`
	TorExitCount    int    `json:"torExitCount"`
	TorUpdatedAt    int64  `json:"torUpdatedAt"`
}

type GeoDiagnosticsSnapshot struct {
	ResolvedEdge           uint64 `json:"resolvedEdge"`
	ResolvedMMDB           uint64 `json:"resolvedMmdb"`
	ResolvedTorList        uint64 `json:"resolvedTorList"`
	ResolvedIpApi          uint64 `json:"resolvedIpapi"`
	ResolvedSecondary      uint64 `json:"resolvedSecondary"`
	ResolvedUidReuse       uint64 `json:"resolvedUidReuse"`
	UnknownPrivateIP       uint64 `json:"unknownPrivateIp"`
	UnknownUntrustedProxy  uint64 `json:"unknownUntrustedProxy"`
	UnknownRateLimited     uint64 `json:"unknownRateLimited"`
	UnknownLookupMiss      uint64 `json:"unknownLookupMiss"`
}

const (
	srcEdge           = "edge"
	srcMMDB           = "mmdb"
	srcTorList        = "tor_list"
	srcIpApi          = "ipapi"
	srcSecondary      = "secondary"
	srcUidReuse       = "uid_reuse"
	srcPrivateIP      = "private_ip"
	srcUntrustedProxy = "untrusted_proxy"
	srcRateLimited    = "rate_limited"
	srcLookupMiss     = "lookup_miss"
)

type GeoIpDbManager struct {
	dataDir         string
	mmdbPath        string
	statePath       string
	torPath         string
	operatorManaged bool
	cfg             GeoIpDbConfig
	client          *http.Client

	readerMu sync.RWMutex
	reader   *maxminddb.Reader

	torMu    sync.RWMutex
	torExits map[netip.Addr]struct{}

	stateMu  sync.Mutex
	state    GeoIpDbState
	updateMu sync.Mutex

	mmdbGeneration atomic.Uint64

	resolvedEdge          atomic.Uint64
	resolvedMMDB          atomic.Uint64
	resolvedTorList       atomic.Uint64
	resolvedIpApi         atomic.Uint64
	resolvedSecondary     atomic.Uint64
	resolvedUidReuse      atomic.Uint64
	unknownPrivateIP      atomic.Uint64
	unknownUntrustedProxy atomic.Uint64
	unknownRateLimited    atomic.Uint64
	unknownLookupMiss     atomic.Uint64
}

func NewGeoIpDbManager(cfg GeoIpDbConfig) (*GeoIpDbManager, error) {
	if strings.TrimSpace(cfg.DataDir) == "" {
		cfg.DataDir = filepath.Join(os.TempDir(), "falcon-reach-geoip-default")
	}
	if err := os.MkdirAll(cfg.DataDir, 0o755); err != nil {
		return nil, fmt.Errorf("mkdir geoip dir %s: %w", cfg.DataDir, err)
	}
	if cfg.UpdateHours <= 0 {
		cfg.UpdateHours = 168
	}
	if strings.TrimSpace(cfg.MaxMindEditionID) == "" {
		cfg.MaxMindEditionID = "GeoLite2-City"
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 60 * time.Second}
	}

	defaultMMDB := filepath.Join(cfg.DataDir, "falcon-reach-geoip.mmdb")
	mmdbPath := defaultMMDB
	operatorManaged := false
	explicit := strings.TrimSpace(cfg.ExplicitMMDB)
	if explicit != "" {
		mmdbPath = explicit
		if strings.TrimSpace(cfg.MMDBURL) == "" && filepath.Clean(explicit) != filepath.Clean(defaultMMDB) {
			operatorManaged = true
		}
	}

	statePath := filepath.Join(cfg.DataDir, "geoip-state.json")
	torPath := filepath.Join(cfg.DataDir, "tor-exits.txt")

	var st GeoIpDbState
	if raw, err := os.ReadFile(statePath); err == nil {
		_ = json.Unmarshal(raw, &st)
	}
	st.OperatorManaged = operatorManaged
	st.MMDBPath = mmdbPath
	st.AutoUpdate = cfg.AutoUpdate
	st.UpdateHours = cfg.UpdateHours
	st.FallbackMode = cfg.FallbackMode

	var reader *maxminddb.Reader
	var initGen uint64
	if explicit != "" {
		rawBytes, err := os.ReadFile(mmdbPath)
		if err != nil {
			return nil, fmt.Errorf("open MMDB %s: %w", mmdbPath, err)
		}
		r, err := maxminddb.FromBytes(rawBytes)
		if err != nil {
			return nil, fmt.Errorf("parse MMDB %s: %w", mmdbPath, err)
		}
		reader = r
		initGen = 1
		st.Loaded = true
		st.SizeBytes = uint64(len(rawBytes))
		st.SHA256 = sha256HexBytes(rawBytes)
		if st.SourceURL == "" {
			st.SourceURL = "explicit"
		}
		if st.LastStatus == "" {
			st.LastStatus = "loaded"
		}
	} else if rawBytes, err := os.ReadFile(mmdbPath); err == nil {
		if r, parseErr := maxminddb.FromBytes(rawBytes); parseErr == nil {
			reader = r
			st.Loaded = true
			st.SizeBytes = uint64(len(rawBytes))
			st.SHA256 = sha256HexBytes(rawBytes)
			if st.LastStatus == "" {
				st.LastStatus = "loaded"
			}
		} else {
			st.Loaded = false
			st.LastStatus = "corrupt"
			st.LastError = "existing MMDB invalid: " + parseErr.Error()
		}
	} else {
		st.Loaded = false
		if st.LastStatus == "" {
			st.LastStatus = "uninitialized"
		}
	}

	torMap := make(map[netip.Addr]struct{})
	if cfg.TorListEnabled {
		if rawTor, err := os.ReadFile(torPath); err == nil {
			torMap = parseTorExitList(string(rawTor))
			st.TorExitCount = len(torMap)
		}
	}

	m := &GeoIpDbManager{
		dataDir:         cfg.DataDir,
		mmdbPath:        mmdbPath,
		statePath:       statePath,
		torPath:         torPath,
		operatorManaged: operatorManaged,
		cfg:             cfg,
		client:          client,
		reader:          reader,
		torExits:        torMap,
		state:           st,
	}
	m.mmdbGeneration.Store(initGen)
	return m, nil
}

func (m *GeoIpDbManager) Generation() uint64 {
	return m.mmdbGeneration.Load()
}

func (m *GeoIpDbManager) HasMMDB() bool {
	m.readerMu.RLock()
	has := m.reader != nil
	m.readerMu.RUnlock()
	return has
}

func (m *GeoIpDbManager) IsTorExit(addr netip.Addr) bool {
	if !m.cfg.TorListEnabled || !addr.IsValid() {
		return false
	}
	canon := addr.Unmap()
	m.torMu.RLock()
	_, ok := m.torExits[canon]
	m.torMu.RUnlock()
	return ok
}

func (m *GeoIpDbManager) LookupMMDB(addr netip.Addr) (country, region, city string, ok bool) {
	canon := addr.Unmap()
	netIP := net.IP(canon.AsSlice())
	if !IsPublicIP(netIP) {
		return "", "", "", false
	}
	m.readerMu.RLock()
	r := m.reader
	m.readerMu.RUnlock()
	if r == nil {
		return "", "", "", false
	}
	return lookupReaderRecord(r, netIP)
}

func (m *GeoIpDbManager) RecordResolution(src string) {
	switch src {
	case srcEdge:
		m.resolvedEdge.Add(1)
	case srcMMDB:
		m.resolvedMMDB.Add(1)
	case srcTorList:
		m.resolvedTorList.Add(1)
	case srcIpApi:
		m.resolvedIpApi.Add(1)
	case srcSecondary:
		m.resolvedSecondary.Add(1)
	case srcUidReuse:
		m.resolvedUidReuse.Add(1)
	case srcPrivateIP:
		m.unknownPrivateIP.Add(1)
	case srcUntrustedProxy:
		m.unknownUntrustedProxy.Add(1)
	case srcRateLimited:
		m.unknownRateLimited.Add(1)
	case srcLookupMiss:
		m.unknownLookupMiss.Add(1)
	}
}

func (m *GeoIpDbManager) Diagnostics() GeoDiagnosticsSnapshot {
	return GeoDiagnosticsSnapshot{
		ResolvedEdge:          m.resolvedEdge.Load(),
		ResolvedMMDB:          m.resolvedMMDB.Load(),
		ResolvedTorList:       m.resolvedTorList.Load(),
		ResolvedIpApi:         m.resolvedIpApi.Load(),
		ResolvedSecondary:     m.resolvedSecondary.Load(),
		ResolvedUidReuse:      m.resolvedUidReuse.Load(),
		UnknownPrivateIP:      m.unknownPrivateIP.Load(),
		UnknownUntrustedProxy: m.unknownUntrustedProxy.Load(),
		UnknownRateLimited:    m.unknownRateLimited.Load(),
		UnknownLookupMiss:     m.unknownLookupMiss.Load(),
	}
}

func (m *GeoIpDbManager) Status() GeoIpDbState {
	m.stateMu.Lock()
	st := m.state
	m.stateMu.Unlock()
	st.Loaded = m.HasMMDB()
	m.torMu.RLock()
	st.TorExitCount = len(m.torExits)
	m.torMu.RUnlock()
	return st
}

func (m *GeoIpDbManager) saveStateLocked() {
	b, err := json.MarshalIndent(m.state, "", "  ")
	if err != nil {
		return
	}
	tmp := m.statePath + ".tmp"
	if os.WriteFile(tmp, b, 0o640) == nil {
		_ = os.Remove(m.statePath)
		_ = os.Rename(tmp, m.statePath)
	}
}

func (m *GeoIpDbManager) upstreamMMDBURLs() []string {
	if u := strings.TrimSpace(m.cfg.MMDBURL); u != "" {
		return []string{u}
	}
	var urls []string
	if key := strings.TrimSpace(m.cfg.MaxMindLicenseKey); key != "" {
		urls = append(urls, fmt.Sprintf(
			"https://download.maxmind.com/app/geoip_download?edition_id=%s&license_key=%s&suffix=tar.gz",
			strings.TrimSpace(m.cfg.MaxMindEditionID),
			key,
		))
	}
	now := time.Now().UTC()
	curYM := fmt.Sprintf("%04d-%02d", now.Year(), int(now.Month()))
	prevY, prevM := now.Year(), int(now.Month())-1
	if prevM == 0 {
		prevY--
		prevM = 12
	}
	prevYM := fmt.Sprintf("%04d-%02d", prevY, prevM)
	urls = append(urls,
		"https://download.db-ip.com/free/dbip-city-lite-"+curYM+".mmdb.gz",
		"https://download.db-ip.com/free/dbip-city-lite-"+prevYM+".mmdb.gz",
		defaultGeoLiteP3terxURL,
		defaultDBIPJsdelivrURL,
		defaultGeoLiteJsdelivrURL,
	)
	return urls
}

func (m *GeoIpDbManager) torURLs() []string {
	if u := strings.TrimSpace(m.cfg.TorListURL); u != "" {
		return []string{u}
	}
	return []string{defaultTorExitURL, backupTorExitURL}
}

func (m *GeoIpDbManager) UpdateTorExits(ctx context.Context) (int, error) {
	if !m.cfg.TorListEnabled {
		return 0, nil
	}
	lastErr := errors.New("no Tor exit list sources")
	for _, rawURL := range m.torURLs() {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
		if err != nil {
			lastErr = err
			continue
		}
		req.Header.Set("User-Agent", "falcontechnix-falcon-reach-geoip")
		resp, err := m.client.Do(req)
		if err != nil {
			lastErr = fmt.Errorf("%s: %w", rawURL, err)
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
		_ = resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			lastErr = fmt.Errorf("%s: HTTP %d", rawURL, resp.StatusCode)
			continue
		}
		if readErr != nil {
			lastErr = readErr
			continue
		}
		parsed := parseTorExitList(string(body))
		if len(parsed) == 0 {
			lastErr = fmt.Errorf("%s: parsed 0 exit IPs", rawURL)
			continue
		}
		_ = os.MkdirAll(filepath.Dir(m.torPath), 0o755)
		tmp := filepath.Join(m.dataDir, ".staging-tor-exits.txt")
		if os.WriteFile(tmp, body, 0o644) == nil {
			_ = os.Remove(m.torPath)
			_ = os.Rename(tmp, m.torPath)
		}
		m.torMu.Lock()
		m.torExits = parsed
		m.torMu.Unlock()

		now := time.Now().Unix()
		m.stateMu.Lock()
		m.state.TorExitCount = len(parsed)
		m.state.TorUpdatedAt = now
		m.saveStateLocked()
		m.stateMu.Unlock()
		return len(parsed), nil
	}
	return 0, lastErr
}

func (m *GeoIpDbManager) UpdateMMDB(ctx context.Context, force bool) (GeoIpDbState, error) {
	if m.operatorManaged {
		return m.Status(), nil
	}
	now := time.Now().Unix()
	m.stateMu.Lock()
	prevSource := m.state.SourceURL
	prevETag := m.state.ETag
	prevLM := m.state.LastModified
	m.stateMu.Unlock()
	hasMMDB := m.HasMMDB()

	lastErr := errors.New("no GeoIP upstream sources configured")
	for _, rawURL := range m.upstreamMMDBURLs() {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
		if err != nil {
			lastErr = err
			continue
		}
		req.Header.Set("User-Agent", "falcontechnix-falcon-reach-geoip")
		if !force && rawURL == prevSource && hasMMDB {
			if prevETag != "" {
				req.Header.Set("If-None-Match", prevETag)
			}
			if prevLM != "" {
				req.Header.Set("If-Modified-Since", prevLM)
			}
		}
		resp, err := m.client.Do(req)
		if err != nil {
			lastErr = fmt.Errorf("%s: %w", rawURL, err)
			continue
		}
		if resp.StatusCode == http.StatusNotModified {
			_ = resp.Body.Close()
			m.stateMu.Lock()
			m.state.LastCheckAt = now
			m.state.LastStatus = "up_to_date"
			m.state.LastError = ""
			m.saveStateLocked()
			st := m.state
			m.stateMu.Unlock()
			return st, nil
		}
		nextETag := strings.TrimSpace(resp.Header.Get("ETag"))
		nextLM := strings.TrimSpace(resp.Header.Get("Last-Modified"))
		raw, readErr := io.ReadAll(io.LimitReader(resp.Body, 256<<20))
		_ = resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			lastErr = fmt.Errorf("%s: HTTP %d", rawURL, resp.StatusCode)
			continue
		}
		if readErr != nil {
			lastErr = readErr
			continue
		}
		mmdbBytes, reader, decErr := decodeAndValidateMMDB(raw)
		if decErr != nil {
			lastErr = fmt.Errorf("%s: %w", rawURL, decErr)
			continue
		}
		sha := sha256HexBytes(mmdbBytes)
		size := uint64(len(mmdbBytes))
		if err := os.MkdirAll(filepath.Dir(m.mmdbPath), 0o755); err != nil {
			return GeoIpDbState{}, err
		}
		stagePath := filepath.Join(m.dataDir, fmt.Sprintf(".staging-%d.mmdb", time.Now().UnixNano()))
		if err := os.WriteFile(stagePath, mmdbBytes, 0o644); err != nil {
			return GeoIpDbState{}, err
		}
		_ = os.Remove(m.mmdbPath)
		if err := os.Rename(stagePath, m.mmdbPath); err != nil {
			_ = os.Remove(stagePath)
			return GeoIpDbState{}, err
		}

		m.readerMu.Lock()
		m.reader = reader
		m.readerMu.Unlock()
		m.mmdbGeneration.Add(1)

		m.stateMu.Lock()
		m.state.Loaded = true
		m.state.SourceURL = rawURL
		m.state.SHA256 = sha
		m.state.SizeBytes = size
		m.state.UpdatedAt = now
		m.state.LastCheckAt = now
		m.state.LastStatus = "updated"
		m.state.LastError = ""
		m.state.ETag = nextETag
		m.state.LastModified = nextLM
		m.saveStateLocked()
		st := m.state
		m.stateMu.Unlock()
		return st, nil
	}

	m.stateMu.Lock()
	m.state.LastCheckAt = now
	m.state.LastStatus = "error"
	m.state.LastError = lastErr.Error()
	m.saveStateLocked()
	m.stateMu.Unlock()
	return GeoIpDbState{}, lastErr
}

func (m *GeoIpDbManager) UpdateNow(ctx context.Context, force bool) (GeoIpDbState, error) {
	m.updateMu.Lock()
	defer m.updateMu.Unlock()

	var mmdbErr error
	if _, err := m.UpdateMMDB(ctx, force); err != nil {
		mmdbErr = err
	}
	if m.cfg.TorListEnabled {
		if _, err := m.UpdateTorExits(ctx); err != nil {
			slog.Warn("falcon-reach Tor exit list refresh failed", "err", err)
		}
	}
	st := m.Status()
	if mmdbErr != nil && !st.Loaded {
		return st, mmdbErr
	}
	return st, nil
}

func (m *GeoIpDbManager) shouldUpdateMMDB() bool {
	if m.operatorManaged || !m.cfg.AutoUpdate {
		return false
	}
	if !m.HasMMDB() {
		return true
	}
	st := m.Status()
	return time.Now().Unix()-st.UpdatedAt >= int64(m.cfg.UpdateHours)*3600
}

func (m *GeoIpDbManager) shouldUpdateTor() bool {
	if !m.cfg.TorListEnabled {
		return false
	}
	st := m.Status()
	if st.TorExitCount == 0 {
		return true
	}
	return time.Now().Unix()-st.TorUpdatedAt >= 6*3600
}

func (m *GeoIpDbManager) StartUpdater(ctx context.Context) {
	startup := time.NewTimer(2 * time.Second)
	select {
	case <-ctx.Done():
		startup.Stop()
		return
	case <-startup.C:
		if m.shouldUpdateMMDB() {
			if st, err := m.UpdateMMDB(ctx, false); err != nil {
				slog.Warn("falcon-reach startup GeoIP DB fetch failed", "err", err)
			} else {
				slog.Info("falcon-reach GeoIP DB ready", "source", st.SourceURL, "bytes", st.SizeBytes)
			}
		}
		if m.shouldUpdateTor() {
			if _, err := m.UpdateTorExits(ctx); err != nil {
				slog.Warn("falcon-reach startup Tor exit list fetch failed", "err", err)
			}
		}
	}

	ticker := time.NewTicker(1 * time.Hour)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if m.shouldUpdateMMDB() {
				if _, err := m.UpdateMMDB(ctx, false); err != nil {
					slog.Warn("falcon-reach scheduled GeoIP DB update failed", "err", err)
				}
			}
			if m.shouldUpdateTor() {
				if _, err := m.UpdateTorExits(ctx); err != nil {
					slog.Warn("falcon-reach scheduled Tor exit list update failed", "err", err)
				}
			}
		}
	}
}

func decodeAndValidateMMDB(raw []byte) ([]byte, *maxminddb.Reader, error) {
	if len(raw) >= 2 && raw[0] == 0x1f && raw[1] == 0x8b {
		gz, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			return nil, nil, fmt.Errorf("gzip open failed: %w", err)
		}
		unpacked, err := io.ReadAll(io.LimitReader(gz, 256<<20))
		_ = gz.Close()
		if err != nil {
			return nil, nil, fmt.Errorf("gzip decompress failed: %w", err)
		}
		raw = unpacked
	}

	if len(raw) > 265 && string(raw[257:262]) == "ustar" {
		tr := tar.NewReader(bytes.NewReader(raw))
		var extracted []byte
		for {
			hdr, err := tr.Next()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return nil, nil, fmt.Errorf("tar read failed: %w", err)
			}
			if strings.HasSuffix(strings.ToLower(hdr.Name), ".mmdb") {
				buf, rErr := io.ReadAll(io.LimitReader(tr, 256<<20))
				if rErr != nil {
					return nil, nil, fmt.Errorf("tar extract failed: %w", rErr)
				}
				extracted = buf
				break
			}
		}
		if len(extracted) == 0 {
			return nil, nil, errors.New("tar archive contained no .mmdb file")
		}
		raw = extracted
	}

	if len(raw) < 128 {
		return nil, nil, errors.New("MMDB payload too small")
	}
	reader, err := maxminddb.FromBytes(raw)
	if err != nil {
		return nil, nil, fmt.Errorf("invalid MMDB format: %w", err)
	}
	cc, _, _, ok := lookupReaderRecord(reader, net.ParseIP("8.8.8.8"))
	if !ok || cc == "??" {
		return nil, nil, errors.New("MMDB canary lookup for 8.8.8.8 failed")
	}
	return raw, reader, nil
}

func lookupReaderRecord(r *maxminddb.Reader, ip net.IP) (string, string, string, bool) {
	var rec mmdbRecord
	if err := r.Lookup(ip, &rec); err != nil {
		return "", "", "", false
	}
	rawCC := rec.Country.ISOCode
	if rawCC == "" {
		rawCC = rec.RegisteredCountry.ISOCode
	}
	country := normalizeCountry(rawCC)
	if country == "??" {
		return "", "", "", false
	}
	rawReg := ""
	if len(rec.Subdivisions) > 0 {
		rawReg = rec.Subdivisions[0].ISOCode
		if rawReg == "" {
			rawReg = rec.Subdivisions[0].Names["en"]
		}
	}
	region := ""
	if country == "US" {
		region = NormalizeUSState(rawReg)
	} else if !isSpecialNetworkCode(country) {
		region = strings.ToUpper(truncateRunes(strings.TrimSpace(rawReg), 16))
	}
	city := truncateRunes(strings.TrimSpace(rec.City.Names["en"]), 60)
	return country, region, city, true
}

func parseTorExitList(raw string) map[netip.Addr]struct{} {
	out := make(map[netip.Addr]struct{})
	for _, line := range strings.Split(raw, "\n") {
		t := strings.TrimSpace(line)
		if t == "" || strings.HasPrefix(t, "#") {
			continue
		}
		fields := strings.Fields(t)
		if len(fields) == 0 {
			continue
		}
		if addr, err := netip.ParseAddr(fields[0]); err == nil {
			out[addr.Unmap()] = struct{}{}
		}
	}
	return out
}

func stripIPPort(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.Trim(s, `"'`)
	if strings.HasPrefix(s, "[") {
		if idx := strings.Index(s, "]"); idx != -1 {
			return s[1:idx]
		}
	}
	if strings.Count(s, ":") == 1 && !strings.Contains(s, "::") {
		if host, _, err := net.SplitHostPort(s); err == nil {
			return host
		}
	}
	return s
}

func IsPrivateOrLocalIP(ip net.IP) bool {
	if ip == nil {
		return false
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return true
	}
	if v4 := ip.To4(); v4 != nil {
		// RFC 6598 CGNAT 100.64.0.0/10
		return v4[0] == 100 && (v4[1]&0xC0) == 64
	}
	return false
}
