// SPDX-License-Identifier: AGPL-3.0-only

package falconreach

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	runtimeJSAsset  = "falcon-reach-runtime.js"
	runtimeCSSAsset = "falcon-reach-runtime.css"
)

type MaintenanceWindow struct {
	Enabled      bool  `json:"enabled"`
	StartHourUTC int   `json:"startHourUtc"`
	EndHourUTC   int   `json:"endHourUtc"`
	DaysOfWeek   []int `json:"daysOfWeek"`
}

type UpdatePolicy struct {
	Enabled                 bool              `json:"enabled"`
	Mode                    string            `json:"mode"`
	Trigger                 string            `json:"trigger"`
	Channel                 string            `json:"channel"`
	Branch                  string            `json:"branch"`
	PollIntervalMinutes     int               `json:"pollIntervalMinutes"`
	PinnedRef               string            `json:"pinnedRef"`
	AllowPrerelease         bool              `json:"allowPrerelease"`
	RequireVerifiedChecksum bool              `json:"requireVerifiedChecksum"`
	AutoRollback            bool              `json:"autoRollback"`
	MaintenanceWindow       MaintenanceWindow `json:"maintenanceWindow"`
	UnknownDisplay          string            `json:"unknownDisplay"`
	Repo                    string            `json:"repo"`
	ManifestURL             string            `json:"manifestUrl,omitempty"`
	NotifyWebhookURL        string            `json:"notifyWebhookUrl,omitempty"`
	UpdatedBy               string            `json:"updatedBy,omitempty"`
	UpdatedAt               int64             `json:"updatedAt,omitempty"`
}

type RuntimeManifest struct {
	Version    string `json:"version"`
	CommitSHA  string `json:"commitSha"`
	ShortSHA   string `json:"shortSha"`
	Branch     string `json:"branch"`
	BuiltAt    string `json:"builtAt"`
	Prerelease bool   `json:"prerelease"`
	Assets     struct {
		JS  string `json:"js"`
		CSS string `json:"css"`
	} `json:"assets"`
	SHA256 struct {
		JS  string `json:"js"`
		CSS string `json:"css"`
	} `json:"sha256"`
}

type UpdaterState struct {
	Policy            UpdatePolicy `json:"policy"`
	ActiveVersion     string       `json:"activeVersion"`
	ActiveSHA         string       `json:"activeSha"`
	ActiveJSSHA256    string       `json:"activeJsSha256,omitempty"`
	ActiveCSSSHA256   string       `json:"activeCssSha256,omitempty"`
	PreviousVersion   string       `json:"previousVersion"`
	PreviousSHA       string       `json:"previousSha"`
	PreviousJSSHA256  string       `json:"previousJsSha256,omitempty"`
	PreviousCSSSHA256 string       `json:"previousCssSha256,omitempty"`
	RemoteVersion     string       `json:"remoteVersion"`
	RemoteSHA         string       `json:"remoteSha"`
	QuarantinedSHAs   []string     `json:"quarantinedShas,omitempty"`
	RateLimitResetAt  int64        `json:"rateLimitResetAt,omitempty"`
	LastCheckAt       int64        `json:"lastCheckAt"`
	LastUpdateAt      int64        `json:"lastUpdateAt"`
	LastCheckStatus   string       `json:"lastCheckStatus"`
	LastReason        string       `json:"lastReason"`
	LastTrigger       string       `json:"lastTrigger"`
	WebhookConfigured bool         `json:"webhookConfigured"`
	TokenConfigured   bool         `json:"tokenConfigured"`
}

type UpdateDecision struct {
	HasUpdate    bool   `json:"hasUpdate"`
	ShouldNotify bool   `json:"shouldNotify"`
	ShouldApply  bool   `json:"shouldApply"`
	Bump         string `json:"bump"`
	Reason       string `json:"reason"`
}

type UpdaterConfig struct {
	DataDir          string
	Repo             string
	GitHubAPIBase    string
	GitHubToken      string
	WebhookSecret    string
	NotifyWebhookURL string
	PolicyFilePath   string
	ManifestURL      string
	FailureThreshold int
	HTTPClient       *http.Client
	DefaultPolicy    *UpdatePolicy
}

type clientFailureHit struct {
	clientKey string
	at        int64
}

type RuntimeUpdater struct {
	mu               sync.Mutex
	applyMu          sync.Mutex
	baseDir          string
	httpClient       *http.Client
	githubAPIBase    string
	githubToken      string
	webhookSecret    string
	notifyWebhookURL string
	policyFilePath   string
	failureThreshold int
	etags            map[string]string
	failureHits      map[string][]clientFailureHit
	state            UpdaterState
}

var (
	hexSHARe            = regexp.MustCompile(`^[a-f0-9]{7,64}$`)
	semverRe            = regexp.MustCompile(`^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?`)
	validModes          = map[string]bool{"off": true, "notify": true, "auto-patch": true, "auto-minor": true, "auto-major": true, "auto-latest": true, "pinned": true}
	validTriggers       = map[string]bool{"manual": true, "poll": true, "webhook": true, "both": true}
	validChannels       = map[string]bool{"main": true, "stable": true, "beta": true, "custom": true}
	validUnknownDisplay = map[string]bool{"trailing": true, "footnote": true, "hide": true}
)

func DefaultUpdatePolicy() UpdatePolicy {
	return UpdatePolicy{
		Enabled:                 true,
		Mode:                    "auto-latest",
		Trigger:                 "both",
		Channel:                 "main",
		Branch:                  "main",
		PollIntervalMinutes:     30,
		PinnedRef:               "",
		AllowPrerelease:         false,
		RequireVerifiedChecksum: true,
		AutoRollback:            true,
		MaintenanceWindow: MaintenanceWindow{
			Enabled:      false,
			StartHourUTC: 2,
			EndHourUTC:   6,
			DaysOfWeek:   []int{0, 1, 2, 3, 4, 5, 6},
		},
		UnknownDisplay: "trailing",
		Repo:           "sworrl/falcon-reach",
	}
}

