package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg/nodecap"
	"tailscale.com/tsnet"
)

const version = "0.1.0"

var authURLPattern = regexp.MustCompile(`https://[^\s"'<>]*tailscale\.com/[^\s"'<>]+`)

type eventPayload struct {
	Event        string   `json:"event"`
	URL          string   `json:"url,omitempty"`
	FQDN         string   `json:"fqdn,omitempty"`
	TailscaleIPs []string `json:"tailscaleIPs,omitempty"`
	Funnel       bool     `json:"funnel,omitempty"`
	Code         string   `json:"code,omitempty"`
	Message      string   `json:"message,omitempty"`
}

type eventEmitter struct {
	mu          sync.Mutex
	enc         *json.Encoder
	lastAuthURL string
}

func newEventEmitter(w io.Writer) *eventEmitter {
	return &eventEmitter{
		enc: json.NewEncoder(w),
	}
}

func (e *eventEmitter) emit(ev eventPayload) {
	e.mu.Lock()
	defer e.mu.Unlock()
	_ = e.enc.Encode(ev)
}

func (e *eventEmitter) emitAuthURL(raw string) {
	clean := strings.TrimSpace(raw)
	if clean == "" {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if clean == e.lastAuthURL {
		return
	}
	e.lastAuthURL = clean
	_ = e.enc.Encode(eventPayload{
		Event: "auth_url",
		URL:   clean,
	})
}

func (e *eventEmitter) emitConnected(fqdn string, ips []string) {
	e.emit(eventPayload{
		Event:        "connected",
		FQDN:         fqdn,
		TailscaleIPs: ips,
	})
}

func (e *eventEmitter) emitReady(publicURL string) {
	e.emit(eventPayload{
		Event:  "ready",
		URL:    publicURL,
		Funnel: true,
	})
}

func (e *eventEmitter) emitCertReady(fqdn string) {
	e.emit(eventPayload{
		Event: "cert_ready",
		FQDN:  fqdn,
	})
}

func (e *eventEmitter) emitError(code, msg string) {
	e.emit(eventPayload{
		Event:   "error",
		Code:    code,
		Message: msg,
	})
}

func normalizeTargetURL(raw string) (*url.URL, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("target URL is required")
	}
	if !strings.Contains(trimmed, "://") {
		if strings.HasPrefix(trimmed, ":") {
			trimmed = "http://127.0.0.1" + trimmed
		} else {
			trimmed = "http://" + trimmed
		}
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("invalid target URL %q: %w", raw, err)
	}
	if (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return nil, fmt.Errorf("target URL %q must use http or https with a host", raw)
	}
	return parsed, nil
}

func sanitizeHostname(raw string) string {
	lower := strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	lastDash := false
	for _, r := range lower {
		isAlnum := (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9')
		if isAlnum {
			b.WriteRune(r)
			lastDash = false
		} else if !lastDash && b.Len() > 0 {
			b.WriteByte('-')
			lastDash = true
		}
		if b.Len() >= 63 {
			break
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		return "localmcp"
	}
	return out
}

func defaultStateDir() string {
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return filepath.Join(home, ".local-mcp", "tsfunnel-state")
	}
	return filepath.Join(os.TempDir(), "localmcp-tsfunnel-state")
}

func extractAuthURLFromLog(line string) string {
	return authURLPattern.FindString(strings.TrimSpace(line))
}

func newReverseProxy(target *url.URL) *httputil.ReverseProxy {
	return &httputil.ReverseProxy{
		FlushInterval: -1,
		Rewrite: func(pr *httputil.ProxyRequest) {
			origHost := pr.In.Host
			pr.SetURL(target)
			pr.SetXForwarded()
			pr.Out.Header.Set("X-Forwarded-Proto", "https")
			if origHost != "" {
				pr.Out.Header.Set("X-Forwarded-Host", origHost)
			}
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]string{
				"error":   "bad_gateway",
				"message": err.Error(),
			})
		},
	}
}

func classifyFunnelError(err error) string {
	if err == nil {
		return ""
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "https must be enabled") ||
		strings.Contains(msg, "enable https") ||
		strings.Contains(msg, "magicdns") ||
		strings.Contains(msg, "tailscale.com/s/https") {
		return "https_disabled"
	}
	if strings.Contains(msg, "funnel") {
		return "funnel_disabled"
	}
	return "other"
}

