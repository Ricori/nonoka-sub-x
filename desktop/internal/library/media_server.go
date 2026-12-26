package library

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// Windows' MIME registry does not reliably include FLAC, Opus, and several
// other audio extensions; falling back to video/mp4 then breaks HTML media
// playback because this server also sends X-Content-Type-Options: nosniff.
var audioContentTypes = map[string]string{
	".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".flac": "audio/flac",
	".wav": "audio/wav", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".opus": "audio/ogg",
}

type loopbackMediaServer struct {
	listener       net.Listener
	server         *http.Server
	path           string
	baseURL        string
	source         func(id string, proxy bool) string
	allowedOrigins map[string]struct{}
}

func newLoopbackMediaServer(source func(id string, proxy bool) string) (*loopbackMediaServer, error) {
	tokenBytes := make([]byte, 24)
	if _, err := rand.Read(tokenBytes); err != nil {
		return nil, err
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	mediaPath := "/media/" + base64.RawURLEncoding.EncodeToString(tokenBytes)
	media := &loopbackMediaServer{
		listener:       listener,
		path:           mediaPath,
		baseURL:        "http://" + listener.Addr().String() + mediaPath,
		source:         source,
		allowedOrigins: originSet(trustedMediaOrigins(runtime.GOOS, os.Getenv("FRONTEND_DEVSERVER_URL"))),
	}
	media.server = &http.Server{Handler: media.handler(), ReadHeaderTimeout: 5 * time.Second, IdleTimeout: time.Minute}
	go func() { _ = media.server.Serve(listener) }()
	return media, nil
}

func (s *loopbackMediaServer) URL(id string) string { return s.baseURL + "?id=" + id }

// mediaVersionParam tags a media address with the file it serves right now
// ("&v=<mtime>-<size>"; the server ignores it). The address of an id
// otherwise stays the same when another file takes its place -- an erased copy,
// the original back, a rebuilt proxy -- and the player would keep showing what
// it buffered from the old one instead of loading the new file.
func mediaVersionParam(path string) string {
	stat, err := os.Stat(path)
	if err != nil {
		return ""
	}
	return "&v=" + strconv.FormatInt(stat.ModTime().UnixNano(), 36) + "-" + strconv.FormatInt(stat.Size(), 36)
}

// ProxyURL differs from URL so a player never sees one file swapped for the
// other under an address it already has open.
func (s *loopbackMediaServer) ProxyURL(id string) string { return s.baseURL + "?id=" + id + "&proxy=1" }

func (s *loopbackMediaServer) Close() error {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return s.server.Shutdown(ctx)
}

func (s *loopbackMediaServer) handler() http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path != s.path {
			http.NotFound(writer, request)
			return
		}
		id := request.URL.Query().Get("id")
		if !validID(id) {
			http.NotFound(writer, request)
			return
		}
		if request.Method == http.MethodOptions {
			s.handlePreflight(writer, request)
			return
		}
		if request.Method != http.MethodGet && request.Method != http.MethodHead {
			http.NotFound(writer, request)
			return
		}
		if !s.applyOrigin(writer, request) {
			http.Error(writer, "origin not allowed", http.StatusForbidden)
			return
		}
		path := s.source(id, request.URL.Query().Get("proxy") == "1")
		file, err := os.Open(path)
		if err != nil {
			http.NotFound(writer, request)
			return
		}
		defer file.Close()
		stat, err := file.Stat()
		if err != nil || !stat.Mode().IsRegular() {
			http.NotFound(writer, request)
			return
		}
		extension := strings.ToLower(filepath.Ext(path))
		contentType := audioContentTypes[extension]
		if contentType == "" {
			contentType = mime.TypeByExtension(extension)
		}
		if contentType == "" {
			contentType = "video/mp4"
		}
		writer.Header().Set("Content-Type", contentType)
		writer.Header().Set("Accept-Ranges", "bytes")
		writer.Header().Set("Cache-Control", "no-store")
		writer.Header().Set("Cross-Origin-Resource-Policy", "cross-origin")
		writer.Header().Set("X-Content-Type-Options", "nosniff")
		http.ServeContent(writer, request, stat.Name(), stat.ModTime(), file)
	})
}

func (s *loopbackMediaServer) handlePreflight(writer http.ResponseWriter, request *http.Request) {
	if !s.applyOrigin(writer, request) {
		http.Error(writer, "origin not allowed", http.StatusForbidden)
		return
	}

	method := strings.ToUpper(strings.TrimSpace(request.Header.Get("Access-Control-Request-Method")))
	if method != http.MethodGet && method != http.MethodHead {
		http.Error(writer, "method not allowed", http.StatusForbidden)
		return
	}

	requestedHeaders := strings.Split(request.Header.Get("Access-Control-Request-Headers"), ",")
	for _, header := range requestedHeaders {
		if header = strings.ToLower(strings.TrimSpace(header)); header != "" && header != "range" {
			http.Error(writer, "header not allowed", http.StatusForbidden)
			return
		}
	}

	writer.Header().Set("Access-Control-Allow-Methods", "GET, HEAD")
	if strings.TrimSpace(request.Header.Get("Access-Control-Request-Headers")) != "" {
		writer.Header().Set("Access-Control-Allow-Headers", "Range")
	}
	writer.Header().Set("Access-Control-Max-Age", "600")
	writer.WriteHeader(http.StatusNoContent)
}

func (s *loopbackMediaServer) applyOrigin(writer http.ResponseWriter, request *http.Request) bool {
	writer.Header().Add("Vary", "Origin")
	origins := request.Header.Values("Origin")
	if len(origins) == 0 {
		return true
	}
	if len(origins) != 1 {
		return false
	}
	origin := origins[0]
	if _, allowed := s.allowedOrigins[origin]; !allowed {
		return false
	}
	writer.Header().Set("Access-Control-Allow-Origin", origin)
	return true
}

func trustedMediaOrigins(goos, devServerURL string) []string {
	productionOrigin := ""
	assetHost := ""
	scheme := ""
	switch goos {
	case "windows":
		scheme, assetHost = "http", "wails.localhost"
	case "darwin", "linux":
		scheme, assetHost = "wails", "localhost"
	}
	if scheme == "" {
		return nil
	}
	productionOrigin = scheme + "://" + assetHost
	origins := []string{productionOrigin}
	devPort := trustedWailsDevPort(devServerURL)
	if devPort != "" {
		origins = append(origins, productionOrigin+":"+devPort)
	}
	return origins
}

func trustedWailsDevPort(devServerURL string) string {
	parsed, err := url.Parse(devServerURL)
	if err != nil || parsed.Scheme != "http" || !strings.EqualFold(parsed.Hostname(), "localhost") ||
		parsed.User != nil || (parsed.Path != "" && parsed.Path != "/") || parsed.RawQuery != "" || parsed.Fragment != "" {
		return ""
	}
	portText := parsed.Port()
	port, err := strconv.Atoi(portText)
	if err != nil || port < 1 || port > 65535 {
		return ""
	}
	return strconv.Itoa(port)
}

func originSet(origins []string) map[string]struct{} {
	result := make(map[string]struct{}, len(origins))
	for _, origin := range origins {
		result[origin] = struct{}{}
	}
	return result
}
