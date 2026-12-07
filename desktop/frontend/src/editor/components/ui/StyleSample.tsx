import { cssOf, parseAssColor } from '../../../subtitles/color';
import { styleFields } from '../../lib/styleEdit';

/** 用 CSS 近似画出一个样式的字体、颜色、描边和阴影；px 是字的显示大小 */
export function StyleSample({ name, text, px }: { name: string; text: string; px: number }) {
  const f = styleFields(name);
  const n = (key: string) => Number(f[key]) || 0;
  const k = px / (n("fontsize") || 70);
  const colour = (key: string) => cssOf(parseAssColor(f[key]));
  const boxed = n("borderstyle") === 3;
  const shadow = n("shadow") * k;
  return <span className="style-sample" style={{
    fontFamily: `"${f.fontname.replace(/^@/, "").replace(/["\\]/g, "\\$&")}", var(--font-ui)`,
    fontSize: px + "px",
    fontWeight: n("bold") ? 700 : 400,
    fontStyle: n("italic") ? "italic" : undefined,
    textDecoration: [n("underline") ? "underline" : "", n("strikeout") ? "line-through" : ""].join(" ").trim() || undefined,
    letterSpacing: n("spacing") * k + "px",
    color: colour("primarycolour"),
    WebkitTextStroke: boxed ? undefined : `${n("outline") * 2 * k}px ${colour("outlinecolour")}`,
    paintOrder: "stroke fill",
    textShadow: !boxed && shadow ? `${shadow}px ${shadow}px 0 ${colour("backcolour")}` : undefined,
    background: boxed ? colour("backcolour") : undefined,
  }}>{text}</span>;
}