func NormalizeUpdatePolicy(in UpdatePolicy) UpdatePolicy {
	def := DefaultUpdatePolicy()
	if !validModes[in.Mode] {
		in.Mode = def.Mode
	}
	if !validTriggers[in.Trigger] {
		in.Trigger = def.Trigger
	}
	if !validChannels[in.Channel] {
		in.Channel = def.Channel
	}
	if !validUnknownDisplay[in.UnknownDisplay] {
		in.UnknownDisplay = def.UnknownDisplay
	}
	in.Branch = strings.TrimSpace(in.Branch)
	if in.Branch == "" {
		in.Branch = def.Branch
	}
	in.PinnedRef = strings.TrimSpace(in.PinnedRef)
	in.ManifestURL = strings.TrimSpace(in.ManifestURL)
	in.NotifyWebhookURL = strings.TrimSpace(in.NotifyWebhookURL)
	in.Repo = strings.TrimSpace(in.Repo)
	if in.Repo == "" || !strings.Contains(in.Repo, "/") {
		in.Repo = def.Repo
	}
	if in.PollIntervalMinutes < 1 {
		in.PollIntervalMinutes = 1
	} else if in.PollIntervalMinutes > 10080 {
		in.PollIntervalMinutes = 10080
	}
	in.MaintenanceWindow.StartHourUTC = ((in.MaintenanceWindow.StartHourUTC % 24) + 24) % 24
	in.MaintenanceWindow.EndHourUTC = ((in.MaintenanceWindow.EndHourUTC % 24) + 24) % 24
	seen := map[int]bool{}
	var days []int
	for _, d := range in.MaintenanceWindow.DaysOfWeek {
		if d >= 0 && d <= 6 && !seen[d] {
			seen[d] = true
			days = append(days, d)
		}
	}
	sort.Ints(days)
	if len(days) == 0 {
		days = []int{0, 1, 2, 3, 4, 5, 6}
	}
	in.MaintenanceWindow.DaysOfWeek = days
	return in
}

func NewRuntimeUpdater(cfg UpdaterConfig) (*RuntimeUpdater, error) {
	if strings.TrimSpace(cfg.DataDir) == "" {
		cfg.DataDir = "./falcon-reach-runtime-data"
	}
	baseDir := filepath.Clean(cfg.DataDir)
	if err := os.MkdirAll(filepath.Join(baseDir, "releases"), 0o750); err != nil {
		return nil, err
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}
	apiBase := strings.TrimSpace(cfg.GitHubAPIBase)
	if apiBase == "" {
		apiBase = envOr("FALCON_REACH_GITHUB_API_URL", "https://api.github.com")
	}
	token := strings.TrimSpace(cfg.GitHubToken)
	if token == "" {
		token = strings.TrimSpace(os.Getenv("FALCON_REACH_GITHUB_TOKEN"))
	}
	secret := strings.TrimSpace(cfg.WebhookSecret)
	if secret == "" {
		secret = strings.TrimSpace(os.Getenv("FALCON_REACH_WEBHOOK_SECRET"))
	}
	notifyURL := strings.TrimSpace(cfg.NotifyWebhookURL)
	if notifyURL == "" {
		notifyURL = strings.TrimSpace(os.Getenv("FALCON_REACH_NOTIFY_WEBHOOK"))
	}
	policyFile := strings.TrimSpace(cfg.PolicyFilePath)
	if policyFile == "" {
		policyFile = strings.TrimSpace(os.Getenv("FALCON_REACH_POLICY_FILE"))
	}
	failThresh := cfg.FailureThreshold
	if failThresh <= 0 {
		failThresh = 3
	}
	defPolicy := DefaultUpdatePolicy()
	if cfg.DefaultPolicy != nil {
		defPolicy = NormalizeUpdatePolicy(*cfg.DefaultPolicy)
	}
	manifestURL := strings.TrimSpace(cfg.ManifestURL)
	if manifestURL == "" {
		manifestURL = strings.TrimSpace(os.Getenv("FALCON_REACH_MANIFEST_URL"))
	}
	if manifestURL != "" && defPolicy.ManifestURL == "" {
		defPolicy.ManifestURL = manifestURL
	}
	if notifyURL != "" && defPolicy.NotifyWebhookURL == "" {
		defPolicy.NotifyWebhookURL = notifyURL
	}
	if strings.TrimSpace(cfg.Repo) != "" {
		defPolicy.Repo = strings.TrimSpace(cfg.Repo)
		defPolicy = NormalizeUpdatePolicy(defPolicy)
	}

	u := &RuntimeUpdater{
		baseDir:          baseDir,
		httpClient:       client,
		githubAPIBase:    strings.TrimRight(apiBase, "/"),
		githubToken:      token,
		webhookSecret:    secret,
		notifyWebhookURL: notifyURL,
		policyFilePath:   policyFile,
		failureThreshold: failThresh,
		etags:            make(map[string]string),
		failureHits:      make(map[string][]clientFailureHit),
		state: UpdaterState{
			Policy:            defPolicy,
			WebhookConfigured: secret != "",
			TokenConfigured:   token != "",
		},
	}
	u.loadState()
	u.syncPolicyFileIfNewer()
	return u, nil
}

func envOr(k, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(k)); v != "" {
		return v
	}
	return fallback
}

func (u *RuntimeUpdater) syncPolicyFileIfNewer() {
	if u.policyFilePath == "" {
		return
	}
	info, err := os.Stat(u.policyFilePath)
	if err != nil {
		return
	}
	mtime := info.ModTime().Unix()
	if mtime <= u.state.Policy.UpdatedAt {
		return
	}
	raw, err := os.ReadFile(u.policyFilePath)
	if err != nil {
		return
	}
	var p UpdatePolicy
	if err := json.Unmarshal(raw, &p); err != nil {
		return
	}
	norm := NormalizeUpdatePolicy(p)
	norm.UpdatedAt = mtime
	norm.UpdatedBy = "policy-file"
	u.state.Policy = norm
	_ = u.saveStateLocked()
}

func (u *RuntimeUpdater) statePath() string {
	return filepath.Join(u.baseDir, "state.json")
}

func (u *RuntimeUpdater) loadState() {
	b, err := os.ReadFile(u.statePath())
	if err != nil {
		return
	}
	var st UpdaterState
	if err := json.Unmarshal(b, &st); err != nil {
		return
	}
	st.Policy = NormalizeUpdatePolicy(st.Policy)
	st.WebhookConfigured = u.webhookSecret != ""
	st.TokenConfigured = u.githubToken != ""
	u.state = st
}

func (u *RuntimeUpdater) saveStateLocked() error {
	u.state.WebhookConfigured = u.webhookSecret != ""
	u.state.TokenConfigured = u.githubToken != ""
	b, err := json.MarshalIndent(u.state, "", "  ")
	if err != nil {
		return err
	}
	tmp := u.statePath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o640); err != nil {
		return err
	}
	return os.Rename(tmp, u.statePath())
}

