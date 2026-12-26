//go:build windows && amd64

package aegsubtitles

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"math"
	"os"
	"runtime"
	"sync"
	"syscall"
	"unsafe"
)

const vsFilterModSHA256 = "103e7c6f4ac0994eaaaabc39ca1cdbc033770f8f51feb5454b844d5b97bdeab8"
const vsFilterModRendererName = "vsfiltermod_textsub"
const csriFormatBGRX = 0x102

var csriRendererMu sync.Mutex

type csriFormat struct {
	PixelFormat int32
	Width       uint32
	Height      uint32
}

type csriFrame struct {
	PixelFormat int32
	_           uint32
	Planes      [4]uintptr
	Strides     [4]int64
}

type csriInfo struct {
	Name      uintptr
	Specific  uintptr
	LongName  uintptr
	Author    uintptr
	Copyright uintptr
}

type windowsAegSubtitleRenderer struct {
	dll      *syscall.DLL
	openMem  *syscall.Proc
	close    *syscall.Proc
	request  *syscall.Proc
	render   *syscall.Proc
	instance uintptr
	closed   bool
}

func openRenderer(dllPath, ass string) (subtitleRenderer, error) {
	script, err := prepareASS(ass)
	if err != nil {
		return nil, err
	}
	if err := verifyAegVSFilterMod(dllPath); err != nil {
		return nil, err
	}
	dll, err := syscall.LoadDLL(dllPath)
	if err != nil {
		return nil, fmt.Errorf("加载固定 VSFilterMod DLL 失败：%w", err)
	}
	getRenderer, err := dll.FindProc("csri_renderer_default")
	if err != nil {
		_ = dll.Release()
		return nil, fmt.Errorf("VSFilterMod 缺少 CSRI 默认 renderer 入口：%w", err)
	}
	getInfo, err := dll.FindProc("csri_renderer_info")
	if err != nil {
		_ = dll.Release()
		return nil, fmt.Errorf("VSFilterMod 缺少 CSRI renderer 信息入口：%w", err)
	}
	openMem, err := dll.FindProc("csri_open_mem")
	if err != nil {
		_ = dll.Release()
		return nil, fmt.Errorf("VSFilterMod 缺少 CSRI 字幕打开入口：%w", err)
	}
	closeProc, err := dll.FindProc("csri_close")
	if err != nil {
		_ = dll.Release()
		return nil, fmt.Errorf("VSFilterMod 缺少 CSRI 关闭入口：%w", err)
	}
	requestFmt, err := dll.FindProc("csri_request_fmt")
	if err != nil {
		_ = dll.Release()
		return nil, fmt.Errorf("VSFilterMod 缺少 CSRI 帧格式入口：%w", err)
	}
	renderProc, err := dll.FindProc("csri_render")
	if err != nil {
		_ = dll.Release()
		return nil, fmt.Errorf("VSFilterMod 缺少 CSRI 渲染入口：%w", err)
	}

	csriRendererMu.Lock()
	renderer, _, callErr := getRenderer.Call()
	if renderer == 0 {
		csriRendererMu.Unlock()
		_ = dll.Release()
		return nil, fmt.Errorf("VSFilterMod 未提供固定的 %s CSRI renderer：%w", vsFilterModRendererName, syscallError(callErr))
	}
	infoPtr, _, infoErr := getInfo.Call(renderer)
	if infoPtr == 0 {
		csriRendererMu.Unlock()
		_ = dll.Release()
		return nil, fmt.Errorf("读取 VSFilterMod renderer 身份失败：%w", syscallError(infoErr))
	}
	info := (*csriInfo)(unsafe.Pointer(infoPtr))
	if got := cString(info.Name); got != vsFilterModRendererName {
		csriRendererMu.Unlock()
		_ = dll.Release()
		return nil, fmt.Errorf("VSFilterMod renderer 身份不匹配：%q", got)
	}
	instance, _, openErr := openMem.Call(renderer, uintptr(unsafe.Pointer(&script[0])), uintptr(len(script)), 0)
	runtime.KeepAlive(script)
	csriRendererMu.Unlock()
	if instance == 0 {
		_ = dll.Release()
		return nil, fmt.Errorf("VSFilterMod 无法打开 ASS 字幕：%w", syscallError(openErr))
	}
	return &windowsAegSubtitleRenderer{
		dll: dll, openMem: openMem, close: closeProc,
		request: requestFmt, render: renderProc, instance: instance,
	}, nil
}

func verifyAegVSFilterMod(path string) error {
	file, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("固定 VSFilterMod DLL 不可用（%s）：%w", path, err)
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return fmt.Errorf("读取固定 VSFilterMod DLL 失败：%w", err)
	}
	if got := hex.EncodeToString(hash.Sum(nil)); got != vsFilterModSHA256 {
		return fmt.Errorf("固定 VSFilterMod DLL 身份不匹配：SHA-256 %s", got)
	}
	return nil
}

