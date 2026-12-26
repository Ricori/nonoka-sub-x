package app

import "testing"

func TestAegBackupDraftOnlyTransfersOnceToSelectedMedia(t *testing.T) {
	service := &WindowService{editorID: "selected", backupDraft: map[string]any{"rev": 7}}
	if service.TakeAegDraft("previous") != nil {
		t.Fatal("previous media consumed the selected draft")
	}
	if service.TakeAegDraft("selected")["rev"] != 7 || service.TakeAegDraft("selected") != nil {
		t.Fatal("draft must transfer once with the selected revision")
	}
}