func parseSemver(raw string) (major, minor, patch int, pre string, ok bool) {
	m := semverRe.FindStringSubmatch(strings.TrimSpace(raw))
	if m == nil {
		return 0, 0, 0, "", false
	}
	maj, _ := strconv.Atoi(m[1])
	min, _ := strconv.Atoi(m[2])
	pat, _ := strconv.Atoi(m[3])
	return maj, min, pat, m[4], true
}

func compareSemver(a, b string) int {
	aMaj, aMin, aPat, aPre, aOk := parseSemver(a)
	bMaj, bMin, bPat, bPre, bOk := parseSemver(b)
	if !aOk || !bOk {
		return strings.Compare(a, b)
	}
	if aMaj != bMaj {
		if aMaj > bMaj {
			return 1
		}
		return -1
	}
	if aMin != bMin {
		if aMin > bMin {
			return 1
		}
		return -1
	}
	if aPat != bPat {
		if aPat > bPat {
			return 1
		}
		return -1
	}
	if aPre == "" && bPre != "" {
		return 1
	}
	if aPre != "" && bPre == "" {
		return -1
	}
	return strings.Compare(aPre, bPre)
}

func ClassifySemverBump(fromVer, toVer string) string {
	fMaj, fMin, _, _, fOk := parseSemver(fromVer)
	tMaj, tMin, _, _, tOk := parseSemver(toVer)
	if !fOk || !tOk {
		if fromVer == toVer {
			return "none"
		}
		return "patch"
	}
	cmp := compareSemver(toVer, fromVer)
	if cmp == 0 {
		return "none"
	}
	if cmp < 0 {
		return "downgrade"
	}
	if tMaj > fMaj {
		return "major"
	}
	if tMin > fMin {
		return "minor"
	}
	return "patch"
}

func IsWithinMaintenanceWindow(win MaintenanceWindow, now time.Time) bool {
	if !win.Enabled {
		return true
	}
	u := now.UTC()
	dow := int(u.Weekday())
	allowedDay := false
	for _, d := range win.DaysOfWeek {
		if d == dow {
			allowedDay = true
			break
		}
	}
	if !allowedDay {
		return false
	}
	h := u.Hour()
	if win.StartHourUTC == win.EndHourUTC {
		return true
	}
	if win.StartHourUTC < win.EndHourUTC {
		return h >= win.StartHourUTC && h < win.EndHourUTC
	}
	return h >= win.StartHourUTC || h < win.EndHourUTC
}

func IsTriggerPermitted(policy UpdatePolicy, source string) bool {
	if source == "manual" {
		return true
	}
	if !policy.Enabled || policy.Mode == "off" {
		return false
	}
	if policy.Trigger == "both" {
		return true
	}
	return policy.Trigger == source
}

func EvaluateUpdateDecision(policy UpdatePolicy, activeVer, activeSHA string, remote RuntimeManifest, tagName string, now time.Time) UpdateDecision {
	policy = NormalizeUpdatePolicy(policy)
	bump := ClassifySemverBump(activeVer, remote.Version)
	if activeVer == "" {
		bump = "minor"
	}
	sameCommit := activeSHA != "" && remote.CommitSHA != "" && strings.EqualFold(activeSHA, remote.CommitSHA)

	if policy.Mode == "pinned" {
		pin := strings.ToLower(strings.TrimSpace(policy.PinnedRef))
		if pin == "" {
			return UpdateDecision{Bump: "none", Reason: "pinned mode without target ref"}
		}
		remoteMatches := (remote.CommitSHA != "" && strings.HasPrefix(strings.ToLower(remote.CommitSHA), pin)) ||
			(tagName != "" && strings.EqualFold(tagName, pin)) ||
			strings.EqualFold(remote.Version, pin)
		alreadyOnPin := (activeSHA != "" && strings.HasPrefix(strings.ToLower(activeSHA), pin)) ||
			(activeVer != "" && strings.EqualFold(activeVer, pin)) ||
			sameCommit
		if alreadyOnPin {
			return UpdateDecision{Bump: "none", Reason: "installed build already matches pinned ref"}
		}
		if !remoteMatches {
			return UpdateDecision{Bump: "none", Reason: "remote release does not match pinned ref"}
		}
		if !policy.Enabled {
			return UpdateDecision{HasUpdate: true, ShouldNotify: true, Bump: bump, Reason: "updater disabled"}
		}
		if !IsWithinMaintenanceWindow(policy.MaintenanceWindow, now) {
			return UpdateDecision{HasUpdate: true, ShouldNotify: true, Bump: bump, Reason: "deferred outside maintenance window"}
		}
		return UpdateDecision{HasUpdate: true, ShouldNotify: true, ShouldApply: true, Bump: bump, Reason: "applying pinned ref"}
	}

	_, _, _, pre, _ := parseSemver(remote.Version)
	isPre := remote.Prerelease || pre != ""
	if isPre && !policy.AllowPrerelease && policy.Channel != "beta" {
		return UpdateDecision{Bump: "none", Reason: "prerelease ignored by policy"}
	}

	changed := !sameCommit && (remote.CommitSHA != activeSHA || bump != "none")
	if !changed {
		return UpdateDecision{Bump: "none", Reason: "already up to date"}
	}
	if !policy.Enabled || policy.Mode == "off" {
		return UpdateDecision{HasUpdate: true, Bump: bump, Reason: "updates disabled by policy"}
	}
	if policy.Mode == "notify" {
		return UpdateDecision{HasUpdate: true, ShouldNotify: true, Bump: bump, Reason: "notify-only policy"}
	}
	if !IsWithinMaintenanceWindow(policy.MaintenanceWindow, now) {
		return UpdateDecision{HasUpdate: true, ShouldNotify: true, Bump: bump, Reason: "deferred outside maintenance window"}
	}
	if policy.Mode == "auto-latest" {
		short := remote.ShortSHA
		if short == "" && len(remote.CommitSHA) >= 7 {
			short = remote.CommitSHA[:7]
		}
		return UpdateDecision{HasUpdate: true, ShouldNotify: true, ShouldApply: true, Bump: bump, Reason: "auto-latest applying " + short}
	}
	if bump == "downgrade" || bump == "none" {
		return UpdateDecision{Bump: bump, Reason: "remote semver is not newer"}
	}
	allowed := (policy.Mode == "auto-patch" && bump == "patch") ||
		(policy.Mode == "auto-minor" && (bump == "patch" || bump == "minor")) ||
		(policy.Mode == "auto-major" && (bump == "patch" || bump == "minor" || bump == "major"))
	if !allowed {
		return UpdateDecision{HasUpdate: true, ShouldNotify: true, Bump: bump, Reason: bump + " update exceeds " + policy.Mode}
	}
	return UpdateDecision{HasUpdate: true, ShouldNotify: true, ShouldApply: true, Bump: bump, Reason: policy.Mode + " allows " + bump}
}

