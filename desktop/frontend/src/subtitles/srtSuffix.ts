import type { SrtLang } from "./build.ts";

/**
 * 文件名后缀：双语不加，单语标出来，免得三份导出重名互相覆盖。
 * 原文字段虽叫 ja，装的却是任务所选的原始语言（中文、英语、自动检测都可能），
 * 文档里又没记下它，只好看导出内容本身用的是哪种文字。
 */
export function srtSuffix(lang: SrtLang, content: string): string {
  if (lang === "both") return "";
  if (lang === "zh") return " - 中文";
  const text = content.replace(/^\d+\s*$|^[\d:,.]+ --> [\d:,.]+.*$/gm, "");
  const count = (re: RegExp) => text.match(re)?.length ?? 0;
  const kana = count(/[぀-ヿ]/g);
  const hangul = count(/[가-힯]/g);
  const han = count(/\p{Script=Han}/gu);
  const latin = count(/[A-Za-z]/g);
  const cjk = kana + hangul + han;
  // 日文句子里假名占比很高，夹几个片假名外来语的中文远到不了这个比例
  if (kana > 0 && kana >= cjk * 0.25) return " - 日文";
  if (hangul > 0 && hangul >= cjk * 0.5) return " - 韩文";
  // 与译文的「中文」区分开，原文本身是中文时两份导出也不会重名
  if (han > 0 && han * 2 >= latin) return " - 中文原文";
  if (latin > 0) return " - 英文";
  return " - 原文";
}
