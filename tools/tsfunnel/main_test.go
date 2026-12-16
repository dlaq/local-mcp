package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/tailcfg/nodecap"
)

func TestNormalizeTargetURL(t *testing.T) {
	u, err := normalizeTargetURL("http://127.0.0.1:8787")
	if err != nil || u.String() != "http://127.0.0.1:8787" {
		t.Fatalf("unexpected result: %v, err=%v", u, err)
	}
	u2, err := normalizeTargetURL("127.0.0.1:9000")
	if err != nil || u2.String() != "http://127.0.0.1:9000" {
		t.Fatalf("expected http scheme added, got %v, err=%v", u2, err)
	}
	if _, err := normalizeTargetURL("ftp://127.0.0.1:21"); err == nil {
		t.Fatalf("expected non-http scheme error")
	}
	if _, err := normalizeTargetURL(""); err == nil {
		t.Fatalf("expected empty target error")
	}
}

func TestSanitizeHostname(t *testing.T) {
	if got := sanitizeHostname("LocalMCP_Win-01!"); got != "localmcp-win-01" {
		t.Fatalf("unexpected hostname: %q", got)
	}
	if got := sanitizeHostname("---"); got != "localmcp" {
		t.Fatalf("expected fallback hostname, got %q", got)
	}
	long := sanitizeHostname(strings.Repeat("a", 80))
	if len(long) != 63 {
		t.Fatalf("expected max 63 chars, got %d", len(long))
	}
}

func TestClassifyFunnelErrorAndPrereq(t *testing.T) {
	if got := classifyFunnelError(errors.New("Funnel not available; HTTPS must be enabled. See https://tailscale.com/s/https.")); got != "https_disabled" {
		t.Fatalf("expected https_disabled, got %q", got)
	}
	if got := classifyFunnelError(errors.New(`Funnel not available; "funnel" node attribute not set. See https://tailscale.com/s/no-funnel.`)); got != "funnel_disabled" {
		t.Fatalf("expected funnel_disabled, got %q", got)
	}
	if got := classifyFunnelError(errors.New("dial tcp timeout")); got != "other" {
		t.Fatalf("expected other, got %q", got)
	}

	noMagicDNS := &ipnstate.Status{
		CurrentTailnet: &ipnstate.TailnetStatus{MagicDNSEnabled: false},
	}
	if code, _ := classifyFunnelPrereq(noMagicDNS); code != "https_disabled" {
		t.Fatalf("expected https_disabled without MagicDNS, got %q", code)
	}

	httpsOff := &ipnstate.Status{
		CurrentTailnet: &ipnstate.TailnetStatus{MagicDNSEnabled: true},
		Self:           &ipnstate.PeerStatus{CapMap: tailcfg.NodeCapMap{}},
	}
	if code, _ := classifyFunnelPrereq(httpsOff); code != "https_disabled" {
		t.Fatalf("expected https_disabled without HTTPS cap, got %q", code)
	}

	funnelOff := &ipnstate.Status{
		CurrentTailnet: &ipnstate.TailnetStatus{MagicDNSEnabled: true},
		CertDomains:    []string{"node.tail.ts.net"},
		Self: &ipnstate.PeerStatus{
			CapMap: tailcfg.NodeCapMap{
				nodecap.HTTPS: nil,
			},
		},
	}
	if code, _ := classifyFunnelPrereq(funnelOff); code != "funnel_disabled" {
		t.Fatalf("expected funnel_disabled without Funnel cap, got %q", code)
	}

	allReady := &ipnstate.Status{
		CurrentTailnet: &ipnstate.TailnetStatus{MagicDNSEnabled: true},
		CertDomains:    []string{"node.tail.ts.net"},
		Self: &ipnstate.PeerStatus{
			CapMap: tailcfg.NodeCapMap{
				nodecap.HTTPS:       nil,
				nodecap.Funnel:      nil,
				nodecap.FunnelPorts + "?ports=443,8443,10000": nil,
			},
		},
	}
	if code, msg := classifyFunnelPrereq(allReady); code != "" {
		t.Fatalf("expected ready prereqs, got code=%q msg=%q", code, msg)
	}
}

func TestReverseProxyFlushAndForwardedHeaders(t *testing.T) {
	var gotProto, gotHost, gotXFF string
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotProto = r.Header.Get("X-Forwarded-Proto")
		gotHost = r.Header.Get("X-Forwarded-Host")
		gotXFF = r.Header.Get("X-Forwarded-For")
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: ok\n\n")
	}))
	defer backend.Close()

	target, err := normalizeTargetURL(backend.URL)
	if err != nil {
		t.Fatal(err)
	}
	proxy := newReverseProxy(target)
	if proxy.FlushInterval != -1 {
		t.Fatalf("expected FlushInterval -1, got %v", proxy.FlushInterval)
	}

	req := httptest.NewRequest(http.MethodGet, "https://localmcp-test.tail.ts.net/mcp", nil)
	req.Host = "localmcp-test.tail.ts.net"
	req.RemoteAddr = "198.51.100.10:443"
	rec := httptest.NewRecorder()
	proxy.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	if gotProto != "https" {
		t.Fatalf("expected X-Forwarded-Proto https, got %q", gotProto)
	}
	if gotHost != "localmcp-test.tail.ts.net" {
		t.Fatalf("expected X-Forwarded-Host localmcp-test.tail.ts.net, got %q", gotHost)
	}
	if gotXFF == "" {
		t.Fatalf("expected non-empty X-Forwarded-For")
	}
}

func TestEmitterDeduplicatesAuthURLAndWritesJSONLines(t *testing.T) {
	var buf bytes.Buffer
	em := newEventEmitter(&buf)
	em.emitAuthURL("https://login.tailscale.com/a/111")
	em.emitAuthURL("https://login.tailscale.com/a/111")
	em.emitConnected("box.tail.ts.net", []string{"100.64.0.1"})
	em.emitReady("https://box.tail.ts.net")

	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if len(lines) != 3 {
		t.Fatalf("expected 3 deduplicated JSON lines, got %d: %s", len(lines), buf.String())
	}
	var first, last eventPayload
	if err := json.Unmarshal([]byte(lines[0]), &first); err != nil {
		t.Fatal(err)
	}
	if first.Event != "auth_url" || first.URL != "https://login.tailscale.com/a/111" {
		t.Fatalf("unexpected first event: %+v", first)
	}
	if err := json.Unmarshal([]byte(lines[2]), &last); err != nil {
		t.Fatal(err)
	}
	if last.Event != "ready" || last.URL != "https://box.tail.ts.net" || !last.Funnel {
		t.Fatalf("unexpected ready event: %+v", last)
	}
}