type ghReleaseAsset struct {
	Name               string `json:"name"`
	URL                string `json:"url"`
	BrowserDownloadURL string `json:"browser_download_url"`
}

type ghRelease struct {
	TagName    string           `json:"tag_name"`
	Prerelease bool             `json:"prerelease"`
	Draft      bool             `json:"draft"`
	Assets     []ghReleaseAsset `json:"assets"`
}

var errNotModified = errors.New("not modified (ETag 304)")

func (u *RuntimeUpdater) ghGetConditional(ctx context.Context, rawURL, accept string, useETag bool) ([]byte, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("Accept", accept)
	req.Header.Set("User-Agent", "falcontechnix-falcon-reach-updater-go")
	if u.githubToken != "" && strings.HasPrefix(rawURL, u.githubAPIBase) {
		req.Header.Set("Authorization", "Bearer "+u.githubToken)
	}
	if useETag {
		u.mu.Lock()
		etag := u.etags[rawURL]
		u.mu.Unlock()
		if etag != "" {
			req.Header.Set("If-None-Match", etag)
		}
	}
	resp, err := u.httpClient.Do(req)
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotModified {
		return nil, "", errNotModified
	}
	if rem := resp.Header.Get("X-RateLimit-Remaining"); rem == "0" {
		if resetStr := resp.Header.Get("X-RateLimit-Reset"); resetStr != "" {
			if resetUnix, parseErr := strconv.ParseInt(resetStr, 10, 64); parseErr == nil && resetUnix > 0 {
				u.mu.Lock()
				u.state.RateLimitResetAt = resetUnix
				u.mu.Unlock()
			}
		}
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return nil, "", err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if retryAfter := resp.Header.Get("Retry-After"); retryAfter != "" {
			if sec, parseErr := strconv.ParseInt(retryAfter, 10, 64); parseErr == nil && sec > 0 {
				u.mu.Lock()
				u.state.RateLimitResetAt = time.Now().Unix() + sec
				u.mu.Unlock()
			}
		}
		return nil, "", fmt.Errorf("github HTTP %d for %s: %s", resp.StatusCode, rawURL, strings.TrimSpace(string(body)))
	}
	nextTag := ""
	if useETag {
		nextTag = strings.TrimSpace(resp.Header.Get("ETag"))
	}
	return body, nextTag, nil
}

func (u *RuntimeUpdater) ghGet(ctx context.Context, rawURL, accept string) ([]byte, error) {
	b, _, err := u.ghGetConditional(ctx, rawURL, accept, false)
	return b, err
}

func resolveAssetRelativeURL(baseFileURL, rel string) string {
	parsedBase, err := url.Parse(baseFileURL)
	if err != nil {
		return rel
	}
	ref, err := url.Parse(rel)
	if err != nil {
		return rel
	}
	return parsedBase.ResolveReference(ref).String()
}

func (u *RuntimeUpdater) fetchReleaseCandidate(ctx context.Context, policy UpdatePolicy, explicitRef string, useETag bool) (ghRelease, RuntimeManifest, map[string]ghReleaseAsset, string, string, error) {
	if policy.ManifestURL != "" && explicitRef == "" {
		mb, etag, err := u.ghGetConditional(ctx, policy.ManifestURL, "application/json", useETag)
		if err != nil {
			return ghRelease{}, RuntimeManifest{}, nil, "", "", err
		}
		var manifest RuntimeManifest
		if err := json.Unmarshal(mb, &manifest); err != nil {
			return ghRelease{}, RuntimeManifest{}, nil, "", "", fmt.Errorf("invalid manifest.json: %w", err)
		}
		jsRel := manifest.Assets.JS
		if jsRel == "" {
			jsRel = runtimeJSAsset
		}
		cssRel := manifest.Assets.CSS
		if cssRel == "" {
			cssRel = runtimeCSSAsset
		}
		assetMap := map[string]ghReleaseAsset{
			runtimeJSAsset:  {Name: runtimeJSAsset, URL: resolveAssetRelativeURL(policy.ManifestURL, jsRel)},
			runtimeCSSAsset: {Name: runtimeCSSAsset, URL: resolveAssetRelativeURL(policy.ManifestURL, cssRel)},
		}
		return ghRelease{TagName: manifest.Version, Prerelease: manifest.Prerelease}, manifest, assetMap, policy.ManifestURL, etag, nil
	}

	parts := strings.SplitN(policy.Repo, "/", 2)
	if len(parts) != 2 {
		return ghRelease{}, RuntimeManifest{}, nil, "", "", errors.New("invalid repo")
	}
	owner, repo := url.PathEscape(parts[0]), url.PathEscape(parts[1])

	tag := "latest-runtime"
	if explicitRef != "" && !hexSHARe.MatchString(strings.ToLower(explicitRef)) {
		tag = explicitRef
	} else if policy.Mode == "pinned" && policy.PinnedRef != "" && !hexSHARe.MatchString(strings.ToLower(policy.PinnedRef)) {
		tag = policy.PinnedRef
	} else if policy.Channel == "stable" || policy.Mode == "auto-patch" || policy.Mode == "auto-minor" || policy.Mode == "auto-major" {
		listURL := fmt.Sprintf("%s/repos/%s/%s/releases?per_page=15", u.githubAPIBase, owner, repo)
		if b, err := u.ghGet(ctx, listURL, "application/vnd.github+json"); err == nil {
			var rels []ghRelease
			if json.Unmarshal(b, &rels) == nil {
				for _, r := range rels {
					if r.Draft || r.TagName == "latest-runtime" {
						continue
					}
					if r.Prerelease && !policy.AllowPrerelease && policy.Channel != "beta" {
						continue
					}
					tag = r.TagName
					break
				}
			}
		}
	}

	relURL := fmt.Sprintf("%s/repos/%s/%s/releases/tags/%s", u.githubAPIBase, owner, repo, url.PathEscape(tag))
	b, etag, err := u.ghGetConditional(ctx, relURL, "application/vnd.github+json", useETag)
	if err != nil {
		return ghRelease{}, RuntimeManifest{}, nil, "", "", err
	}
	var rel ghRelease
	if err := json.Unmarshal(b, &rel); err != nil {
		return ghRelease{}, RuntimeManifest{}, nil, "", "", err
	}
	assetMap := make(map[string]ghReleaseAsset, len(rel.Assets))
	for _, a := range rel.Assets {
		assetMap[a.Name] = a
	}
	mAsset, ok := assetMap["manifest.json"]
	if !ok {
		return rel, RuntimeManifest{}, assetMap, "", "", errors.New("release missing manifest.json asset")
	}
	mURL := mAsset.URL
	if mURL == "" {
		mURL = mAsset.BrowserDownloadURL
	}
	mb, err := u.ghGet(ctx, mURL, "application/octet-stream")
	if err != nil {
		return rel, RuntimeManifest{}, assetMap, "", "", err
	}
	var manifest RuntimeManifest
	if err := json.Unmarshal(mb, &manifest); err != nil {
		return rel, RuntimeManifest{}, assetMap, "", "", fmt.Errorf("invalid manifest.json: %w", err)
	}
	return rel, manifest, assetMap, relURL, etag, nil
}

