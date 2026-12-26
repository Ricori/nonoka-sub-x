package automation

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const maxMacroPayloadBytes = 16 << 20

var ErrMacroCanceled = errors.New("Automation macro was cancelled")

type RunMacroRequest struct {
	RunID           string `json:"runId"`
	Path            string `json:"path"`
	MacroName       string `json:"macroName"`
	InputJSON       string `json:"inputJson"`
	CheckActive     bool   `json:"checkActive"`
	CheckValidation bool   `json:"checkValidation"`
}

type MacroRunResult struct {
	RunID      string `json:"runId"`
	ScriptID   string `json:"scriptId"`
	Trusted    bool   `json:"trusted"`
	ExitCode   int    `json:"exitCode"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	OutputJSON string `json:"outputJson"`
}

type DialogEvent struct {
	RunID          string           `json:"runId"`
	RequestID      string           `json:"requestId"`
	Kind           string           `json:"kind"`
	Title          string           `json:"title"`
	Controls       []map[string]any `json:"controls"`
	Buttons        []string         `json:"buttons"`
	DefaultButtons bool             `json:"defaultButtons"`
	Options        map[string]any   `json:"options"`
}

type DialogResponse struct {
	Button string         `json:"button"`
	Values map[string]any `json:"values"`
}

type ProgressEvent struct {
	RunID   string `json:"runId"`
	Kind    string `json:"kind"`
	Value   int    `json:"value"`
	Message string `json:"message"`
}

type LogEvent struct {
	RunID   string `json:"runId"`
	Message string `json:"message"`
}

// TextExtentsEvent requests measured font metrics from the editor UI. The
// Lua worker pauses until the frontend answers it through RespondMacroDialog.
type TextExtentsEvent struct {
	RunID     string         `json:"runId"`
	RequestID string         `json:"requestId"`
	Style     map[string]any `json:"style"`
	Text      string         `json:"text"`
}

type macroProtocolMessage struct {
	Type           string           `json:"type"`
	RequestID      string           `json:"requestId"`
	Title          string           `json:"title"`
	Controls       []map[string]any `json:"controls"`
	Buttons        []string         `json:"buttons"`
	DefaultButtons bool             `json:"defaultButtons"`
	Options        map[string]any   `json:"options"`
	Kind           string           `json:"kind"`
	Value          float64          `json:"value"`
	Message        string           `json:"message"`
	Style          map[string]any   `json:"style"`
	Text           string           `json:"text"`
	Output         json.RawMessage  `json:"output"`
}

// RunMacro executes one registered macro in an isolated Lua process. The
// returned ASS candidate is kept separate from the live editor until the
// caller accepts the complete result.
func (s *Service) RunMacro(request RunMacroRequest) (MacroRunResult, error) {
	result := MacroRunResult{RunID: request.RunID, ExitCode: -1}
	if strings.TrimSpace(request.RunID) == "" || len(request.RunID) > 128 || strings.ContainsAny(request.RunID, "\r\n\x00") {
		return result, errors.New("Automation macro run ID is invalid")
	}
	if strings.TrimSpace(request.MacroName) == "" {
		return result, errors.New("Automation macro name is required")
	}
	if len(request.InputJSON) == 0 || len(request.InputJSON) > maxMacroPayloadBytes {
		return result, errors.New("Automation macro input is empty or exceeds the size limit")
	}
	var input any
	decoder := json.NewDecoder(strings.NewReader(request.InputJSON))
	decoder.UseNumber()
	if err := decoder.Decode(&input); err != nil {
		return result, fmt.Errorf("read Automation macro input: %w", err)
	}
	inputObject, ok := input.(map[string]any)
	if !ok {
		return result, errors.New("Automation macro input must be a JSON object")
	}
	inputObject["macroName"] = request.MacroName
	if request.CheckActive {
		inputObject["checkActive"] = true
	}
	if request.CheckValidation {
		inputObject["checkValidation"] = true
	}
	bundle, err := readScriptBundle(request.Path)
	if err != nil {
		return result, err
	}
	result.ScriptID = bundle.id
	var ctx context.Context
	var cancel context.CancelFunc
	if request.CheckActive || request.CheckValidation {
		ctx, cancel = context.WithTimeout(context.Background(), 2*time.Second)
	} else {
		ctx, cancel = context.WithCancel(context.Background())
	}
	run, internalRunID, trusted, err := s.registerRun(bundle, request.RunID, cancel)
	if err != nil {
		cancel()
		return result, err
	}
	defer s.finishRun(bundle.id, internalRunID)
	defer cancel()
	result.Trusted = trusted

	loaded, exists := s.scriptAtPath(bundle.entryPath)
	if !exists || loaded.ID != bundle.id || !loaded.Loaded {
		return result, errors.New("Automation script changed or is not loaded; reload it before running a macro")
	}
	foundMacro := false
	for _, macro := range loaded.Macros {
		if macro.Name == request.MacroName {
			foundMacro = true
			break
		}
	}
	if !foundMacro {
		return result, fmt.Errorf("Automation macro %q is not registered", request.MacroName)
	}
	run.macroTitle = request.MacroName

	command, _, cleanup, err := s.prepareAutomationCommand(bundle, trusted, "macro", input)
	if err != nil {
		return result, err
	}
	defer cleanup()
	result.OutputJSON, result.Stdout, result.Stderr, result.ExitCode, err = s.runMacroProcess(ctx, command, run, request.MacroName)
	if err != nil {
		return result, err
	}
	return result, nil
}

// RespondMacroDialog supplies the controls for one pending dialog request.
func (s *Service) RespondMacroDialog(runID, requestID string, response DialogResponse) error {
	s.mu.Lock()
	run := s.activeByID[runID]
	var responseChannel chan DialogResponse
	if run != nil {
		responseChannel = run.dialogs[requestID]
		delete(run.dialogs, requestID)
	}
	s.mu.Unlock()
	if responseChannel == nil {
		return errors.New("Automation dialog request is no longer active")
	}
	select {
	case responseChannel <- response:
		return nil
	case <-run.done:
		return errors.New("Automation dialog request is no longer active")
	case <-time.After(5 * time.Second):
		return errors.New("Automation dialog response timed out")
	}
}

// CancelMacro stops an active run; an interrupted macro never produces an
// output candidate for the editor to commit.
func (s *Service) CancelMacro(runID string) error {
	s.mu.Lock()
	run := s.activeByID[runID]
	s.mu.Unlock()
	if run == nil {
		return errors.New("Automation macro run is no longer active")
	}
	run.cancel()
	return nil
}

func (s *Service) runMacroProcess(ctx context.Context, command *exec.Cmd, run *activeRun, macroName string) (string, string, string, int, error) {
	if err := ctx.Err(); err != nil {
		return "", "", "", -1, err
	}
	stdin, err := command.StdinPipe()
	if err != nil {
		return "", "", "", -1, err
	}
	stdout, err := command.StdoutPipe()
	if err != nil {
		return "", "", "", -1, err
	}
	stderr := newOutputBuffer(maxScriptOutputBytes)
	command.Stderr = stderr
	if err := command.Start(); err != nil {
		return "", "", stderr.String(), -1, err
	}
	waitDone := make(chan error, 1)
	go func() { waitDone <- command.Wait() }()
	interruptDone := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			terminateAutomationTree(command)
		case <-interruptDone:
		}
	}()
	var interruptClose sync.Once
	stopProcess := func() {
		terminateAutomationTree(command)
		<-waitDone
		interruptClose.Do(func() { close(interruptDone) })
	}

	output := newOutputBuffer(maxScriptOutputBytes)
	var macroOutput string
	reader := bufio.NewReaderSize(stdout, 64<<10)
	for {
		line, readErr := reader.ReadString('\n')
		if len(line) > maxMacroPayloadBytes {
			stopProcess()
			return "", output.String(), stderr.String(), -1, errors.New("Automation macro emitted an oversized protocol message")
		}
		line = strings.TrimRight(line, "\r\n")
		protocolPrefix := s.protocolPrefix()
		if strings.HasPrefix(line, protocolPrefix) {
			protocolErr := s.handleMacroProtocol(ctx, stdin, run, strings.TrimPrefix(line, protocolPrefix), &macroOutput)
			if protocolErr != nil {
				stopProcess()
				return "", output.String(), stderr.String(), -1, protocolErr
			}
		} else if line != "" {
			_, _ = output.Write([]byte(line + "\n"))
		}
		if readErr != nil {
			if !errors.Is(readErr, io.EOF) {
				stopProcess()
				return "", output.String(), stderr.String(), -1, readErr
			}
			break
		}
	}
	commandErr := <-waitDone
	interruptClose.Do(func() { close(interruptDone) })
	if ctx.Err() != nil {
		return "", output.String(), stderr.String(), -1, ctx.Err()
	}
	if commandErr != nil {
		code := -1
		var exitError *exec.ExitError
		if errors.As(commandErr, &exitError) {
			code = exitError.ExitCode()
		}
		if strings.Contains(stderr.String(), "__NNK_AUTOMATION_CANCELLED__") {
			return "", output.String(), stderr.String(), code, ErrMacroCanceled
		}
		return "", output.String(), stderr.String(), code, fmt.Errorf("run Lua Automation macro %q: %w: %s", macroName, commandErr, strings.TrimSpace(stderr.String()))
	}
	if macroOutput == "" {
		return "", output.String(), stderr.String(), 0, errors.New("Automation macro completed without returning a subtitle result")
	}
	if len(macroOutput) > maxMacroPayloadBytes {
		return "", output.String(), stderr.String(), 0, errors.New("Automation macro output exceeds the size limit")
	}
	return macroOutput, output.String(), stderr.String(), 0, nil
}

func (s *Service) handleMacroProtocol(ctx context.Context, stdin io.Writer, run *activeRun, raw string, macroOutput *string) error {
	var message macroProtocolMessage
	if err := json.Unmarshal([]byte(raw), &message); err != nil {
		return fmt.Errorf("read Automation macro protocol: %w", err)
	}
	switch message.Type {
	case "dialog", "fileOpen", "fileSave", "textExtents":
		if message.RequestID == "" {
			return errors.New("Automation dialog request has no request ID")
		}
		responseChannel := make(chan DialogResponse, 1)
		s.mu.Lock()
		if run.dialogs[message.RequestID] != nil {
			s.mu.Unlock()
			return errors.New("Automation macro reused a dialog request ID")
		}
		run.dialogs[message.RequestID] = responseChannel
		s.mu.Unlock()
		if s.eventEmitter == nil {
			return errors.New("Automation request host is unavailable")
		}
		if message.Type == "textExtents" {
			s.eventEmitter("automation:text-extents", TextExtentsEvent{
				RunID: run.frontendID, RequestID: message.RequestID, Style: message.Style, Text: message.Text,
			})
			var response DialogResponse
			select {
			case response = <-responseChannel:
			case <-ctx.Done():
				return ctx.Err()
			}
			s.mu.Lock()
			delete(run.dialogs, message.RequestID)
			s.mu.Unlock()
			responseLua, err := luaInputSource(response.Values)
			if err != nil {
				return err
			}
			line := strings.TrimSpace(strings.TrimPrefix(string(responseLua), "return "))
			_, err = io.WriteString(stdin, line+"\n")
			return err
		}
		kind := "display"
		if message.Type == "fileOpen" {
			kind = "file-open"
		} else if message.Type == "fileSave" {
			kind = "file-save"
		}
		title := message.Title
		if title == "" {
			title = run.macroTitle
		}
		s.eventEmitter("automation:dialog", DialogEvent{
			RunID: run.frontendID, RequestID: message.RequestID, Kind: kind, Title: title,
			Controls: message.Controls, Buttons: message.Buttons, DefaultButtons: message.DefaultButtons,
			Options: message.Options,
		})
		var response DialogResponse
		select {
		case response = <-responseChannel:
		case <-ctx.Done():
			return ctx.Err()
		}
		s.mu.Lock()
		delete(run.dialogs, message.RequestID)
		s.mu.Unlock()
		responseLua, err := luaInputSource(map[string]any{"button": response.Button, "values": response.Values})
		if err != nil {
			return err
		}
		line := strings.TrimSpace(strings.TrimPrefix(string(responseLua), "return "))
		_, err = io.WriteString(stdin, line+"\n")
		return err
	case "progress":
		if s.eventEmitter != nil {
			s.eventEmitter("automation:progress", ProgressEvent{RunID: run.frontendID, Kind: message.Kind, Value: int(message.Value), Message: message.Message})
		}
	case "log":
		if s.eventEmitter != nil {
			s.eventEmitter("automation:log", LogEvent{RunID: run.frontendID, Message: message.Message})
		}
	case "result":
		if len(message.Output) == 0 {
			return errors.New("Automation macro result is empty")
		}
		if !json.Valid(message.Output) {
			return errors.New("Automation macro result is invalid JSON")
		}
		*macroOutput = string(message.Output)
	case "poll":
		if err := ctx.Err(); err != nil {
			return err
		}
		_, err := io.WriteString(stdin, "false\n")
		return err
	default:
		return fmt.Errorf("unknown Automation macro protocol message %q", message.Type)
	}
	return nil
}

func luaInputSource(value any) ([]byte, error) {
	literal, err := luaLiteral(value)
	if err != nil {
		return nil, err
	}
	return []byte("return " + literal + "\n"), nil
}

func luaLiteral(value any) (string, error) {
	switch item := value.(type) {
	case nil:
		return "nil", nil
	case bool:
		return strconv.FormatBool(item), nil
	case string:
		return luaQuote(item), nil
	case json.Number:
		if _, err := item.Float64(); err != nil {
			return "", fmt.Errorf("invalid number in Automation payload: %w", err)
		}
		return item.String(), nil
	case float64:
		if item != item || item > 1.7976931348623157e+308 || item < -1.7976931348623157e+308 {
			return "", errors.New("non-finite number in Automation payload")
		}
		return strconv.FormatFloat(item, 'g', -1, 64), nil
	case []any:
		parts := make([]string, len(item))
		for index, child := range item {
			encoded, err := luaLiteral(child)
			if err != nil {
				return "", err
			}
			parts[index] = encoded
		}
		return "{" + strings.Join(parts, ",") + "}", nil
	case map[string]any:
		keys := make([]string, 0, len(item))
		for key := range item {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		parts := make([]string, 0, len(keys))
		for _, key := range keys {
			encoded, err := luaLiteral(item[key])
			if err != nil {
				return "", err
			}
			parts = append(parts, "["+luaQuote(key)+"]="+encoded)
		}
		return "{" + strings.Join(parts, ",") + "}", nil
	default:
		return "", fmt.Errorf("unsupported Automation payload type %T", value)
	}
}

func luaQuote(value string) string {
	var builder bytes.Buffer
	builder.WriteByte('"')
	for index := 0; index < len(value); index++ {
		character := value[index]
		switch character {
		case '\\', '"':
			builder.WriteByte('\\')
			builder.WriteByte(character)
		case '\n':
			builder.WriteString("\\n")
		case '\r':
			builder.WriteString("\\r")
		case '\t':
			builder.WriteString("\\t")
		default:
			if character < 32 || character == 127 {
				builder.WriteString("\\")
				builder.WriteString(fmt.Sprintf("%03d", character))
			} else {
				builder.WriteByte(character)
			}
		}
	}
	builder.WriteByte('"')
	return builder.String()
}
