import assert from "node:assert/strict";
import test from "node:test";

import { exportAssDocument, importAssDocument } from "../src/subtitles/sharedDocument.ts";
import { aegVideoPointToPlayRes } from "../src/aeg-editor/aegVideoLayout.ts";
import { aegCrossCoordinateText, aegCrossEventVisibleAtFrame } from "../src/aeg-editor/aegCrossPosition.ts";
import { setAegVideoPosition } from "../src/aeg-editor/aegWorkspace.ts";
import { aegVideoFrameStartTime } from "../src/aeg-editor/lib/media.ts";

const sourceWith = text => [
  "[Script Info]", "ScriptType: v4.00+", "PlayResX: 1280", "PlayResY: 720", "",
  "[V4+ Styles]",
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
  "Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1", "",
  "[Events]",
  "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,," + text,
].join("\n") + "\n";

test("Cross 双击平移 move 两端与 org，保留原时间参数并通过一次提交写回", () => {
  const document = importAssDocument(sourceWith("{\\move(100,200,300,400,500,1200)\\org(50,60)}字幕"));
  const [event] = document.events;
  let beforeCommitCount = 0;

  setAegVideoPosition(document, event.id, { x: 400, y: 300 }, {
    playRes: { x: 1280, y: 720 }, displayWidth: 1280,
    beforeCommit: () => { beforeCommitCount++; },
  });

  assert.equal(event.text, "{\\move(400,300,600,500,500,1200)\\org(350,160)}字幕");
  assert.equal(beforeCommitCount, 1, "move 与 org 同属一个positioning提交");
  const saved = exportAssDocument(document);
  assert.equal(exportAssDocument(importAssDocument(saved)), saved, "保存并重新读取后保留相同 ASS");
});

test("没有正时间参数的 move 以四参数形式写回", () => {
  const document = importAssDocument(sourceWith("{\\move(100,200,300,400)}字幕"));
  const [event] = document.events;
  setAegVideoPosition(document, event.id, { x: 400, y: 300 }, {
    playRes: { x: 1280, y: 720 }, displayWidth: 1280,
  });
  assert.equal(event.text, "{\\move(400,300,600,500)}字幕");

  const trailingText = importAssDocument(sourceWith("{\\move(100,200,300,400) note}字幕"));
  const trailingEvent = trailingText.events[0];
  setAegVideoPosition(trailingText, trailingEvent.id, { x: 400, y: 300 }, {
    playRes: { x: 1280, y: 720 }, displayWidth: 1280,
  });
  assert.equal(trailingEvent.text, "{\\move(400,300,600,500)}字幕",
    "Aeg's ASS override tokenizer still reads move endpoints when the parameter block has a suffix");

  const moveTimeSuffix = importAssDocument(sourceWith("{\\move(100,200,300,400) 500}字幕"));
  const timedEvent = moveTimeSuffix.events[0];
  setAegVideoPosition(moveTimeSuffix, timedEvent.id, { x: 400, y: 300 }, {
    playRes: { x: 1280, y: 720 }, displayWidth: 1280,
  });
  assert.equal(timedEvent.text, "{\\move(400,300,600,500,500,0)}字幕",
    "the native parser reads a positive time stored after the closing parenthesis");
});