func sha256HexBytes(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func containsSHA(list []string, sha string) bool {
	for _, s := range list {
		if strings.EqualFold(s, sha) {
			return true
		}
	}
	return false
}

func removeSHA(list []string, sha string) []string {
	var out []string
	for _, s := range list {
		if !strings.EqualFold(s, sha) {
			out = append(out, s)
		}
	}
	return out
}

func (u *RuntimeUpdater) sendNotification(event, reason, version, sha string, policy UpdatePolicy) {
	target := policy.NotifyWebhookURL
	if target == "" {
		target = u.notifyWebhookURL
	}
	if target == "" {
		return
	}
	short := sha
	if len(short) > 8 {
		short = short[:8]
	}
	payload := map[string]any{
		"content":   fmt.Sprintf("[falcon-reach] %s v%s (%s): %s", event, version, short, reason),
		"event":     event,
		"version":   version,
		"commitSha": sha,
		"reason":    reason,
		"repo":      policy.Repo,
		"timestamp": time.Now().UTC().Format(time.RFC3339),
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
		if reqErr != nil {
			return
		}
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := u.httpClient.Do(req)
		if doErr == nil {
			_ = resp.Body.Close()
		}
	}()
}

func (u *RuntimeUpdater) CheckOrApply(ctx context.Context, trigger string, forceApply bool, explicitRef string) (map[string]any, error) {
	u.applyMu.Lock()
	defer u.applyMu.Unlock()

	u.mu.Lock()
	policy := u.state.Policy
	activeVer := u.state.ActiveVersion
	activeSHA := u.state.ActiveSHA
	quarantined := append([]string(nil), u.state.QuarantinedSHAs...)
	rateReset := u.state.RateLimitResetAt
	u.mu.Unlock()

	if !forceApply && !IsTriggerPermitted(policy, trigger) {
		return map[string]any{
			"ok":      true,
			"applied": false,
			"reason":  "trigger disabled by policy",
		}, nil
	}
	if !forceApply && trigger == "poll" && rateReset > time.Now().Unix() {
		return map[string]any{
			"ok":      true,
			"applied": false,
			"reason":  "rate-limit backoff active",
		}, nil
	}

	rel, manifest, assetMap, etagURL, pendingETag, err := u.fetchReleaseCandidate(ctx, policy, explicitRef, !forceApply)
	if err != nil {
		if errors.Is(err, errNotModified) {
			u.mu.Lock()
			u.state.LastCheckAt = time.Now().Unix()
			u.state.LastCheckStatus = "up_to_date"
			u.state.LastReason = "not modified (ETag 304)"
			u.state.LastTrigger = trigger
			_ = u.saveStateLocked()
			u.mu.Unlock()
			return map[string]any{
				"ok":        true,
				"applied":   false,
				"hasUpdate": false,
				"reason":    "not modified (ETag 304)",
			}, nil
		}
		u.mu.Lock()
		u.state.LastCheckAt = time.Now().Unix()
		u.state.LastCheckStatus = "error"
		u.state.LastReason = err.Error()
		u.state.LastTrigger = trigger
		_ = u.saveStateLocked()
		u.mu.Unlock()
		u.sendNotification("error", err.Error(), activeVer, activeSHA, policy)
		return nil, err
	}

	shaKey := strings.ToLower(strings.TrimSpace(manifest.CommitSHA))
	if !forceApply && shaKey != "" && containsSHA(quarantined, shaKey) {
		short := shaKey[:min(7, len(shaKey))]
		reason := "skipping quarantined commit " + short
		u.mu.Lock()
		u.state.RemoteVersion = manifest.Version
		u.state.RemoteSHA = manifest.CommitSHA
		u.state.LastCheckAt = time.Now().Unix()
		u.state.LastCheckStatus = "quarantined"
		u.state.LastReason = reason
		u.state.LastTrigger = trigger
		_ = u.saveStateLocked()
		u.mu.Unlock()
		return map[string]any{
			"ok":        true,
			"applied":   false,
			"hasUpdate": false,
			"version":   manifest.Version,
			"commitSha": manifest.CommitSHA,
			"reason":    reason,
		}, nil
	}

	decision := EvaluateUpdateDecision(policy, activeVer, activeSHA, manifest, rel.TagName, time.Now())
	if !forceApply && !decision.ShouldApply {
		u.mu.Lock()
		if etagURL != "" && pendingETag != "" {
			u.etags[etagURL] = pendingETag
		}
		u.state.RemoteVersion = manifest.Version
		u.state.RemoteSHA = manifest.CommitSHA
		u.state.LastCheckAt = time.Now().Unix()
		if decision.HasUpdate {
			u.state.LastCheckStatus = "update_available"
		} else {
			u.state.LastCheckStatus = "up_to_date"
		}
		u.state.LastReason = decision.Reason
		u.state.LastTrigger = trigger
		_ = u.saveStateLocked()
		u.mu.Unlock()
		if decision.ShouldNotify && decision.HasUpdate {
			u.sendNotification("update_available", decision.Reason, manifest.Version, manifest.CommitSHA, policy)
		}
		return map[string]any{
			"ok":        true,
			"applied":   false,
			"hasUpdate": decision.HasUpdate,
			"version":   manifest.Version,
			"commitSha": manifest.CommitSHA,
			"reason":    decision.Reason,
		}, nil
	}

	if !hexSHARe.MatchString(shaKey) {
		return nil, fmt.Errorf("invalid manifest commitSha %q", manifest.CommitSHA)
	}
	jsAsset, okJS := assetMap[runtimeJSAsset]
	cssAsset, okCSS := assetMap[runtimeCSSAsset]
	if !okJS || !okCSS {
		return nil, fmt.Errorf("release missing %s or %s", runtimeJSAsset, runtimeCSSAsset)
	}
	jsURL := jsAsset.URL
	if jsURL == "" {
		jsURL = jsAsset.BrowserDownloadURL
	}
	cssURL := cssAsset.URL
	if cssURL == "" {
		cssURL = cssAsset.BrowserDownloadURL
	}
	jsBytes, err := u.ghGet(ctx, jsURL, "application/octet-stream")
	if err != nil {
		return nil, err
	}
	cssBytes, err := u.ghGet(ctx, cssURL, "application/octet-stream")
	if err != nil {
		return nil, err
	}
	if len(jsBytes) < 128 || len(cssBytes) < 32 {
		return nil, errors.New("downloaded bundle failed minimum size check")
	}

	gotJS := sha256HexBytes(jsBytes)
	gotCSS := sha256HexBytes(cssBytes)
	if policy.RequireVerifiedChecksum {
		if strings.TrimSpace(manifest.SHA256.JS) == "" || strings.TrimSpace(manifest.SHA256.CSS) == "" {
			return nil, errors.New("manifest missing required sha256 checksums")
		}
		if !strings.EqualFold(gotJS, manifest.SHA256.JS) {
			return nil, fmt.Errorf("JS SHA-256 mismatch: got %s want %s", gotJS, manifest.SHA256.JS)
		}
		if !strings.EqualFold(gotCSS, manifest.SHA256.CSS) {
			return nil, fmt.Errorf("CSS SHA-256 mismatch: got %s want %s", gotCSS, manifest.SHA256.CSS)
		}
	}

	stageDir := filepath.Join(u.baseDir, "releases", fmt.Sprintf(".staging-%s-%d", shaKey, time.Now().UnixNano()))
	relDir := filepath.Join(u.baseDir, "releases", shaKey)
	if err := os.MkdirAll(stageDir, 0o750); err != nil {
		return nil, err
	}
	mb, _ := json.MarshalIndent(manifest, "", "  ")
	if err := os.WriteFile(filepath.Join(stageDir, "manifest.json"), mb, 0o644); err != nil {
		_ = os.RemoveAll(stageDir)
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(stageDir, runtimeJSAsset), jsBytes, 0o644); err != nil {
		_ = os.RemoveAll(stageDir)
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(stageDir, runtimeCSSAsset), cssBytes, 0o644); err != nil {
		_ = os.RemoveAll(stageDir)
		return nil, err
	}
	_ = os.RemoveAll(relDir)
	if err := os.Rename(stageDir, relDir); err != nil {
		_ = os.RemoveAll(stageDir)
		return nil, err
	}

	now := time.Now().Unix()
	short := shaKey[:min(7, len(shaKey))]
	u.mu.Lock()
	if etagURL != "" && pendingETag != "" {
		u.etags[etagURL] = pendingETag
	}
	if u.state.ActiveSHA != "" && u.state.ActiveSHA != shaKey {
		u.state.PreviousSHA = u.state.ActiveSHA
		u.state.PreviousVersion = u.state.ActiveVersion
		u.state.PreviousJSSHA256 = u.state.ActiveJSSHA256
		u.state.PreviousCSSSHA256 = u.state.ActiveCSSSHA256
	}
	u.state.ActiveSHA = shaKey
	u.state.ActiveVersion = manifest.Version
	u.state.ActiveJSSHA256 = gotJS
	u.state.ActiveCSSSHA256 = gotCSS
	if forceApply {
		u.state.QuarantinedSHAs = removeSHA(u.state.QuarantinedSHAs, shaKey)
	}
	u.state.RemoteSHA = shaKey
	u.state.RemoteVersion = manifest.Version
	u.state.LastCheckAt = now
	u.state.LastUpdateAt = now
	u.state.LastCheckStatus = "updated"
	u.state.LastReason = "activated " + short
	u.state.LastTrigger = trigger
	_ = u.saveStateLocked()
	prevKeep := u.state.PreviousSHA
	u.mu.Unlock()

	u.pruneReleases(shaKey, prevKeep, 5)
	u.sendNotification("updated", "activated "+short, manifest.Version, shaKey, policy)
	return map[string]any{
		"ok":        true,
		"applied":   true,
		"version":   manifest.Version,
		"commitSha": shaKey,
		"reason":    "activated " + short,
	}, nil
}

func (u *RuntimeUpdater) rollbackLocked() (map[string]any, error) {
	if u.state.PreviousSHA == "" {
		return nil, errors.New("no previous release available for rollback")
	}
	prevDir := filepath.Join(u.baseDir, "releases", u.state.PreviousSHA)
	if _, err := os.Stat(filepath.Join(prevDir, runtimeJSAsset)); err != nil {
		return nil, errors.New("previous release files missing on disk")
	}
	curSHA := u.state.ActiveSHA
	curVer := u.state.ActiveVersion
	curJS := u.state.ActiveJSSHA256
	curCSS := u.state.ActiveCSSSHA256
	u.state.ActiveSHA = u.state.PreviousSHA
	u.state.ActiveVersion = u.state.PreviousVersion
	u.state.ActiveJSSHA256 = u.state.PreviousJSSHA256
	u.state.ActiveCSSSHA256 = u.state.PreviousCSSSHA256
	u.state.PreviousSHA = curSHA
	u.state.PreviousVersion = curVer
	u.state.PreviousJSSHA256 = curJS
	u.state.PreviousCSSSHA256 = curCSS
	u.state.LastUpdateAt = time.Now().Unix()
	u.state.LastCheckStatus = "rolled_back"
	u.state.LastReason = "rolled back to " + u.state.ActiveSHA[:min(7, len(u.state.ActiveSHA))]
	if err := u.saveStateLocked(); err != nil {
		return nil, err
	}
	return map[string]any{
		"ok":        true,
		"version":   u.state.ActiveVersion,
		"commitSha": u.state.ActiveSHA,
		"reason":    u.state.LastReason,
	}, nil
}

func (u *RuntimeUpdater) Rollback() (map[string]any, error) {
	u.mu.Lock()
	res, err := u.rollbackLocked()
	pol := u.state.Policy
	ver := u.state.ActiveVersion
	sha := u.state.ActiveSHA
	reason := u.state.LastReason
	u.mu.Unlock()
	if err == nil {
		u.sendNotification("rolled_back", reason, ver, sha, pol)
	}
	return res, err
}

func (u *RuntimeUpdater) ReportClientFailure(sha, reason, clientKey string) map[string]any {
	cleanSHA := strings.ToLower(strings.TrimSpace(sha))
	if cleanSHA == "" {
		return map[string]any{"ok": true, "ignored": "empty sha"}
	}
	if clientKey == "" {
		clientKey = "anon"
	}
	now := time.Now().Unix()

	u.mu.Lock()
	if !strings.EqualFold(u.state.ActiveSHA, cleanSHA) {
		u.mu.Unlock()
		return map[string]any{"ok": true, "ignored": "sha not currently active"}
	}
	hits := u.failureHits[cleanSHA]
	cutoff := now - 300
	var recent []clientFailureHit
	seenClient := false
	for _, h := range hits {
		if h.at >= cutoff {
			recent = append(recent, h)
			if h.clientKey == clientKey {
				seenClient = true
			}
		}
	}
	if !seenClient {
		recent = append(recent, clientFailureHit{clientKey: clientKey, at: now})
	}
	u.failureHits[cleanSHA] = recent
	count := len(recent)
	shouldRollback := count >= u.failureThreshold && u.state.Policy.AutoRollback && u.state.PreviousSHA != ""
	var rbRes map[string]any
	var rbErr error
	var pol UpdatePolicy
	var activeVer, activeSHA string
	if shouldRollback {
		if !containsSHA(u.state.QuarantinedSHAs, cleanSHA) {
			u.state.QuarantinedSHAs = append(u.state.QuarantinedSHAs, cleanSHA)
			if len(u.state.QuarantinedSHAs) > 20 {
				u.state.QuarantinedSHAs = u.state.QuarantinedSHAs[len(u.state.QuarantinedSHAs)-20:]
			}
		}
		rbRes, rbErr = u.rollbackLocked()
		if rbErr == nil {
			u.state.LastReason = fmt.Sprintf("auto-rolled back from %s (%d client failures: %s)", cleanSHA[:min(7, len(cleanSHA))], count, reason)
			_ = u.saveStateLocked()
		}
		pol = u.state.Policy
		activeVer = u.state.ActiveVersion
		activeSHA = u.state.ActiveSHA
		delete(u.failureHits, cleanSHA)
	}
	u.mu.Unlock()

	if shouldRollback && rbErr == nil {
		u.sendNotification("auto_rolled_back", fmt.Sprintf("quarantined %s: %s", cleanSHA[:min(7, len(cleanSHA))], reason), activeVer, activeSHA, pol)
		return map[string]any{
			"ok":           true,
			"autoRollback": true,
			"quarantined":  cleanSHA,
			"rolledBackTo": rbRes,
		}
	}
	return map[string]any{
		"ok":           true,
		"autoRollback": false,
		"failures":     count,
		"threshold":    u.failureThreshold,
	}
}

func (u *RuntimeUpdater) pruneReleases(keepA, keepB string, maxKeep int) {
	entries, err := os.ReadDir(filepath.Join(u.baseDir, "releases"))
	if err != nil || len(entries) <= maxKeep {
		return
	}
	type item struct {
		name string
		mod  time.Time
	}
	var dirs []item
	for _, e := range entries {
		if !e.IsDir() || e.Name() == keepA || e.Name() == keepB {
			continue
		}
		info, err := e.Info()
		if err == nil {
			dirs = append(dirs, item{name: e.Name(), mod: info.ModTime()})
		}
	}
	sort.Slice(dirs, func(i, j int) bool { return dirs[i].mod.After(dirs[j].mod) })
	keepExtras := maxKeep - 2
	if keepExtras < 0 {
		keepExtras = 0
	}
	for i := keepExtras; i < len(dirs); i++ {
		_ = os.RemoveAll(filepath.Join(u.baseDir, "releases", dirs[i].name))
	}
}

func (u *RuntimeUpdater) SetPolicy(p UpdatePolicy) UpdatePolicy {
	norm := NormalizeUpdatePolicy(p)
	u.mu.Lock()
	u.state.Policy = norm
	_ = u.saveStateLocked()
	u.mu.Unlock()
	return norm
}

func (u *RuntimeUpdater) Status() UpdaterState {
	u.mu.Lock()
	defer u.mu.Unlock()
	st := u.state
	st.WebhookConfigured = u.webhookSecret != ""
	st.TokenConfigured = u.githubToken != ""
	return st
}

func VerifyWebhookSignature(secret string, body []byte, headerSig string) bool {
	if secret == "" || !strings.HasPrefix(headerSig, "sha256=") {
		return false
	}
	gotHex := strings.TrimPrefix(headerSig, "sha256=")
	gotBytes, err := hex.DecodeString(gotHex)
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write(body)
	want := mac.Sum(nil)
	return subtle.ConstantTimeCompare(gotBytes, want) == 1
}

func (u *RuntimeUpdater) StartPoller(ctx context.Context) {
	startupTimer := time.NewTimer(3 * time.Second)
	select {
	case <-ctx.Done():
		startupTimer.Stop()
		return
	case <-startupTimer.C:
		st := u.Status()
		if st.Policy.Enabled && (st.Policy.Trigger == "poll" || st.Policy.Trigger == "both") && st.ActiveSHA == "" {
			if _, err := u.CheckOrApply(ctx, "poll", false, ""); err != nil {
				slog.Warn("falcon-reach startup poll failed", "err", err)
			}
		}
	}

	ticker := time.NewTicker(1 * time.Minute)
	defer ticker.Stop()
	var jitterSec int64
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			st := u.Status()
			if !st.Policy.Enabled || (st.Policy.Trigger != "poll" && st.Policy.Trigger != "both") {
				continue
			}
			interval := time.Duration(st.Policy.PollIntervalMinutes)*time.Minute + time.Duration(jitterSec)*time.Second
			if st.LastCheckAt == 0 || time.Since(time.Unix(st.LastCheckAt, 0)) >= interval {
				jitterSec = int64(rand.Intn(45))
				if _, err := u.CheckOrApply(ctx, "poll", false, ""); err != nil {
					slog.Warn("falcon-reach scheduled poll failed", "err", err)
				}
			}
		}
	}
}

