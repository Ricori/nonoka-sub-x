package app

import (
	"testing"

	"github.com/wailsapp/wails/v3/pkg/application"
)

func TestNextQuitStepAsksWindowsHoldingWork(t *testing.T) {
	window := &application.WebviewWindow{}
	cases := []struct {
		name    string
		service WindowService
		want    quitStep
	}{
		{"home only", WindowService{}, quitNow},
		{"idle export", WindowService{export: window}, quitNow},
		{"running export before editor", WindowService{export: window, exportRunning: true, editor: window, editorVisible: true}, quitAfterExport},
		{"editor", WindowService{export: window, editor: window, editorVisible: true}, quitAfterEditor},
		{"editor still loading", WindowService{editor: window}, quitNow},
		{"editor already closing", WindowService{editor: window, editorVisible: true, closing: true}, quitNow},
	}
	for i := range cases {
		test := &cases[i]
		t.Run(test.name, func(t *testing.T) {
			if got := test.service.nextQuitStep(); got != test.want {
				t.Fatalf("step = %v, want %v", got, test.want)
			}
		})
	}
}
