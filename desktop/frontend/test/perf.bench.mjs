// Not a test: `node --import ./test/setup.mjs test/perf.bench.mjs` times the preview build
// for a large opened file and a large native document.
import { parseAssFile } from "../src/subtitles/ass/file.ts";
import { importAss } from "../src/subtitles/ass/import.ts";
import { writeImportedAss } from "../src/subtitles/ass/write.ts";
import { buildAssFrom } from "../src/subtitles/build.ts";
import { defaultEffectParams } from "../src/subtitles/effects.ts";
import { composeSheet } from "../src/subtitles/styles.ts";

const ts = s => {
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = (s % 60).toFixed(2).padStart(5, "0");
  return `${h}:${String(m).padStart(2, "0")}:${sec}`;
};
const head = [
  "[Script Info]", "ScriptType: v4.00+", "WrapStyle: 0", "PlayResX: 1920", "PlayResY: 1080", "",
  "[V4+ Styles]",
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
  "Style: JP,Arial,60,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,60,1",
  "Style: CN,Arial,70,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,20,1",
  "Style: Kara,Arial,50,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,8,10,10,20,1",
  "", "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
];
const events = [];
const N = 3000;
for (let i = 0; i < N; i++) {
  const t = i * 2;
  events.push(`Dialogue: 0,${ts(t)},${ts(t + 1.8)},JP,A,0,0,0,,{\\fad(100,100)}これは{\\c&H0000FF&}テスト{\\r}の台詞です${i}`);
  events.push(`Dialogue: 0,${ts(t)},${ts(t + 1.8)},CN,A,0,0,0,,这是{\\b1}测试{\\b0}的台词，稍微长一点让它折行看看效果如何${i}`);
}
for (let i = 0; i < 20000; i++) {
  events.push(`Dialogue: 2,${ts(i * 0.3)},${ts(i * 0.3 + 0.5)},Kara,,0,0,0,fx,{\\an5\\pos(${i % 1900},50)\\t(0,200,\\fscx120)}字`);
}
const text = [...head, ...events, ""].join("\r\n");

let t0 = performance.now();
const file = parseAssFile(text);
const imported = importAss(file);
console.log(`parse + import ${N * 2 + 20000} events: ${(performance.now() - t0).toFixed(0)} ms`);
const source = { segs: imported.segs, tracks: imported.tracks, trackMeta: imported.trackMeta, effects: [] };
const sheet = composeSheet(imported.styles);
for (let r = 0; r < 3; r++) {
  t0 = performance.now();
  const out = writeImportedAss(file, { passthrough: imported.passthrough }, source, imported.styles, sheet, { render: true });
  console.log(`opened file, preview build #${r + 1}: ${(performance.now() - t0).toFixed(0)} ms, ${(out.length / 1e6).toFixed(1)} MB`);
}

const segs = [];
for (let i = 0; i < 300; i++) segs.push({ t0: i * 2, t1: i * 2 + 1.8, ja: "これはテストの台詞です", zh: "这是测试的台词，稍微长一点让它折行看看效果如何" });
const nativeSheet = composeSheet(head.slice(0, 11).join("\n"));
const lane = style => ({ hidden: false, style });
for (const fx of [[], [{ id: "fx", templateId: "karaoke-particle", enabled: true, target: { scope: "all" }, params: defaultEffectParams("karaoke-particle") }]]) {
  const src = { segs, tracks: [], trackMeta: { name: "默认轨", ja: lane("JP"), zh: lane("CN") }, effects: fx };
  for (let r = 0; r < 2; r++) {
    t0 = performance.now();
    const out = buildAssFrom(src, nativeSheet);
    console.log(`native ${fx.length ? "with karaoke particles" : "plain"} #${r + 1}: ${(performance.now() - t0).toFixed(0)} ms, ${(out.length / 1e6).toFixed(1)} MB`);
  }
}