func (r *windowsAegSubtitleRenderer) SetTrack(ass string) error {
	script, err := prepareASS(ass)
	if err != nil {
		return err
	}
	csriRendererMu.Lock()
	defer csriRendererMu.Unlock()
	if r.closed {
		return errors.New("VSFilterMod 字幕渲染会话已关闭")
	}
	getRenderer, err := r.dll.FindProc("csri_renderer_default")
	if err != nil {
		return fmt.Errorf("VSFilterMod 默认 renderer 入口不可用：%w", err)
	}
	renderer, _, callErr := getRenderer.Call()
	if renderer == 0 {
		return fmt.Errorf("VSFilterMod 未提供默认 CSRI renderer：%w", syscallError(callErr))
	}
	instance, _, openErr := r.openMem.Call(renderer, uintptr(unsafe.Pointer(&script[0])), uintptr(len(script)), 0)
	runtime.KeepAlive(script)
	if instance == 0 {
		return fmt.Errorf("VSFilterMod 无法打开 ASS 字幕：%w", syscallError(openErr))
	}
	old := r.instance
	r.instance = instance
	_, _, _ = r.close.Call(old)
	return nil
}

func (r *windowsAegSubtitleRenderer) RenderOverlayPNG(width, height int, seconds float64) ([]byte, error) {
	byteCount, err := validateRendererFrame(width, height)
	if err != nil {
		return nil, err
	}
	if math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < 0 {
		return nil, fmt.Errorf("字幕帧时刻无效：%v", seconds)
	}
	black := make([]byte, byteCount)
	white := make([]byte, byteCount)
	for offset := 0; offset < byteCount; offset += 4 {
		white[offset], white[offset+1], white[offset+2] = 255, 255, 255
	}
	if err := r.renderBGRX(width, height, seconds, black); err != nil {
		return nil, err
	}
	if err := r.renderBGRX(width, height, seconds, white); err != nil {
		return nil, err
	}
	image := &image.NRGBA{Pix: black, Stride: width * 4, Rect: image.Rect(0, 0, width, height)}
	for source := 0; source < byteCount; source += 4 {
		blue, green, red := black[source], black[source+1], black[source+2]
		alpha := 255 - (int(white[source])-int(black[source])+int(white[source+1])-int(black[source+1])+int(white[source+2])-int(black[source+2]))/3
		if alpha <= 0 {
			black[source], black[source+1], black[source+2], black[source+3] = 0, 0, 0, 0
			continue
		}
		if alpha > 255 {
			alpha = 255
		}
		black[source] = unpremultiply(red, alpha)
		black[source+1] = unpremultiply(green, alpha)
		black[source+2] = unpremultiply(blue, alpha)
		black[source+3] = byte(alpha)
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image); err != nil {
		return nil, fmt.Errorf("编码 VSFilterMod 字幕覆盖层失败：%w", err)
	}
	return encoded.Bytes(), nil
}

func unpremultiply(channel byte, alpha int) byte {
	value := (int(channel)*255 + alpha/2) / alpha
	if value > 255 {
		value = 255
	}
	return byte(value)
}

func (r *windowsAegSubtitleRenderer) CompositeBGRX(width, height int, seconds float64, frame []byte) ([]byte, error) {
	byteCount, err := validateRendererFrame(width, height)
	if err != nil {
		return nil, err
	}
	if len(frame) != byteCount {
		return nil, fmt.Errorf("BGRX 帧字节数无效：期望 %d，收到 %d", byteCount, len(frame))
	}
	if math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < 0 {
		return nil, fmt.Errorf("字幕帧时刻无效：%v", seconds)
	}
	result := append([]byte(nil), frame...)
	if err := r.renderBGRX(width, height, seconds, result); err != nil {
		return nil, err
	}
	return result, nil
}

func (r *windowsAegSubtitleRenderer) renderBGRX(width, height int, seconds float64, pixels []byte) error {
	csriRendererMu.Lock()
	defer csriRendererMu.Unlock()
	if r.closed || r.instance == 0 {
		return errors.New("VSFilterMod 字幕渲染会话已关闭")
	}
	format := csriFormat{PixelFormat: csriFormatBGRX, Width: uint32(width), Height: uint32(height)}
	requestResult, _, requestErr := r.request.Call(r.instance, uintptr(unsafe.Pointer(&format)))
	runtime.KeepAlive(&format)
	if requestResult != 0 {
		return fmt.Errorf("VSFilterMod 不接受 %d×%d BGRX 渲染帧：%w", width, height, syscallError(requestErr))
	}
	frame := csriFrame{
		PixelFormat: csriFormatBGRX,
		Planes:      [4]uintptr{uintptr(unsafe.Pointer(&pixels[0]))},
		Strides:     [4]int64{int64(width) * 4},
	}
	_, _, _ = r.render.Call(r.instance, uintptr(unsafe.Pointer(&frame)), uintptr(math.Float64bits(seconds+1e-9)))
	runtime.KeepAlive(pixels)
	runtime.KeepAlive(&frame)
	return nil
}

func (r *windowsAegSubtitleRenderer) Close() error {
	csriRendererMu.Lock()
	defer csriRendererMu.Unlock()
	if r.closed {
		return nil
	}
	r.closed = true
	if r.instance != 0 {
		_, _, _ = r.close.Call(r.instance)
		r.instance = 0
	}
	if err := r.dll.Release(); err != nil {
		return fmt.Errorf("关闭 VSFilterMod DLL 失败：%w", err)
	}
	return nil
}

func cString(address uintptr) string {
	if address == 0 {
		return ""
	}
	bytes := make([]byte, 0, 64)
	for offset := uintptr(0); offset < 512; offset++ {
		value := *(*byte)(unsafe.Pointer(address + offset))
		if value == 0 {
			return string(bytes)
		}
		bytes = append(bytes, value)
	}
	return string(bytes)
}

func syscallError(err error) error {
	if err == nil || err == syscall.Errno(0) {
		return errors.New("renderer returned a null result")
	}
	return err
}