test("单一正文中间 pos 原位更新，ASS 保存重开不新增定位标签", () => {
  const document = importAssDocument(sourceWith("Before{\\pos(100,200)}after"));
  const [event] = document.events;

  const updated = setAegVideoPosition(document, event.id, { x: 150, y: 250 }, {
    playRes: { x: 1280, y: 720 }, displayWidth: 1280,
  });

  assert.ok(updated);
  assert.equal(event.text, "Before{\\pos(150,250)}after");
  const reopened = importAssDocument(exportAssDocument(document));
  assert.equal(reopened.events[0].text, event.text);
  assert.equal((reopened.events[0].text.match(/\\pos\(/g) ?? []).length, 1);

  const decimal = importAssDocument(sourceWith("Before{\\pos(100.5,200.25)}after"));
  const decimalEvent = decimal.events[0];
  setAegVideoPosition(decimal, decimalEvent.id, { x: 150.75, y: 250.5 }, {
    playRes: { x: 1280, y: 720 }, displayWidth: 1920,
  });
  assert.equal(decimalEvent.text, "Before{\\pos(150.75,250.5)}after");

  const adjacentTag = importAssDocument(sourceWith("Before{\\pos(100,200)  \\an2}after"));
  const adjacentEvent = adjacentTag.events[0];
  setAegVideoPosition(adjacentTag, adjacentEvent.id, { x: 150, y: 250 }, {
    playRes: { x: 1280, y: 720 }, displayWidth: 1280,
  });
  assert.equal(adjacentEvent.text, "Before{\\pos(150,250)  \\an2}after",
    "updating one static body position preserves whitespace before neighboring tags");

  const upperCase = importAssDocument(sourceWith("Before{\\POS(100,200)}after"));
  const upperCaseEvent = upperCase.events[0];
  setAegVideoPosition(upperCase, upperCaseEvent.id, { x: 150, y: 250 }, {
    playRes: { x: 1280, y: 720 }, displayWidth: 1280,
  });
  assert.equal(upperCaseEvent.text, "{\\pos(150,250)}Before{\\POS(100,200)}after",
    "the body-position NNK exception recognizes only the fixed source's lowercase tag");
});

test("开头编码覆写按原生方式合并定位", () => {
  const document = importAssDocument(sourceWith("{\\fe128}Caption"));
  const event = document.events[0];

  setAegVideoPosition(document, event.id, { x: 700, y: 700 }, {
    playRes: { x: 1280, y: 720 }, displayWidth: 1280,
  });

  assert.equal(event.text, "{\\fe128\\pos(700,700)}Caption");
  const reopened = importAssDocument(exportAssDocument(document));
  assert.equal(reopened.events[0].text, event.text);
});

test("Cross 默认锚点继承 style alignment/margins，org 与目标一起平移", () => {
  const document = importAssDocument(sourceWith("{\\org(50,60)}字幕"));
  const [event] = document.events;
  event.fields.style = "default";
  setAegVideoPosition(document, event.id, { x: 700, y: 700 }, {
    playRes: { x: 1280, y: 720 }, displayWidth: 1280,
  });

  assert.equal(event.text, "{\\pos(700,700)\\org(110,50)}字幕",
    "Default bottom-center 的样式边距给出(640,710)起点，delta=(60,-10)");
});

test("Cross 把 SSA V4 样式对齐转换为 ASS 3×3 对齐", () => {
  const legacySource = sourceWith("{\\org(50,60)}字幕")
    .replace("[V4+ Styles]", "[V4 Styles]")
    .replace(
      "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
      "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, TertiaryColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, AlphaLevel, Encoding",
    )
    .replace(
      "Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1",
      "Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,1,2,0,10,10,10,10,0,1",
    );
  const document = importAssDocument(legacySource);
  const event = document.events[0];
  setAegVideoPosition(document, event.id, { x: 700, y: 700 }, {
    playRes: { x: 1280, y: 720 }, displayWidth: 1280,
  });
  assert.equal(event.text, "{\\pos(700,700)\\org(110,400)}字幕",
    "legacy Alignment=10 maps to ASS center-middle alignment 5 before computing the delta");
});

test("Cross defaults missing Style names and Event Style fields safely", () => {
  const source = sourceWith("{\\org(50,60)}字幕");
  const noEventStyle = importAssDocument(source
    .replace("Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      "Format: Layer, Start, End, Name, MarginL, MarginR, MarginV, Effect, Text")
    .replace("Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,",
      "Dialogue: 0,0:00:01.00,0:00:02.00,,0,0,0,,"));
  const eventWithoutStyle = noEventStyle.events[0];
  setAegVideoPosition(noEventStyle, eventWithoutStyle.id, { x: 700, y: 700 }, {
    playRes: { x: 1280, y: 720 }, displayWidth: 1280,
  });
  assert.equal(eventWithoutStyle.text, "{\\pos(700,700)\\org(110,40)}字幕");

  const noStyleName = importAssDocument(source
    .replace("Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
      "Format: Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding")
    .replace("Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1",
      "Style: Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1"));
  const eventWithUnmatchedStyle = noStyleName.events[0];
  setAegVideoPosition(noStyleName, eventWithUnmatchedStyle.id, { x: 700, y: 700 }, {
    playRes: { x: 1280, y: 720 }, displayWidth: 1280,
  });
  assert.equal(eventWithUnmatchedStyle.text, "{\\pos(700,700)\\org(110,40)}字幕");
});

test("Cross 坐标映射和序列化遵循显示宽度与向零截断规则", () => {
  assert.deepEqual(aegVideoPointToPlayRes({ x: 600, y: 450 }, { width: 1920, height: 1080 }, { x: 1280, y: 720 }),
    { x: 400, y: 300 });
  assert.equal(aegCrossCoordinateText({ x: -10.9, y: 20.9 }, 1280, 1280), "-10,20");
  assert.equal(aegCrossCoordinateText({ x: -10.9, y: 20.9 }, 1920, 1280), "-10.9,20.9");

  const document = importAssDocument(sourceWith("{\\pos(-10.9,20.9)\\org(0,0)}字幕"));
  const [event] = document.events;
  setAegVideoPosition(document, event.id, { x: 0.9, y: 0.9 }, {
    playRes: { x: 1280, y: 720 }, displayWidth: 1280,
  });
  assert.equal(event.text, "{\\pos(0,0)\\org(11,-20)}字幕");

  const precise = importAssDocument(sourceWith("{\\pos(-10,20)\\org(0,0)}字幕"));
  const [preciseEvent] = precise.events;
  setAegVideoPosition(precise, preciseEvent.id, { x: 0.875, y: 10.125 }, {
    playRes: { x: 1280, y: 720 }, displayWidth: 1920,
  });
  assert.equal(preciseEvent.text, "{\\pos(0.875,10.125)\\org(10.875,-9.875)}字幕");
});

test("Cross 活动行可见性按当前帧与 START/END 边界判断，不把视频末帧外的行夹回可见", () => {
  const frameTimes = [0, 0.04, 0.08, 0.12];
  assert.equal(aegCrossEventVisibleAtFrame(frameTimes, 0, 0, 0), false,
    "End=0 follows native END(ms-1) and falls before the first video frame");
  assert.equal(aegCrossEventVisibleAtFrame(frameTimes, 0.05, 0.10, 0.04), false);
  assert.equal(aegCrossEventVisibleAtFrame(frameTimes, 0.05, 0.10, 0.08), true);
  assert.equal(aegCrossEventVisibleAtFrame(frameTimes, 0.05, 0.10, null), false,
    "a logical playhead cannot stand in for a browser-presented frame while a seek is pending");
  assert.equal(aegCrossEventVisibleAtFrame(frameTimes, 0.05, 0.08, 0.08), false,
    "END lookup is inclusive through its native END frame");
  assert.equal(aegCrossEventVisibleAtFrame(frameTimes, 2, 3, 0.12), false);
  assert.equal(aegCrossEventVisibleAtFrame([], 0, 1, 0), false);

  const standardFrameTimes = Array.from({ length: 96 }, (_, index) => index / 24);
  const displayedStartBoundary = aegVideoFrameStartTime(standardFrameTimes, 1);
  assert.equal(displayedStartBoundary, 0.979,
    "the presented-frame adapter reports the frame interval's START boundary, not its PTS");
  assert.equal(aegCrossEventVisibleAtFrame(standardFrameTimes, 1, 2, displayedStartBoundary), true,
    "the just-presented frame at a Subtitle START is visible to Cross");
  assert.equal(aegCrossEventVisibleAtFrame(standardFrameTimes, 1.05, 2, displayedStartBoundary), false,
    "using the presented START boundary still rejects a row that starts on a later frame");
});
