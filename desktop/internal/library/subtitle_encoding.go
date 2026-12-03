package library

import (
	"errors"
	"unicode/utf16"

	"golang.org/x/text/encoding/simplifiedchinese"
)

// encodeSubtitle turns the editor's text into the bytes of the encoding a file
// was opened in. It returns the encoding actually used: GBK falls back to UTF-8
// with a BOM when the text has characters GBK cannot hold.
func encodeSubtitle(content, encoding string, bom bool) ([]byte, string, error) {
	switch encoding {
	case "", "utf-8":
		if bom {
			return append([]byte{0xEF, 0xBB, 0xBF}, content...), "utf-8", nil
		}
		return []byte(content), "utf-8", nil
	case "utf-16le", "utf-16be":
		units := utf16.Encode([]rune(content))
		out := make([]byte, 0, 2+len(units)*2)
		little := encoding == "utf-16le"
		if bom {
			units = append([]uint16{0xFEFF}, units...)
		}
		for _, unit := range units {
			if little {
				out = append(out, byte(unit), byte(unit>>8))
			} else {
				out = append(out, byte(unit>>8), byte(unit))
			}
		}
		return out, encoding, nil
	case "gbk":
		data, err := simplifiedchinese.GBK.NewEncoder().Bytes([]byte(content))
		if err != nil {
			return append([]byte{0xEF, 0xBB, 0xBF}, content...), "utf-8", nil
		}
		return data, "gbk", nil
	}
	return nil, "", errors.New("unknown subtitle encoding " + encoding)
}
