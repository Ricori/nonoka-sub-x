import type { SharedSubtitleDocument } from "./sharedDocument.ts";

/** Read the selected Aegisub machine catalog from the ASS Script Info section. */
export function aegStyleStorageName(source: SharedSubtitleDocument | null): string {
  if (!source) return "";
  let section = "";
  for (const node of source.nodes) {
    if (node.kind !== "raw") continue;
    const heading = /^\s*\[([^\]]+)]\s*$/.exec(node.text);
    if (heading) { section = heading[1].trim().toLowerCase(); continue; }
    if (section !== "script info") continue;
    const property = /^\s*Aegisub Style Storage\s*:\s*(.*)$/i.exec(node.text);
    if (property) return property[1].trim();
  }
  return "";
}

export function setAegStyleStorageName(source: SharedSubtitleDocument, name: string): SharedSubtitleDocument {
  const document = structuredClone(source);
  let section = "";
  for (const node of document.nodes) {
    if (node.kind !== "raw") continue;
    const heading = /^\s*\[([^\]]+)]\s*$/.exec(node.text);
    if (heading) { section = heading[1].trim().toLowerCase(); continue; }
    if (section !== "script info") continue;
    if (/^\s*Aegisub Style Storage\s*:/i.test(node.text)) {
      node.text = node.text.replace(/^(\s*Aegisub Style Storage\s*:\s*).*$/i, (_match, prefix: string) => prefix + name);
      return document;
    }
  }
  const line = { kind: "raw" as const, text: `Aegisub Style Storage: ${name}`, ending: "\n" };
  const header = document.nodes.findIndex(node => node.kind === "raw" && /^\s*\[script info\]\s*$/i.test(node.text));
  if (header < 0) {
    document.nodes.unshift({ kind: "raw", text: "[Script Info]", ending: "\n" }, line, { kind: "raw", text: "", ending: "\n" });
    return document;
  }
  line.ending = document.nodes[header].kind === "raw" ? document.nodes[header].ending || "\n" : "\n";
  let insertAt = header + 1;
  while (insertAt < document.nodes.length) {
    const node = document.nodes[insertAt];
    if (node.kind === "raw" && /^\s*\[[^\]]+\]\s*$/.test(node.text)) break;
    insertAt++;
  }
  const prior = document.nodes[insertAt - 1];
  if (prior?.kind === "raw" && prior.text.trim() === "") insertAt--;
  document.nodes.splice(insertAt, 0, line);
  return document;
}
