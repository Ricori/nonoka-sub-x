package plugins

import "strings"

// videoPlatform is a site the downloader knows by name. Built-in plugins can
// download from others too; see validateVideoURL.
type videoPlatform struct {
	id string
	// domains[0] is the one yt-dlp reads the login from; the rest are aliases.
	domains     []string
	loginCookie string
}

// otherPlatform is the id for a site outside videoPlatforms.
const otherPlatform = "web"

var videoPlatforms = []videoPlatform{
	{"youtube", []string{"youtube.com", "youtu.be"}, "LOGIN_INFO"},
	{"twitch", []string{"twitch.tv"}, "auth-token"},
	{"twitter", []string{"x.com", "twitter.com"}, "auth_token"},
	{"instagram", []string{"instagram.com"}, "sessionid"},
	{"tiktok", []string{"tiktok.com"}, "sessionid"},
	{"facebook", []string{"facebook.com", "fb.watch"}, "xs"},
	{"bilibili", []string{"bilibili.com", "b23.tv"}, "SESSDATA"},
	{"niconico", []string{"nicovideo.jp", "nico.ms"}, "user_session"},
}

func platformForHost(host string) string {
	for _, platform := range videoPlatforms {
		for _, domain := range platform.domains {
			if host == domain || strings.HasSuffix(host, "."+domain) {
				return platform.id
			}
		}
	}
	return ""
}
