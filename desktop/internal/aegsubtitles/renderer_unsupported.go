//go:build !windows || !amd64

package aegsubtitles

import "errors"

func openRenderer(_ string, _ string) (subtitleRenderer, error) {
	return nil, errors.New("固定 VSFilterMod 字幕渲染仅支持 Windows AMD64")
}
