-- Derived from Aegisub automation/include/aegisub/unicode.moon.
-- Copyright (c) 2007, Niels Martin Hansen, Rodrigo Braz Monteiro
-- All rights reserved.
--
-- Redistribution and use in source and binary forms, with or without
-- modification, are permitted provided that the following conditions are met:
--
--   * Redistributions of source code must retain the above copyright notice,
--     this list of conditions and the following disclaimer.
--   * Redistributions in binary form must reproduce the above copyright
--     notice, this list of conditions and the following disclaimer in the
--     documentation and/or other materials provided with the distribution.
--   * Neither the name of the Aegisub Group nor the names of its contributors
--     may be used to endorse or promote products derived from this software
--     without specific prior written permission.
--
-- THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
-- AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
-- IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
-- ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE
-- LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
-- CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
-- SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
-- INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
-- CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
-- ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
-- POSSIBILITY OF SUCH DAMAGE.

local unicode = {}

function unicode.charwidth(value, index)
  local byte = value:byte(index or 1)
  if not byte then return 1 end
  if byte < 128 then return 1 end
  if byte < 224 then return 2 end
  if byte < 240 then return 3 end
  return 4
end

function unicode.chars(value)
  local characterIndex = 0
  local byteIndex = 1
  return function()
    if byteIndex > #value then return nil end
    local start = byteIndex
    characterIndex = characterIndex + 1
    byteIndex = byteIndex + unicode.charwidth(value, byteIndex)
    return value:sub(start, byteIndex - 1), characterIndex
  end
end

function unicode.len(value)
  local count = 0
  for _ in unicode.chars(value) do count = count + 1 end
  return count
end

function unicode.codepoint(value)
  local byte = value:byte(1)
  if byte < 128 then return byte end
  local result, width
  if byte < 224 then result, width = byte - 192, 2
  elseif byte < 240 then result, width = byte - 224, 3
  else result, width = byte - 240, 4 end
  for index = 2, width do result = result * 64 + value:byte(index) - 128 end
  return result
end

return unicode
