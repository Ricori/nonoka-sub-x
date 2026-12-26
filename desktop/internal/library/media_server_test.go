package library

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestTrustedMediaOriginsMatchWailsAssetOrigins(t *testing.T) {
	tests := []struct {
		name         string
		goos         string
		devServerURL string
		want         []string
	}{
		{
			name: "Windows release and Wails development origins",
			goos: "windows", devServerURL: "http://localhost:9245",
			want: []string{"http://wails.localhost", "http://wails.localhost:9245"},
		},
		{
			name: "macOS release and Wails development origins",
			goos: "darwin", devServerURL: "http://localhost:9321",
			want: []string{"wails://localhost", "wails://localhost:9321"},
		},
		{
			name: "Linux release origin",
			goos: "linux",
			want: []string{"wails://localhost"},
		},
		{
			name: "untrusted dev URL does not add an allowed origin",
			goos: "windows", devServerURL: "https://example.com:9245",
			want: []string{"http://wails.localhost"},
		},
		{
			name: "dev URL path does not add an allowed origin",
			goos: "windows", devServerURL: "http://localhost:9245/proxy",
			want: []string{"http://wails.localhost"},
		},
		{
			name: "dev URL credentials do not add an allowed origin",
			goos: "windows", devServerURL: "http://user@localhost:9245",
			want: []string{"http://wails.localhost"},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := trustedMediaOrigins(test.goos, test.devServerURL); !equalStrings(got, test.want) {
				t.Fatalf("trustedMediaOrigins(%q, %q) = %v, want %v", test.goos, test.devServerURL, got, test.want)
			}
		})
	}
}

func TestMediaServerAllowsOnlyTrustedOriginsAndPreservesRangeResponses(t *testing.T) {
	mediaPath := filepath.Join(t.TempDir(), "clip.mp4")
	if err := os.WriteFile(mediaPath, []byte("0123456789"), 0o600); err != nil {
		t.Fatal(err)
	}
	server := &loopbackMediaServer{
		path:           "/media/test-token",
		source:         func(string, bool) string { return mediaPath },
		allowedOrigins: originSet(trustedMediaOrigins("windows", "http://localhost:9245")),
	}
	handler := server.handler()

	request := httptest.NewRequest(http.MethodGet, "/media/test-token?id=loc_001122334455", nil)
	request.Header.Set("Origin", "http://wails.localhost:9245")
	request.Header.Set("Range", "bytes=2-5")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusPartialContent {
		t.Fatalf("range request status = %d, want %d", response.Code, http.StatusPartialContent)
	}
	if got := response.Body.String(); got != "2345" {
		t.Fatalf("range body = %q, want %q", got, "2345")
	}
	if got := response.Header().Get("Content-Range"); got != "bytes 2-5/10" {
		t.Fatalf("Content-Range = %q, want %q", got, "bytes 2-5/10")
	}
	if got := response.Header().Get("Access-Control-Allow-Origin"); got != "http://wails.localhost:9245" {
		t.Fatalf("Access-Control-Allow-Origin = %q, want exact trusted origin", got)
	}
	if got := response.Header().Get("Access-Control-Allow-Credentials"); got != "" {
		t.Fatalf("Access-Control-Allow-Credentials = %q, want no credential access", got)
	}
	if got := response.Header().Get("Vary"); got != "Origin" {
		t.Fatalf("Vary = %q, want Origin", got)
	}

	request = httptest.NewRequest(http.MethodGet, "/media/test-token?id=loc_001122334455", nil)
	request.Header.Set("Origin", "https://attacker.example")
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusForbidden {
		t.Fatalf("untrusted origin status = %d, want %d", response.Code, http.StatusForbidden)
	}
	if got := response.Header().Get("Access-Control-Allow-Origin"); got != "" {
		t.Fatalf("untrusted origin received Access-Control-Allow-Origin %q", got)
	}

	request = httptest.NewRequest(http.MethodGet, "/media/test-token?id=loc_001122334455", nil)
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("request without an Origin status = %d, want %d", response.Code, http.StatusOK)
	}
}