func classifyFunnelPrereq(st *ipnstate.Status) (string, string) {
	if st == nil {
		return "", ""
	}
	if st.CurrentTailnet == nil || !st.CurrentTailnet.MagicDNSEnabled {
		return "https_disabled", "MagicDNS must be enabled in Tailscale DNS settings before enabling HTTPS"
	}
	if st.Self == nil || !st.Self.HasCap(nodecap.HTTPS) || len(st.CertDomains) == 0 {
		return "https_disabled", "HTTPS certificates must be enabled in Tailscale DNS settings"
	}
	if err := ipn.CheckFunnelAccess(443, st.Self); err != nil {
		return classifyFunnelError(err), err.Error()
	}
	return "", ""
}

func resolveFQDN(srv *tsnet.Server, st *ipnstate.Status) string {
	if srv != nil {
		if domains := srv.CertDomains(); len(domains) > 0 {
			if d := strings.TrimSuffix(strings.TrimSpace(domains[0]), "."); d != "" {
				return d
			}
		}
	}
	if st != nil {
		if len(st.CertDomains) > 0 {
			if d := strings.TrimSuffix(strings.TrimSpace(st.CertDomains[0]), "."); d != "" {
				return d
			}
		}
		if st.Self != nil {
			if d := strings.TrimSuffix(strings.TrimSpace(st.Self.DNSName), "."); d != "" {
				return d
			}
		}
	}
	return ""
}

func collectTailscaleIPs(st *ipnstate.Status) []string {
	if st == nil || len(st.TailscaleIPs) == 0 {
		return nil
	}
	out := make([]string, 0, len(st.TailscaleIPs))
	for _, ip := range st.TailscaleIPs {
		if ip.IsValid() {
			out = append(out, ip.String())
		}
	}
	return out
}

func startIPNBusWatcher(ctx context.Context, lc *local.Client, emitter *eventEmitter, updateCh chan<- struct{}) {
	if lc == nil {
		return
	}
	go func() {
		for ctx.Err() == nil {
			watcher, err := lc.WatchIPNBus(ctx, ipn.NotifyInitialState|ipn.NotifyInitialStatus)
			if err != nil {
				if ctx.Err() != nil {
					return
				}
				select {
				case <-time.After(time.Second):
					continue
				case <-ctx.Done():
					return
				}
			}
			for {
				n, err := watcher.Next()
				if err != nil {
					_ = watcher.Close()
					break
				}
				if n.BrowseToURL != nil && *n.BrowseToURL != "" {
					emitter.emitAuthURL(*n.BrowseToURL)
				}
				if n.State != nil && *n.State == ipn.NeedsLogin {
					if st, stErr := lc.StatusWithoutPeers(ctx); stErr == nil && st != nil && st.AuthURL != "" {
						emitter.emitAuthURL(st.AuthURL)
					}
				}
				if n.SelfChange != nil || n.State != nil || n.InitialStatus != nil {
					select {
					case updateCh <- struct{}{}:
					default:
					}
				}
			}
		}
	}()
}

