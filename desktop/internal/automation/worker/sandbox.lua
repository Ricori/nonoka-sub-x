local arguments = arg
local mode = arguments[1]
local securityMode = arguments[7] or mode
local entry = arguments[2]
local scriptRoot = arguments[3]
local runtimeRoot = arguments[4]
local includeRoot = arguments[5]
local inputPath = arguments[6]
arg = nil

local hostIO = io
local originalLoadFile = loadfile
local protocolPrefix = "NNK_AUTOMATION:" .. tostring(arguments[8] or "") .. ":"

local function jsonString(value)
  return '"' .. value:gsub('[%z\1-\31\\"]', function(character)
    local escapes = {
      ['"'] = '\\"', ['\\'] = '\\\\', ['\b'] = '\\b', ['\f'] = '\\f',
      ['\n'] = '\\n', ['\r'] = '\\r', ['\t'] = '\\t',
    }
    return escapes[character] or string.format('\\u%04x', string.byte(character))
  end) .. '"'
end

local function encodeJSON(value)
  local valueType = type(value)
  if valueType == "nil" then return "null" end
  if valueType == "boolean" or valueType == "number" then return tostring(value) end
  if valueType == "string" then return jsonString(value) end
  if valueType ~= "table" then return "null" end

  local count = 0
  local array = true
  for key in pairs(value) do
    if type(key) ~= "number" or key < 1 or key % 1 ~= 0 then array = false; break end
    if key > count then count = key end
  end
  local parts = {}
  if array then
    for index = 1, count do parts[index] = encodeJSON(value[index]) end
    return "[" .. table.concat(parts, ",") .. "]"
  end
  for key, item in pairs(value) do
    if type(key) == "string" then
      parts[#parts + 1] = jsonString(key) .. ":" .. encodeJSON(item)
    end
  end
  return "{" .. table.concat(parts, ",") .. "}"
end

local function emitProtocolMessage(message)
  hostIO.stdout:write(protocolPrefix, encodeJSON(message), "\n")
  hostIO.stdout:flush()
end

local function sandboxError(message)
  error("automation sandbox: " .. message, 3)
end

local function join(root, relative)
  return root .. "/" .. relative
end

local function normalizeIncludePath(path)
  if type(path) ~= "string" or path == "" or path:find("%z") then
    sandboxError("include path is invalid")
  end
  local normalized = path:gsub("\\", "/")
  if normalized:sub(1, 1) == "/" or normalized:match("^[A-Za-z]:") then
    sandboxError("include path escapes script root")
  end
  local parts = {}
  for part in normalized:gmatch("[^/]+") do
    if part == ".." then
      sandboxError("include path escapes script root")
    elseif part ~= "." and part ~= "" then
      if part:find(":", 1, true) then
        sandboxError("include path is invalid")
      end
      table.insert(parts, part)
    end
  end
  if #parts == 0 then
    sandboxError("include path is invalid")
  end
  local result = table.concat(parts, "/")
  if not result:lower():match("%.lua$") then
    result = result .. ".lua"
  end
  return result
end

local function loadBundleFile(root, relative)
  local loadPath = relative
  if not loadPath:lower():match("%.lua$") then
    loadPath = loadPath .. ".lua"
  end
  local file, err = originalLoadFile(join(root, loadPath))
  if file then
    return file
  end
  local initFile, initError = originalLoadFile(join(root, relative .. "/init.lua"))
  if initFile then
    return initFile
  end
  return nil, err or initError
end

local function includeBundleFile(path)
  local relative = normalizeIncludePath(path)
  local file, err = loadBundleFile(scriptRoot, relative)
  if not file then file, err = loadBundleFile(includeRoot, relative) end
  if not file then file, err = loadBundleFile(runtimeRoot, relative) end
  if not file then error(err, 2) end
  return file()
end

local chunk, loadError = originalLoadFile(join(scriptRoot, entry))
if not chunk then
  error(loadError, 0)
end

if securityMode == "trusted" then
  include = includeBundleFile
  package.path = table.concat({
    join(scriptRoot, "?.lua"),
    join(scriptRoot, "?/init.lua"),
    join(includeRoot, "?.lua"),
    join(includeRoot, "?/init.lua"),
    join(runtimeRoot, "?.lua"),
    join(runtimeRoot, "?/init.lua"),
  }, ";")
else
  local originalOS = os
  local originalRequire = require
  local privatePackage = package
  local privatePreload = privatePackage.preload
  local privateLoaded = privatePackage.loaded
  local moduleCache = {}

  local function validModuleName(name)
    return type(name) == "string"
      and name ~= ""
      and name:match("^[%w_%.%-]+$") ~= nil
      and name:find("..", 1, true) == nil
      and name:sub(1, 1) ~= "."
      and name:sub(-1) ~= "."
  end

  privatePackage.path = ""
  privatePackage.cpath = ""
  privatePackage.loadlib = nil
  privatePreload.io = nil
  privatePreload.os = nil
  privatePreload.debug = nil
  privatePreload.package = nil
  privatePreload.ffi = nil
  privateLoaded.io = nil
  privateLoaded.os = nil
  privateLoaded.debug = nil
  privateLoaded.package = nil
  privateLoaded.ffi = nil
  for index = #privatePackage.loaders, 2, -1 do
    privatePackage.loaders[index] = nil
  end
  privatePackage.loaders[2] = function(name)
    if not validModuleName(name) then
      return "\n\tinvalid or unsafe module name"
    end
    local relative = name:gsub("%.", "/")
    local file, err = loadBundleFile(scriptRoot, relative)
    if file then return file end
    file, err = loadBundleFile(includeRoot, relative)
    if file then return file end
    local runtimeFile = loadBundleFile(runtimeRoot, relative)
    if runtimeFile then return runtimeFile end
    return "\n\tmodule is outside the script and Automation runtime roots: " .. name .. " (" .. tostring(err) .. ")"
  end

  _G.io = nil
  _G.os = {
    clock = originalOS.clock,
    date = originalOS.date,
    difftime = originalOS.difftime,
    time = originalOS.time,
  }
  _G.debug = nil
  _G.ffi = nil
  _G.package = nil
  _G.loadfile = nil
  _G.dofile = nil
  _G.include = includeBundleFile
  _G.require = function(name)
    if name == "ffi" or name == "io" or name == "os" or name == "debug" or name == "package" then
      sandboxError(name .. " library is disabled")
    end
    if not validModuleName(name) then
      sandboxError("module name is invalid")
    end
    local cached = moduleCache[name]
    if cached ~= nil then return cached end
    local ok, result = pcall(originalRequire, name)
    if not ok then error(result, 2) end
    if result == nil then result = true end
    moduleCache[name] = result
    return result
  end
end

local registered = {}
local scriptName = tostring(entry):gsub("^.*[/\\]", ""):gsub("%.[^%.]*$", "")
local aegisub = { lua_automation_version = 4 }
local nativeIpairs = ipairs
ipairs = function(value)
  if type(value) ~= "userdata" then return nativeIpairs(value) end
  local index = 0
  return function()
    index = index + 1
    local item = value[index]
    if item ~= nil then return index, item end
  end, value, 0
end
local activeMacroMode = mode == "macro"
local dialogRequestID = 0
local undoPoint = ""
local macroInput = nil
local validationQueryActive = false

local function macroHostRequest(message, waitForReply)
  if validationQueryActive and message.type ~= "textExtents" then
    error("Automation validation cannot request host input or output", 2)
  end
  emitProtocolMessage(message)
  if not waitForReply then return nil end
  local responseLine = hostIO.stdin:read("*l")
  if not responseLine then error("Automation host closed the macro channel", 2) end
  local loader, loadError = loadstring("return " .. responseLine, "=Automation host response")
  if not loader then error(loadError, 2) end
  return loader()
end

local function progress(kind, value, message)
  macroHostRequest({ type = "progress", kind = kind, value = tonumber(value) or 0, message = tostring(message or "") }, false)
end

aegisub.progress = {
  set = function(value) progress("set", value, "") end,
  task = function(value) progress("task", 0, value) end,
  title = function(value) progress("title", 0, value) end,
  is_cancelled = function()
    return macroHostRequest({ type = "poll" }, true) == true
  end,
}
aegisub.debug = { out = function(...) macroHostRequest({ type = "log", message = string.format(...) }, false) end }
aegisub.log = function(...) macroHostRequest({ type = "log", message = string.format(...) }, false) end
aegisub.gettext = function(value) return value end
tr = aegisub.gettext
aegisub.set_undo_point = function(value)
  if validationQueryActive then error("Attempt to set an undo point in a context where it makes no sense to do so.", 2) end
  undoPoint = tostring(value or "")
end
aegisub.cancel = function(message) error("__NNK_AUTOMATION_CANCELLED__: " .. tostring(message or ""), 0) end
aegisub.dialog = { display = function(controls, buttons, title)
  dialogRequestID = dialogRequestID + 1
  local defaultButtons = buttons == nil
  local response = macroHostRequest({
    type = "dialog", requestId = tostring(dialogRequestID), title = tostring(title or ""),
    controls = controls or {}, buttons = buttons or { "OK", "Cancel" }, defaultButtons = defaultButtons,
  }, true)
  if type(response) ~= "table" then error("Automation dialog response is invalid", 2) end
  local pressed = tostring(response.button or "Cancel")
  local result = pressed
  if pressed:lower() == "cancel" then
    result = false
  elseif defaultButtons and pressed == "OK" then
    result = ""
  end
  return result, response.values or {}
end }
local function fileDialog(kind, options)
  dialogRequestID = dialogRequestID + 1
  local response = macroHostRequest({ type = kind, requestId = tostring(dialogRequestID), options = options or {} }, true)
  return type(response) == "table" and response.values and response.values.path or nil
end
aegisub.dialog.open = function(options) return fileDialog("fileOpen", options) end
aegisub.dialog.save = function(options) return fileDialog("fileSave", options) end
function aegisub.register_filter(name, description, priority, run)
  if type(name) ~= "string" or name == "" then error("filter name must be a non-empty string", 2) end
  if type(description) ~= "string" then error("filter description must be a string", 2) end
  if type(priority) ~= "number" then error("filter priority must be a number", 2) end
  if type(run) ~= "function" then error("filter processing function must be a function", 2) end
  -- Filters are intentionally inert in this macro-only host. Registration is
  -- accepted so upstream scripts which also expose a macro can load unchanged.
end
function aegisub.register_macro(name, description, run, validate, active)
  if type(name) ~= "string" or name == "" then error("macro name must be a non-empty string", 2) end
  if type(description) ~= "string" then error("macro description must be a string", 2) end
  if type(run) ~= "function" then error("macro processing function must be a function", 2) end
  for _, macro in ipairs(registered) do
    if macro.name == name then
      error("A macro named '" .. name .. "' is already defined in script '" .. scriptName .. "'", 2)
    end
  end
  registered[#registered + 1] = {
    name = name,
    description = description,
    run = run,
    validate = type(validate) == "function" and validate or nil,
    active = type(active) == "function" and active or nil,
  }
end

function aegisub.video_size()
  local size = macroInput and macroInput.videoSize
  if type(size) ~= "table" or tonumber(size.width) == nil or tonumber(size.height) == nil then return nil end
  local width, height = tonumber(size.width), tonumber(size.height)
  if width <= 0 or height <= 0 then return nil end
  return width, height, width / height, tonumber(size.type) or 0
end

local function overrideText(text, tags)
  if not next(tags) then return text end
  local chunks, cursor = {}, 1
  while cursor <= #text + 1 do
    local inserted = tags[cursor - 1]
    if inserted then chunks[#chunks + 1] = inserted end
    if cursor > #text then break end
    local width = 1
    local byte = text:byte(cursor)
    if byte and byte >= 240 then width = 4 elseif byte and byte >= 224 then width = 3 elseif byte and byte >= 192 then width = 2 end
    chunks[#chunks + 1] = text:sub(cursor, cursor + width - 1)
    cursor = cursor + width
  end
  return table.concat(chunks)
end

local function splitOverrideTags(block)
  local tags, start = {}, 1
  local depth = 0
  -- Match AssDialogueBlockOverride::ParseTags: nested transform tags stay in one token.
  for position = 2, #block do
    local character = block:sub(position, position)
    if depth > 0 then
      if character == ")" then depth = depth - 1 end
    elseif character == "\\" then
      tags[#tags + 1] = block:sub(start, position - 1)
      start = position
    elseif character == "(" then
      depth = depth + 1
    end
  end
  if #block > 0 then tags[#tags + 1] = block:sub(start) end
  return tags
end

local function integerTagParameter(parameter)
  if parameter:sub(1, 1) == "(" then parameter = parameter:sub(2) end
  local amount = parameter:match("^%s*([+-]?%d+)")
  return tonumber(amount) or 0
end

function aegisub.parse_karaoke_data(line)
  if type(line) ~= "table" or tostring(line.class or ""):lower() ~= "dialogue" then
    error("Subtitle line must be a dialogue line", 2)
  end
  local startTime = tonumber(line.start_time) or 0
  local syllables = { [0] = {
    duration = 0, start_time = 0, end_time = 0, tag = "", text = "", text_stripped = "",
  } }
  local current = { start_time = startTime, duration = 0, tag = "\\k", text = "", overrides = {} }
  local function flush()
    syllables[#syllables + 1] = {
      duration = current.duration,
      start_time = current.start_time - startTime,
      end_time = current.start_time + current.duration - startTime,
      tag = current.tag,
      text = overrideText(current.text, current.overrides),
      text_stripped = current.text,
    }
  end
  local function addOverride(block)
    if block ~= "" then
      local key = #current.text
      current.overrides[key] = (current.overrides[key] or "") .. block
    end
  end
  local source = tostring(line.text or "")
  local drawingMode = 0
  local cursor = 1
  while cursor <= #source do
    if source:sub(cursor, cursor) == "{" then
      local close = source:find("}", cursor + 1, true)
      if close then
        local block = source:sub(cursor + 1, close - 1)
        local plainOverrides = {}
        for _, token in ipairs(splitOverrideTags(block)) do
          if token:sub(1, 1) ~= "\\" then
            if token ~= "" then plainOverrides[#plainOverrides + 1] = token end
          else
            local name = token:match("^(\\ko)") or token:match("^(\\kf)")
              or token:match("^(\\K)") or token:match("^(\\k)")
            if name then
              local parameter = token:sub(#name + 1)
              addOverride(#plainOverrides > 0 and "{" .. table.concat(plainOverrides) .. "}" or "")
              plainOverrides = {}
              if current.duration > 0 or current.text ~= "" then
                flush()
                current.text, current.overrides = "", {}
              end
              if name == "\\K" then name = "\\kf" end
              current.tag = name
              current.start_time = current.start_time + current.duration
              current.duration = integerTagParameter(parameter) * 10
            else
              local isDrawingTag = token:sub(1, 2) == "\\p" and not token:sub(3, 3):match("%a")
              if isDrawingTag then drawingMode = integerTagParameter(token:sub(3)) end
              plainOverrides[#plainOverrides + 1] = token
            end
          end
        end
        if #plainOverrides > 0 then addOverride("{" .. table.concat(plainOverrides) .. "}") end
        cursor = close + 1
      else
        current.text = current.text .. source:sub(cursor)
        break
      end
    else
      local nextBrace = source:find("{", cursor, true)
      local plain = source:sub(cursor, nextBrace and nextBrace - 1 or #source)
      if drawingMode ~= 0 then
        addOverride(plain)
      else
        current.text = current.text .. plain
      end
      cursor = nextBrace or (#source + 1)
    end
  end
  flush()
  return syllables
end

function aegisub.text_extents(style, text)
  if type(style) ~= "table" or type(text) ~= "string" then error("text_extents expects a style and string", 2) end
  dialogRequestID = dialogRequestID + 1
  local response = macroHostRequest({
    type = "textExtents", requestId = tostring(dialogRequestID), style = style, text = text,
  }, true)
  if type(response) ~= "table" then error("Automation text metrics response is invalid", 2) end
  local width, height, descent, extlead = tonumber(response.width), tonumber(response.height), tonumber(response.descent), tonumber(response.extlead)
  if not width or not height or not descent or not extlead then error("Automation text metrics response is incomplete", 2) end
  return width, height, descent, extlead
end

_G.aegisub = aegisub
chunk()

if mode == "inspect" then
  local macros = {}
  for _, macro in ipairs(registered) do
    macros[#macros + 1] = {
      name = macro.name,
      description = macro.description,
      hasValidation = macro.validate ~= nil,
      hasActive = macro.active ~= nil,
    }
  end
  emitProtocolMessage({
    type = "registered",
    metadata = {
      name = type(script_name) == "string" and script_name ~= "" and script_name or scriptName,
      description = type(script_description) == "string" and script_description or "",
      author = type(script_author) == "string" and script_author or "",
      version = type(script_version) == "string" and script_version or "",
    },
    macros = macros,
  })
elseif mode == "macro" then
  local inputChunk, inputError = originalLoadFile(inputPath)
  if not inputChunk then error(inputError, 0) end
  macroInput = inputChunk()
  if type(macroInput) ~= "table" then error("Automation macro input must be a table", 0) end
  local requestedName = tostring(macroInput.macroName or "")
  local selectedMacro = nil
  for _, macro in ipairs(registered) do
    if macro.name == requestedName then selectedMacro = macro; break end
  end
  if not selectedMacro then error("Automation macro is not registered: " .. requestedName, 0) end

  local lines = macroInput.lines or {}
  local lineIDs = setmetatable({}, { __mode = "k" })
  for _, line in ipairs(lines) do
    if type(line) == "table" then
      lineIDs[line] = line._nnk_id
      line._nnk_id = nil
    end
  end
  -- Match Aegisub's indexed ASSFile contract: reads are snapshots and edits
  -- reach the subtitle file only after assigning the whole line back.
  local function copyLine(line)
    if type(line) ~= "table" then return line end
    local copy = {}
    for key, value in pairs(line) do
      if type(value) == "table" then
        local nested = {}
        for nestedKey, nestedValue in pairs(value) do nested[nestedKey] = nestedValue end
        copy[key] = nested
      else
        copy[key] = value
      end
    end
    return copy
  end
  local function newSubtitlesProxy(readOnly)
    local subtitles = newproxy(true)
    local subsMeta = getmetatable(subtitles)
    local function requireWritable()
      if readOnly then error("Attempt to modify subtitles in read-only feature context.", 3) end
    end
    subsMeta.__len = function() return #lines end
    subsMeta.__index = function(_, key)
      if key == "n" then return #lines end
      if key == "script_resolution" then return function()
        local width, height = 0, 0
        for _, row in ipairs(lines) do
          if type(row) == "table" and row.class == "info" then
            local keyName = tostring(row.key or ""):lower()
            local value = tonumber(row.value) or 0
            if keyName == "playresx" then width = math.floor(value) end
            if keyName == "playresy" then height = math.floor(value) end
          end
        end
        if width == 0 and height == 0 then width, height = 384, 288
        elseif width == 0 then width = height == 1024 and 1280 or math.floor(height * 4 / 3)
        elseif height == 0 then height = width == 1280 and 1024 or math.floor(width * 3 / 4) end
        return width, height
      end end
      if type(key) == "number" then return copyLine(lines[key]) end
      if key == "append" then return function(first, second)
        requireWritable()
        local line = second == nil and first or second
        if type(line) ~= "table" then error("subs.append expects a subtitle line", 2) end
        lines[#lines + 1] = line
      end end
      if key == "insert" then return function(first, second, third)
        requireWritable()
        local index, line = first, second
        if type(first) == "userdata" then index, line = second, third end
        if type(index) ~= "number" or type(line) ~= "table" then error("subs.insert expects an index and subtitle line", 2) end
        table.insert(lines, math.max(1, math.min(#lines + 1, math.floor(index))), line)
      end end
      if key == "delete" then return function(first, second)
        requireWritable()
        local index = type(first) == "number" and first or second
        if type(index) ~= "number" or index < 1 or index > #lines then error("subs.delete index is out of range", 2) end
        table.remove(lines, index)
      end end
      if key == "deleterange" then return function(first, second, third)
        requireWritable()
        local startIndex, endIndex = first, second
        if type(first) == "userdata" then startIndex, endIndex = second, third end
        if type(startIndex) ~= "number" or type(endIndex) ~= "number" then error("subs.deleterange expects a range", 2) end
        for index = math.min(#lines, math.floor(endIndex)), math.max(1, math.floor(startIndex)), -1 do table.remove(lines, index) end
      end end
      return nil
    end
    subsMeta.__newindex = function(_, key, value)
      requireWritable()
      if key == "n" then
        if type(value) ~= "number" or value < 0 then error("subs.n must be a non-negative number", 2) end
        while #lines > value do table.remove(lines) end
        while #lines < value do lines[#lines + 1] = { class = "dialogue", text = "" } end
      elseif type(key) == "number" then
        if key == 0 then
          local replacement = copyLine(value)
          lines[#lines + 1] = replacement
          return
        elseif key < 0 then
          local insertion = -key
          if insertion < 1 or insertion % 1 ~= 0 or insertion > #lines + 1 then error("subs index is out of range", 2) end
          table.insert(lines, insertion, copyLine(value))
          return
        end
        if key % 1 ~= 0 or key > #lines + 1 then error("subs index is out of range", 2) end
        local previous = lines[key]
        local eventID = type(previous) == "table" and lineIDs[previous] or nil
        local replacement = copyLine(value)
        lines[key] = replacement
        if eventID ~= nil and type(replacement) == "table" then lineIDs[replacement] = eventID end
      else
        error("unsupported subs field: " .. tostring(key), 2)
      end
    end
    return subtitles
  end
  local subtitles = newSubtitlesProxy(false)
  local querySubtitles = newSubtitlesProxy(true)

  local selection = macroInput.selection or {}
  local active = macroInput.active or 0
  local selectedLineIDs = {}
  for index, selectedIndex in ipairs(selection) do
    local selectedLine = type(selectedIndex) == "number" and lines[selectedIndex] or nil
    selectedLineIDs[index] = type(selectedLine) == "table" and lineIDs[selectedLine] or nil
  end
  local activeLine = type(active) == "number" and lines[active] or nil
  local activeLineID = type(activeLine) == "table" and lineIDs[activeLine] or nil
  if macroInput.checkActive == true or macroInput.checkValidation == true then
    local output = {}
    local callbackActive = macroInput.active
    local function copySelection()
      local copied = {}
      for index, selectedIndex in ipairs(selection) do copied[index] = selectedIndex end
      return copied
    end
    if macroInput.checkValidation == true then
      local valid, help = true, ""
      if selectedMacro.validate then
        validationQueryActive = true
        local ok, result, validationHelp = pcall(selectedMacro.validate, querySubtitles, copySelection(), callbackActive)
        validationQueryActive = false
        valid = ok and not not result
        if not ok then help = tostring(result)
        else help = tostring(validationHelp or "") end
      end
      output.macroEnabled = valid
      output.macroHelp = help
    end
    if macroInput.checkActive == true then
      local isActive = false
      if selectedMacro.active then
        validationQueryActive = true
        local ok, result = pcall(selectedMacro.active, querySubtitles, copySelection(), callbackActive)
        validationQueryActive = false
        isActive = ok and not not result
      end
      output.macroActive = isActive
    end
    emitProtocolMessage({ type = "result", output = output })
  else
    if selectedMacro.validate then
      local valid, help = selectedMacro.validate(subtitles, selection, active)
      if not valid then error("Automation macro validation failed: " .. tostring(help or ""), 0) end
    end
    local returnedSelection, returnedActive = selectedMacro.run(subtitles, selection, active)
    if type(returnedSelection) ~= "table" then
      returnedSelection = {}
      for _, selectedID in ipairs(selectedLineIDs) do
        if selectedID ~= nil then
          for index, line in ipairs(lines) do
            if lineIDs[line] == selectedID then returnedSelection[#returnedSelection + 1] = index; break end
          end
        end
      end
    end
    if returnedActive == nil then
      returnedActive = 0
      if activeLineID ~= nil then
        for index, line in ipairs(lines) do
          if lineIDs[line] == activeLineID then returnedActive = index; break end
        end
      end
    end
    local outputLines = {}
    for index, line in ipairs(lines) do
      if type(line) ~= "table" then error("Automation macro returned an invalid subtitle line", 0) end
      local resultLine = {}
      for key, value in pairs(line) do resultLine[key] = value end
      if lineIDs[line] ~= nil then resultLine._nnk_id = lineIDs[line] end
      outputLines[index] = resultLine
    end
    emitProtocolMessage({ type = "result", output = {
      lines = outputLines,
      selection = returnedSelection or selection,
      active = returnedActive,
      undoPoint = undoPoint,
    } })
  end
end