func TestMediaServerPreflightIsScopedToTrustedOrigins(t *testing.T) {
	server := &loopbackMediaServer{
		path:           "/media/test-token",
		allowedOrigins: originSet(trustedMediaOrigins("windows", "http://localhost:9245")),
	}
	handler := server.handler()

	request := httptest.NewRequest(http.MethodOptions, "/media/test-token?id=loc_001122334455", nil)
	request.Header.Set("Origin", "http://wails.localhost:9245")
	request.Header.Set("Access-Control-Request-Method", http.MethodGet)
	request.Header.Set("Access-Control-Request-Headers", "range")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusNoContent {
		t.Fatalf("trusted preflight status = %d, want %d", response.Code, http.StatusNoContent)
	}
	if got := response.Header().Get("Access-Control-Allow-Methods"); got != "GET, HEAD" {
		t.Fatalf("Access-Control-Allow-Methods = %q, want GET, HEAD", got)
	}
	if got := response.Header().Get("Access-Control-Allow-Headers"); got != "Range" {
		t.Fatalf("Access-Control-Allow-Headers = %q, want Range", got)
	}
	if got := response.Header().Get("Access-Control-Allow-Origin"); got != "http://wails.localhost:9245" {
		t.Fatalf("preflight Access-Control-Allow-Origin = %q, want exact trusted origin", got)
	}

	request = httptest.NewRequest(http.MethodOptions, "/media/test-token?id=loc_001122334455", nil)
	request.Header.Set("Origin", "null")
	request.Header.Set("Access-Control-Request-Method", http.MethodGet)
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusForbidden {
		t.Fatalf("opaque-origin preflight status = %d, want %d", response.Code, http.StatusForbidden)
	}

	request = httptest.NewRequest(http.MethodOptions, "/media/test-token?id=loc_001122334455", nil)
	request.Header.Set("Origin", "http://wails.localhost:9245")
	request.Header.Set("Access-Control-Request-Method", http.MethodGet)
	request.Header.Set("Access-Control-Request-Headers", "range, x-untrusted")
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusForbidden {
		t.Fatalf("unsupported-header preflight status = %d, want %d", response.Code, http.StatusForbidden)
	}
}

func TestMediaServerServesSupportedAudioWithAudioContentTypes(t *testing.T) {
	tests := map[string]string{
		".mp3":  "audio/mpeg",
		".m4a":  "audio/mp4",
		".aac":  "audio/aac",
		".flac": "audio/flac",
		".wav":  "audio/wav",
		".ogg":  "audio/ogg",
		".oga":  "audio/ogg",
		".opus": "audio/ogg",
	}
	for extension, want := range tests {
		t.Run(extension, func(t *testing.T) {
			mediaPath := filepath.Join(t.TempDir(), "audio"+extension)
			if err := os.WriteFile(mediaPath, []byte("audio fixture"), 0o600); err != nil {
				t.Fatal(err)
			}
			server := &loopbackMediaServer{
				path:   "/media/audio",
				source: func(string, bool) string { return mediaPath },
			}
			request := httptest.NewRequest(http.MethodGet, "/media/audio?id=loc_001122334455", nil)
			response := httptest.NewRecorder()
			server.handler().ServeHTTP(response, request)
			if response.Code != http.StatusOK {
				t.Fatalf("audio response status = %d, want %d", response.Code, http.StatusOK)
			}
			if got := response.Header().Get("Content-Type"); got != want {
				t.Fatalf("Content-Type = %q, want %q", got, want)
			}
			if got := response.Header().Get("X-Content-Type-Options"); got != "nosniff" {
				t.Fatalf("X-Content-Type-Options = %q, want nosniff", got)
			}
		})
	}
}

func TestMediaServerRoutesProxyRangeRequestsToProxyFile(t *testing.T) {
	originalPath := filepath.Join(t.TempDir(), "original.mp4")
	proxyPath := filepath.Join(t.TempDir(), "proxy.mp4")
	if err := os.WriteFile(originalPath, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(proxyPath, []byte("proxy"), 0o600); err != nil {
		t.Fatal(err)
	}
	server := &loopbackMediaServer{
		path: "/media/proxy-test",
		source: func(_ string, proxy bool) string {
			if proxy {
				return proxyPath
			}
			return originalPath
		},
	}
	for _, test := range []struct {
		name, query, want string
	}{
		{name: "original", query: "", want: "rig"},
		{name: "proxy", query: "&proxy=1", want: "rox"},
	} {
		t.Run(test.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodGet,
				"/media/proxy-test?id=loc_001122334455"+test.query, nil)
			request.Header.Set("Range", "bytes=1-3")
			response := httptest.NewRecorder()
			server.handler().ServeHTTP(response, request)
			if response.Code != http.StatusPartialContent {
				t.Fatalf("range status = %d, want %d", response.Code, http.StatusPartialContent)
			}
			if got := response.Body.String(); got != test.want {
				t.Fatalf("range body = %q, want %q", got, test.want)
			}
		})
	}
}

func equalStrings(actual, expected []string) bool {
	if len(actual) != len(expected) {
		return false
	}
	for index := range actual {
		if actual[index] != expected[index] {
			return false
		}
	}
	return true
}