func checkUpdaterBearerToken(r *http.Request, adminToken string) bool {
	if adminToken == "" {
		return false
	}
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if !strings.HasPrefix(auth, "Bearer ") {
		return false
	}
	got := strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
	return subtle.ConstantTimeCompare([]byte(got), []byte(adminToken)) == 1
}

func (u *RuntimeUpdater) RegisterRoutes(mux *http.ServeMux, adminToken string) {
	mux.HandleFunc("/falcon-reach-runtime/", u.HandleRuntime)
	mux.HandleFunc("/webhooks/falcon-reach", u.HandleWebhook)
	if adminToken != "" {
		mux.HandleFunc("/api/falcon-reach/status", func(w http.ResponseWriter, r *http.Request) {
			if !checkUpdaterBearerToken(r, adminToken) {
				writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "status": u.Status()})
		})
		mux.HandleFunc("/api/falcon-reach/policy", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPut && r.Method != http.MethodPost {
				writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
				return
			}
			if !checkUpdaterBearerToken(r, adminToken) {
				writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
				return
			}
			var p UpdatePolicy
			if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&p); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid policy JSON"})
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "policy": u.SetPolicy(p)})
		})
		mux.HandleFunc("/api/falcon-reach/check", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
				return
			}
			if !checkUpdaterBearerToken(r, adminToken) {
				writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
				return
			}
			res, err := u.CheckOrApply(r.Context(), "manual", false, "")
			if err != nil {
				writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
				return
			}
			writeJSON(w, http.StatusOK, res)
		})
		mux.HandleFunc("/api/falcon-reach/apply", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
				return
			}
			if !checkUpdaterBearerToken(r, adminToken) {
				writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
				return
			}
			var body struct {
				Ref   string `json:"ref"`
				Force *bool  `json:"force"`
			}
			_ = json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body)
			force := true
			if body.Force != nil {
				force = *body.Force
			}
			res, err := u.CheckOrApply(r.Context(), "manual", force, strings.TrimSpace(body.Ref))
			if err != nil {
				writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
				return
			}
			writeJSON(w, http.StatusOK, res)
		})
		mux.HandleFunc("/api/falcon-reach/rollback", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
				return
			}
			if !checkUpdaterBearerToken(r, adminToken) {
				writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
				return
			}
			res, err := u.Rollback()
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
				return
			}
			writeJSON(w, http.StatusOK, res)
		})
	}
}

