package plugins

import (
	"strings"
	"testing"
)

func TestDocumentPayloadLimitsStyleSheetBytes(t *testing.T) {
	document := func(styles string) map[string]any {
		return map[string]any{"rev": float64(1), "subtitles": []any{}, "styles": styles}
	}
	if _, err := documentPayload(document(strings.Repeat("x", maxStyleSheetBytes))); err != nil {
		t.Fatalf("a style sheet at the byte limit was rejected: %v", err)
	}
	if _, err := documentPayload(document(strings.Repeat("x", maxStyleSheetBytes+1))); err == nil {
		t.Fatal("an oversized style sheet was accepted")
	}
}

func TestDocumentPayloadKeepsAndClearsEffectOwnership(t *testing.T) {
	for _, owner := range []any{"aeg", "nnk", "pending", "unknown", nil} {
		payload, err := documentPayload(map[string]any{
			"rev": float64(1), "subtitles": []any{}, "effect_ownership": owner,
		})
		if err != nil {
			t.Fatalf("effect ownership %v was rejected: %v", owner, err)
		}
		if saved, present := payload["effect_ownership"]; !present || saved != owner {
			t.Fatalf("effect ownership %v did not round-trip: %#v", owner, payload)
		}
	}
}

func TestDocumentPayloadKeepsNnkKSourceSegmentIDs(t *testing.T) {
	for _, sourceIDs := range []any{[]any{"seg-1", "seg-2"}, []string{"seg-1", "seg-2"}, []any{}} {
		payload, err := documentPayload(map[string]any{
			"rev": float64(1), "subtitles": []any{}, "nnk_k_source_segment_ids": sourceIDs,
		})
		if err != nil {
			t.Fatalf("NNK K source IDs %v were rejected: %v", sourceIDs, err)
		}
		if _, present := payload["nnk_k_source_segment_ids"]; !present {
			t.Fatalf("NNK K source IDs %v did not round-trip: %#v", sourceIDs, payload)
		}
	}
	for _, sourceIDs := range []any{"not-a-list", []any{float64(1)}, []any{""}} {
		if _, err := documentPayload(map[string]any{
			"rev": float64(1), "subtitles": []any{}, "nnk_k_source_segment_ids": sourceIDs,
		}); err == nil {
			t.Fatalf("malformed NNK K source IDs were accepted: %#v", sourceIDs)
		}
	}
}