func run(ctx context.Context, emitter *eventEmitter, hostname, stateDir string, target *url.URL, retryInterval time.Duration) int {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		emitter.emitError("other", fmt.Sprintf("failed to create state dir: %v", err))
		return 1
	}

	debugLogs := os.Getenv("TSFUNNEL_DEBUG") == "1"
	srv := &tsnet.Server{
		Hostname: sanitizeHostname(hostname),
		Dir:      stateDir,
		UserLogf: func(format string, args ...any) {
			line := fmt.Sprintf(format, args...)
			if u := extractAuthURLFromLog(line); u != "" {
				emitter.emitAuthURL(u)
			}
			fmt.Fprintf(os.Stderr, "[tsnet] %s\n", strings.TrimSpace(line))
		},
		Logf: func(format string, args ...any) {
			if debugLogs {
				fmt.Fprintf(os.Stderr, "[tsnet-dbg] "+format+"\n", args...)
			}
		},
	}
	defer func() {
		_ = srv.Close()
	}()

	if err := srv.Start(); err != nil {
		emitter.emitError("other", err.Error())
		return 1
	}

	lc, err := srv.LocalClient()
	if err != nil {
		emitter.emitError("other", err.Error())
		return 1
	}

	updateCh := make(chan struct{}, 1)
	startIPNBusWatcher(ctx, lc, emitter, updateCh)

	status, err := srv.Up(ctx)
	if err != nil {
		if ctx.Err() == nil {
			emitter.emitError("other", err.Error())
		}
		return 1
	}

	connectedFQDN := resolveFQDN(srv, status)
	emitter.emitConnected(connectedFQDN, collectTailscaleIPs(status))

	waitRetry := func() bool {
		timer := time.NewTimer(retryInterval)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return false
		case <-updateCh:
			return true
		case <-timer.C:
			return true
		}
	}

	for {
		if ctx.Err() != nil {
			return 0
		}

		st, stErr := lc.Status(ctx)
		if stErr == nil {
			if code, msg := classifyFunnelPrereq(st); code != "" {
				emitter.emitError(code, msg)
				if code == "other" {
					return 1
				}
				if !waitRetry() {
					return 0
				}
				continue
			}
		}

		ln, listenErr := srv.ListenFunnel("tcp", ":443")
		if listenErr != nil {
			code := classifyFunnelError(listenErr)
			emitter.emitError(code, listenErr.Error())
			if code == "https_disabled" || code == "funnel_disabled" {
				if !waitRetry() {
					return 0
				}
				continue
			}
			return 1
		}

		finalFQDN := resolveFQDN(srv, st)
		if finalFQDN == "" {
			finalFQDN = connectedFQDN
		}
		if finalFQDN == "" {
			_ = ln.Close()
			emitter.emitError("other", "tailscale funnel started without a valid MagicDNS FQDN")
			return 1
		}

		proxy := newReverseProxy(target)
		httpSrv := &http.Server{
			Handler:           proxy,
			ReadHeaderTimeout: 30 * time.Second,
		}

		serveErrCh := make(chan error, 1)
		go func() {
			serveErrCh <- httpSrv.Serve(ln)
		}()

		emitter.emitReady("https://" + finalFQDN)

		go func(fqdn string) {
			certCtx, cancel := context.WithTimeout(ctx, 90*time.Second)
			defer cancel()
			if _, _, certErr := lc.CertPair(certCtx, fqdn); certErr == nil {
				emitter.emitCertReady(fqdn)
			}
		}(finalFQDN)

		select {
		case <-ctx.Done():
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = httpSrv.Shutdown(shutdownCtx)
			cancel()
			_ = ln.Close()
			return 0
		case serveErr := <-serveErrCh:
			_ = ln.Close()
			if ctx.Err() != nil || errors.Is(serveErr, http.ErrServerClosed) {
				return 0
			}
			if serveErr != nil {
				emitter.emitError("other", serveErr.Error())
				return 1
			}
			return 0
		}
	}
}

func main() {
	hostnameFlag := flag.String("hostname", "localmcp", "Tailscale machine hostname")
	stateDirFlag := flag.String("state-dir", "", "Directory for persistent tsnet state")
	targetFlag := flag.String("target", "http://127.0.0.1:8787", "Local HTTP backend URL to reverse proxy")
	retryFlag := flag.Duration("retry-interval", 3*time.Second, "Polling interval when HTTPS or Funnel is disabled")
	versionFlag := flag.Bool("version", false, "Print version and exit")
	flag.Parse()

	if *versionFlag {
		fmt.Printf("localmcp-tsfunnel %s\n", version)
		return
	}

	emitter := newEventEmitter(os.Stdout)
	targetURL, err := normalizeTargetURL(*targetFlag)
	if err != nil {
		emitter.emitError("other", err.Error())
		os.Exit(1)
	}

	stateDir := strings.TrimSpace(*stateDirFlag)
	if stateDir == "" {
		stateDir = defaultStateDir()
	}

	retryInterval := *retryFlag
	if retryInterval <= 0 {
		retryInterval = 3 * time.Second
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	os.Exit(run(ctx, emitter, *hostnameFlag, stateDir, targetURL, retryInterval))
}
