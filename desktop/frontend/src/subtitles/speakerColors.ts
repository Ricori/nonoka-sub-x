import type { StyleSheet } from "./styles.ts";
import type { LaneMeta, SubtitleSource } from "./types.ts";

/**
 * 自动分离出的说话人轨，描边用各自的颜色（规则取自 FineSub 0.9.0 的 `subtitles/speaker_styles.py`）。
 *
 * 说得最多的人在默认轨，保持文档样式本来的样子；其余的人按轨道顺序取调色板，「其他1」「其他2」这些
 * 小轨一律灰色。只对还绑着写死的 origin / cn 的轨生效：用户给轨道换过样式，就以用户选的为准。
 * 颜色在拼 ASS 的那一刻才算，不写进文档，预览与导出是同一份。
 */

/** `nonoka_x.axis.DIARIZATION_TRACK_PREFIX` */
const DIARIZATION_TRACK = /^diar\d+$/;
/** `nonoka_x.axis.LANE` */
const SMALL_LANE = /^其他\d+$/;
const DEFAULT_STYLES = new Set(["origin", "cn"]);

/** RGB，都偏深，浅色的字压在上面看得清；上游的第一色留给默认轨。 */
const PALETTE = ["1E4E8C", "5B3A99", "8C1E3C", "1E6B3A", "8A5A1E", "1E7A7A", "9A2A7A", "111111"];
const GREY = "7A7A7A";
const OUTLINE_COLUMN = 5;

const assColor = (rgb: string) => `&H00${rgb.slice(4, 6)}${rgb.slice(2, 4)}${rgb.slice(0, 2)}`;

/** 每条说话人轨的描边色（RGB）；不是自动分离出来的轨没有。 */
export function speakerColors(source: SubtitleSource): Map<string, string> {
  const colors = new Map<string, string>();
  let next = 0;
  for (const track of source.tracks) {
    if (!track.id || !DIARIZATION_TRACK.test(track.id)) continue;
    colors.set(track.id, SMALL_LANE.test(track.name ?? "") ? GREY : PALETTE[next++ % PALETTE.length]);
  }
  return colors;
}

/** 样式表里加上每个颜色的那一份样式，轨道绑过去；没有要上色的轨时原样返回。 */
export function withSpeakerColors(source: SubtitleSource, sheet: StyleSheet): { source: SubtitleSource; sheet: StyleSheet } {
  const colors = speakerColors(source);
  if (!colors.size) return { source, sheet };
  const styleMap = { ...sheet.styleMap };
  const added: string[] = [];
  const colored = (meta: LaneMeta, trackName: string, color: string): LaneMeta => {
    const base = meta.style || "";
    if (!DEFAULT_STYLES.has(base) || meta.hidden) return meta;
    const line = sheet.stylesBlock.split("\n").find((item) => item.startsWith(`Style: ${base},`));
    if (!line) return meta;
    // 样式名里不能有逗号；重名的轨颜色不同，带上颜色就不会撞
    const name = `${base} ${trackName.replace(/,/g, " ")} ${color}`;
    if (!styleMap[name]) {
      const columns = line.slice("Style: ".length).split(",");
      columns[0] = name;
      columns[OUTLINE_COLUMN] = assColor(color);
      added.push(`Style: ${columns.join(",")}`);
      styleMap[name] = { ...sheet.styleMap[base], name, c3: assColor(color) };
    }
    return { ...meta, style: name };
  };
  const tracks = source.tracks.map((track) => {
    const color = track.id ? colors.get(track.id) : undefined;
    if (!color) return track;
    const name = track.name || track.id || "";
    return { ...track, ja: colored(track.ja, name, color), zh: colored(track.zh, name, color) };
  });
  if (!added.length) return { source, sheet };
  return {
    source: { ...source, tracks },
    sheet: {
      ...sheet, styleMap, styleNames: [...sheet.styleNames, ...added.map((line) => line.slice("Style: ".length).split(",")[0])],
      stylesBlock: `${sheet.stylesBlock.trimEnd()}\n${added.join("\n")}\n`,
    },
  };
}