func (u *RuntimeUpdater) HandleRuntime(w http.ResponseWriter, r *http.Request) {
	sub := strings.TrimPrefix(r.URL.Path, "/falcon-reach-runtime/")
	if sub == "report-failure" {
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
			return
		}
		var body struct {
			CommitSHA string `json:"commitSha"`
			Reason    string `json:"reason"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
			return
		}
		clientKey := r.Header.Get("X-Forwarded-For")
		if clientKey == "" {
			clientKey = r.RemoteAddr
		}
		res := u.ReportClientFailure(body.CommitSHA, body.Reason, clientKey)
		writeJSON(w, http.StatusOK, res)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if sub == "manifest.json" {
		st := u.Status()
		jsURL := ""
		cssURL := ""
		if st.ActiveSHA != "" {
			jsURL = "/falcon-reach-runtime/" + st.ActiveSHA + "/" + runtimeJSAsset
			cssURL = "/falcon-reach-runtime/" + st.ActiveSHA + "/" + runtimeCSSAsset
		}
		resp := map[string]any{
			"active":         st.ActiveSHA != "",
			"version":        st.ActiveVersion,
			"commitSha":      st.ActiveSHA,
			"shortSha":       st.ActiveSHA[:min(8, len(st.ActiveSHA))],
			"unknownDisplay": st.Policy.UnknownDisplay,
			"updatedAt":      st.LastUpdateAt,
			"assets": map[string]any{
				"js":  jsURL,
				"css": cssURL,
			},
			"sha256": map[string]any{
				"js":  st.ActiveJSSHA256,
				"css": st.ActiveCSSSHA256,
			},
		}
		if st.ActiveSHA != "" {
			resp["jsUrl"] = jsURL
			resp["cssUrl"] = cssURL
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(resp)
		return
	}

	parts := strings.Split(sub, "/")
	if len(parts) != 2 {
		http.NotFound(w, r)
		return
	}
	sha := strings.ToLower(parts[0])
	file := parts[1]
	if !hexSHARe.MatchString(sha) {
		http.NotFound(w, r)
		return
	}
	var contentType string
	switch file {
	case runtimeJSAsset:
		contentType = "application/javascript; charset=utf-8"
	case runtimeCSSAsset:
		contentType = "text/css; charset=utf-8"
	default:
		http.NotFound(w, r)
		return
	}
	diskPath := filepath.Join(u.baseDir, "releases", sha, file)
	data, err := os.ReadFile(diskPath)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	_, _ = w.Write(data)
}

func (u *RuntimeUpdater) HandleWebhook(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	if u.webhookSecret == "" {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "webhook secret not configured"})
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 2<<20))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "bad request body"})
		return
	}
	if !VerifyWebhookSignature(u.webhookSecret, body, r.Header.Get("X-Hub-Signature-256")) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "invalid signature"})
		return
	}
	evt := r.Header.Get("X-GitHub-Event")
	if evt == "ping" {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "event": "ping"})
		return
	}
	if evt != "push" && evt != "release" && evt != "workflow_run" {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "ignored": evt})
		return
	}
	if evt == "workflow_run" {
		var wr struct {
			Action      string `json:"action"`
			WorkflowRun struct {
				Conclusion string `json:"conclusion"`
			} `json:"workflow_run"`
		}
		_ = json.Unmarshal(body, &wr)
		if wr.Action != "completed" || wr.WorkflowRun.Conclusion != "success" {
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "ignored": "workflow_run not completed/success"})
			return
		}
	}

	res, err := u.CheckOrApply(r.Context(), "webhook", false, "")
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	if evt == "push" {
		if applied, _ := res["applied"].(bool); !applied {
			go func() {
				timer := time.NewTimer(45 * time.Second)
				defer timer.Stop()
				<-timer.C
				bgCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cancel()
				_, _ = u.CheckOrApply(bgCtx, "webhook", false, "")
			}()
		}
	}
	writeJSON(w, http.StatusOK, res)
}
