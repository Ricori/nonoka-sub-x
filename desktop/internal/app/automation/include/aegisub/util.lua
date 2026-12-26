-- Copyright (c) 2005-2010, Niels Martin Hansen, Rodrigo Braz Monteiro
-- Copyright (c) 2013, Thomas Goyne <plorkyeran@aegisub.org>
-- Ported from automation/include/aegisub/util.moon at Aegisub commit
-- f437ba4f547fdb0e02432f1c45a4da25e51035f8.
--
-- Permission to use, copy, modify, and distribute this software for any
-- purpose with or without fee is hereby granted, provided that the above
-- copyright notice and this permission notice appear in all copies.
--
-- THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
-- WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
-- MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
-- ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
-- WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
-- ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
-- OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

local floor, abs, format = math.floor, math.abs, string.format

local function copy(source)
	local result = {}
	for key, value in pairs(source) do result[key] = value end
	return result
end

local function deep_copy(source)
	local seen = {}
	local function clone(value)
		if type(value) ~= "table" then return value end
		if seen[value] then return seen[value] end
		local result = {}
		seen[value] = result
		for key, child in pairs(value) do result[clone(key)] = clone(child) end
		return result
	end
	return clone(source)
end

local function ass_color(red, green, blue)
	return format("&H%02X%02X%02X&", blue, green, red)
end

local function ass_alpha(alpha)
	return format("&H%02X&", alpha)
end

local function ass_style_color(red, green, blue, alpha)
	return format("&H%02X%02X%02X%02X", alpha, blue, green, red)
end

local function extract_color(value)
	local alpha, blue, green, red = value:match("&H(%x%x)(%x%x)(%x%x)(%x%x)")
	if alpha then return tonumber(red, 16), tonumber(green, 16), tonumber(blue, 16), tonumber(alpha, 16) end
	blue, green, red = value:match("&H(%x%x)(%x%x)(%x%x)&")
	if blue then return tonumber(red, 16), tonumber(green, 16), tonumber(blue, 16), 0 end
	alpha = value:match("&H(%x%x)&")
	if alpha then return 0, 0, 0, tonumber(alpha, 16) end
	red, green, blue, alpha = value:match("#(%x%x)(%x?%x?)(%x?%x?)(%x?%x?)")
	if red then return tonumber(red, 16), tonumber(green, 16) or 0, tonumber(blue, 16) or 0, tonumber(alpha, 16) or 0 end
	return nil, nil, nil, nil
end

local function alpha_from_style(color)
	local _, _, _, alpha = extract_color(color)
	return ass_alpha(alpha or 0)
end

local function color_from_style(color)
	local red, green, blue = extract_color(color)
	return ass_color(red or 0, green or 0, blue or 0)
end

local function HSV_to_RGB(hue, saturation, value)
	local red, green, blue
	if saturation == 0 then
		red = math.max(0, math.min(255, value * 255))
		green, blue = red, red
	else
		hue = abs(hue) % 360
		local sector = floor(hue / 60)
		local fraction = hue / 60 - sector
		local p = value * (1 - saturation)
		local q = value * (1 - fraction * saturation)
		local t = value * (1 - (1 - fraction) * saturation)
		if sector == 0 then red, green, blue = value * 255, t * 255, p * 255
		elseif sector == 1 then red, green, blue = q * 255, value * 255, p * 255
		elseif sector == 2 then red, green, blue = p * 255, value * 255, t * 255
		elseif sector == 3 then red, green, blue = p * 255, q * 255, value * 255
		elseif sector == 4 then red, green, blue = t * 255, p * 255, value * 255
		elseif sector == 5 then red, green, blue = value * 255, p * 255, q * 255
		else error("math.floor(H % 360 / 60) should be [0, 6), is " .. tostring(sector) .. "?") end
	end
	return red, green, blue
end

local function HSL_to_RGB(hue, saturation, luminance)
	hue = abs(hue) % 360
	saturation = math.max(0, math.min(1, saturation))
	luminance = math.max(0, math.min(1, luminance))
		if saturation == 0 then
			local gray = floor(luminance * 255 + 0.5)
			return gray, gray, gray
		end
	local q = luminance < 0.5 and luminance * (1 + saturation) or luminance + saturation - luminance * saturation
	local p = 2 * luminance - q
	local function component(t)
		if t < 0 then t = t + 1 elseif t > 1 then t = t - 1 end
		if t < 1 / 6 then return p + (q - p) * 6 * t end
		if t < 1 / 2 then return q end
		if t < 2 / 3 then return p + (q - p) * (2 / 3 - t) * 6 end
		return p
	end
	return floor(component(hue / 360 + 1 / 3) * 255 + 0.5),
		floor(component(hue / 360) * 255 + 0.5),
		floor(component(hue / 360 - 1 / 3) * 255 + 0.5)
end

local function trim(value)
	return (value:gsub("^%s*(.-)%s*$", "%1"))
end

local function headtail(value)
	local head, tail = value:match("(.-)%s+(.*)")
	if head then return head, tail end
	return value, ""
end

local function words(value)
	return function()
		if value == "" then return nil end
		local head, tail = headtail(value)
		value = tail
		return head
	end
end

local function clamp(value, minimum, maximum)
	if value < minimum then return minimum elseif value > maximum then return maximum end
	return value
end

local function interpolate(percent, first, last)
	if percent <= 0 then return first elseif percent >= 1 then return last end
	return percent * (last - first) + first
end

local function interpolate_color(percent, first, last)
	local r1, g1, b1 = extract_color(first)
	local r2, g2, b2 = extract_color(last)
	return ass_color(interpolate(percent, r1, r2), interpolate(percent, g1, g2), interpolate(percent, b1, b2))
end

local function interpolate_alpha(percent, first, last)
	local _, _, _, a1 = extract_color(first)
	local _, _, _, a2 = extract_color(last)
	return ass_alpha(interpolate(percent, a1, a2))
end

return {
	copy = copy, deep_copy = deep_copy, ass_color = ass_color, ass_alpha = ass_alpha,
	ass_style_color = ass_style_color, extract_color = extract_color,
	alpha_from_style = alpha_from_style, color_from_style = color_from_style,
	HSV_to_RGB = HSV_to_RGB, HSL_to_RGB = HSL_to_RGB, trim = trim,
	headtail = headtail, words = words, clamp = clamp, interpolate = interpolate,
	interpolate_color = interpolate_color, interpolate_alpha = interpolate_alpha,
}
