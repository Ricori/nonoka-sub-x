package library

import (
	"bytes"
	"testing"
)

func TestEncodeSubtitleKeepsTheFilesEncoding(t *testing.T) {
	cases := []struct {
		encoding string
		bom      bool
		content  string
		want     []byte
		used     string
	}{
		{"utf-8", false, "あ", []byte("あ"), "utf-8"},
		{"utf-8", true, "a", []byte{0xEF, 0xBB, 0xBF, 'a'}, "utf-8"},
		{"utf-16le", true, "a\r\n", []byte{0xFF, 0xFE, 'a', 0, '\r', 0, '\n', 0}, "utf-16le"},
		{"utf-16be", false, "中", []byte{0x4E, 0x2D}, "utf-16be"},
		{"gbk", false, "中文", []byte{0xD6, 0xD0, 0xCE, 0xC4}, "gbk"},
		// GBK has no emoji: the file falls back to UTF-8 with a BOM rather than losing it
		{"gbk", false, "😀", append([]byte{0xEF, 0xBB, 0xBF}, "😀"...), "utf-8"},
	}
	for _, c := range cases {
		got, used, err := encodeSubtitle(c.content, c.encoding, c.bom)
		if err != nil || !bytes.Equal(got, c.want) || used != c.used {
			t.Fatalf("%s %q: got %x %s %v, want %x %s", c.encoding, c.content, got, used, err, c.want, c.used)
		}
	}
	if _, _, err := encodeSubtitle("x", "latin-1", false); err == nil {
		t.Fatal("expected an unknown encoding to fail")
	}
}
