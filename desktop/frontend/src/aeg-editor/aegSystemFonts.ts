export interface AegLocalFontFace {
  family: string;
  fullName?: string;
  postscriptName?: string;
  style?: string;
  blob?: () => Promise<Blob>;
}

export interface AegLocalFontAccess {
  queryLocalFonts?: () => Promise<readonly AegLocalFontFace[]>;
}

export interface AegAssStyleFontSpec {
  styleName: string;
  fontName: string;
  bold: string;
}

/** Read local font metadata only when the browser already granted access. */
export async function getGrantedAegSystemFontFaces(
  fontAccess: AegLocalFontAccess,
  queryPermission: (() => Promise<PermissionState>) | undefined,
): Promise<AegLocalFontFace[]> {
  if (typeof fontAccess.queryLocalFonts !== "function" || !queryPermission) return [];
  if (await queryPermission() !== "granted") return [];
  return [...await fontAccess.queryLocalFonts()];
}

export interface AegSystemFontChoice {
  /** The family name libass can select from the registered face bytes. */
  fontName: string;
  /** The canonical family reported by the host font API. */
  family: string;
  /** The face-family name exposed by the native font enumerator, localized when available. */
  nativeFamilyName: string;
  /** The real, possibly localized face name reported by the host font API. */
  fullName: string;
  postscriptName: string;
  localizedFamily: string;
  style: string;
  /** Search-only aliases. These are read from host font metadata, never translated. */
  aliases: string[];
}

export interface AegSystemFontFamilyChoice {
  /** The user-facing native face-family name, preserving installed weight-qualified families. */
  displayName: string;
  /** The canonical family reported by the host font API. */
  family: string;
  localizedFamily: string;
  /** Search-only names for the family and its real faces. */
  aliases: string[];
  /** A representative face weight used when an ASS canonical family names several choices. */
  weight: number;
}

const normalize = (value: string | undefined) => value?.trim().toLocaleLowerCase() ?? "";
const unique = (values: readonly (string | undefined)[]) => [...new Set(values.map(value => value?.trim() ?? "").filter(Boolean))];

const STYLE_SUFFIX_WORDS = new Set([
  'ultra', 'extra', 'semi', 'demi', 'light', 'thin', 'bold', 'heavy', 'black', 'medium',
  'regular', 'normal', 'book', 'roman', 'italic', 'oblique',
]);
const NATIVE_FAMILY_STYLE_SUFFIX_WORDS = new Set(['bold', 'regular', 'normal', 'book', 'roman', 'italic', 'oblique']);
const COMPOSITE_WEIGHT_PREFIXES = new Set(['ultra', 'extra', 'semi', 'demi']);
const FAMILY_WEIGHT_WORDS = new Set(['ultra', 'extra', 'semi', 'demi', 'light', 'thin', 'bold', 'heavy', 'black', 'medium']);

function nativeFamilyNameFromFace(face: AegLocalFontFace): string {
  const fullName = face.fullName?.trim() ?? '';
  if (!fullName) return '';
  const family = face.family.trim();
  if (normalize(fullName) === normalize(family)) return '';
  if (/[\u0080-\uFFFF]/.test(family) && !/[\u0080-\uFFFF]/.test(fullName)) return family;

  const words = fullName.split(/\s+/);
  const explicitStyleWords = new Set((face.style?.trim() ?? '').toLocaleLowerCase().split(/\s+/).filter(Boolean));
  let end = words.length;
  while (end > 1) {
    const remainingName = words.slice(0, end).join(' ').trim();
    if (normalize(remainingName) === normalize(family)) break;
    const word = words[end - 1].toLocaleLowerCase();
    const precedingWord = words[end - 2].toLocaleLowerCase();
    const redundantBoldAfterFamilyWeight = word === 'bold' && FAMILY_WEIGHT_WORDS.has(precedingWord);
    if ((!explicitStyleWords.has(word) && !redundantBoldAfterFamilyWeight) || !NATIVE_FAMILY_STYLE_SUFFIX_WORDS.has(word)) break;
    if (word === 'bold' && COMPOSITE_WEIGHT_PREFIXES.has(words[end - 2].toLocaleLowerCase())) break;
    end--;
  }
  return words.slice(0, end).join(' ').trim() || fullName;
}

function localizedFamilyFromFace(face: AegLocalFontFace): string {
  const fullName = face.fullName?.trim() ?? '';
  const style = face.style?.trim() ?? '';
  if (!fullName) return '';
  // Some family names end in words that are also font weights (for example,
  // Arial Black). If the face name is exactly the canonical family, retain it.
  if (normalize(fullName) === normalize(face.family)) return '';

  const words = fullName.split(/\s+/);
  const explicitStyleWords = new Set(style.toLocaleLowerCase().split(/\s+/).filter(Boolean));
  const canonicalFamily = face.family.trim();
  let end = words.length;
  while (end > 1) {
    const remainingName = words.slice(0, end).join(' ').trim();
    if (normalize(remainingName) === normalize(canonicalFamily)) break;
    const word = words[end - 1].toLocaleLowerCase();
    if (!STYLE_SUFFIX_WORDS.has(word) && !explicitStyleWords.has(word)) break;
    end--;
  }
  const localized = words.slice(0, end).join(' ').trim();
  if (end < words.length && localized) return localized;
  return normalize(fullName) !== normalize(face.family.trim()) && /[^\u0000-\u024F]/.test(fullName)
    ? fullName
    : '';
}
function weightOf(face: AegLocalFontFace): number {
  const style = normalize(face.style);
  const fullName = normalize(face.fullName);
  const text = `${style} ${fullName}`;
  if (/ultra\s*light|extra\s*light/.test(text)) return 200;
  if (/semi\s*light/.test(text)) return 350;
  if (/(^|\s)light/.test(text)) return 300;
  if (/thin/.test(text)) return 100;
  if (/ultra\s*bold|extra\s*bold/.test(text)) return 800;
  if (/semi\s*bold|demi\s*bold/.test(text)) return 600;
  if (/(^|\s)(bold|heavy|black)(\s|$)/.test(text)) return 700;
  if (/medium/.test(text)) return 500;
  return 400;
}

export function getAegSystemFontChoicesFromFaces(faces: readonly AegLocalFontFace[]): AegSystemFontChoice[] {
  const choices = new Map<string, AegSystemFontChoice>();
  for (const face of faces) {
    const family = face.family.trim();
    const fullName = face.fullName?.trim() || family;
    const postscriptName = face.postscriptName?.trim() ?? "";
    if (!family || !fullName) continue;
    const words = fullName.split(/\s+/);
    const precedingWord = words.at(-2)?.toLocaleLowerCase() ?? "";
    const redundantBoldAfterWeight = words.at(-1)?.toLocaleLowerCase() === "bold"
      && FAMILY_WEIGHT_WORDS.has(precedingWord)
      && !COMPOSITE_WEIGHT_PREFIXES.has(precedingWord);
    const nativeFamilyName = nativeFamilyNameFromFace(face) || family;
    const fontName = redundantBoldAfterWeight ? nativeFamilyName : fullName;
    const key = `${normalize(fontName)}\u0000${normalize(family)}`;
    const localizedFamily = localizedFamilyFromFace(face);
    const aliases = unique([fontName, family, postscriptName, localizedFamily, nativeFamilyName, face.style]);
    const previous = choices.get(key);
    if (previous) {
      previous.aliases = unique([...previous.aliases, ...aliases]);
      continue;
    }
    choices.set(key, {
      fontName, family, nativeFamilyName, fullName, postscriptName, localizedFamily,
      style: face.style?.trim() ?? "", aliases,
    });
  }
  return [...choices.values()].sort((left, right) =>
    left.fullName.localeCompare(right.fullName) || left.family.localeCompare(right.family));
}

export function getAegSystemFontFamilyChoicesFromFaces(faces: readonly AegLocalFontFace[]): AegSystemFontFamilyChoice[] {
  const groups = new Map<string, {
    displayName: string;
    family: string;
    localizedFamilies: string[];
    aliases: string[];
    weights: number[];
  }>();
  for (const face of faces) {
    const family = face.family.trim();
    if (!family) continue;
    const fullName = face.fullName?.trim() || family;
    const postscriptName = face.postscriptName?.trim() ?? "";
    const localizedFamily = localizedFamilyFromFace(face);
    const displayName = nativeFamilyNameFromFace(face) || localizedFamily || family;
    const key = normalize(displayName);
    const group = groups.get(key) ?? { displayName, family, localizedFamilies: [], aliases: [], weights: [] };
    const localizedCanonicalFamily = /[^\u0000-\u024F]/.test(family) ? family : "";
    group.localizedFamilies = unique([...group.localizedFamilies, localizedFamily, localizedCanonicalFamily]);
    group.aliases = unique([...group.aliases, family, localizedFamily, fullName, postscriptName, displayName]);
    group.weights.push(weightOf(face));
    groups.set(key, group);
  }
  return [...groups.values()].map(group => {
    const localizedFamily = group.localizedFamilies
      .filter(Boolean)
      .sort((left, right) => Number(/[\u0080-\uFFFF]/.test(right)) - Number(/[\u0080-\uFFFF]/.test(left))
        || left.length - right.length || left.localeCompare(right))[0] ?? "";
    const weight = [...group.weights].sort((left, right) => Math.abs(left - 400) - Math.abs(right - 400))[0] ?? 400;
    return {
      displayName: group.displayName,
      family: group.family,
      localizedFamily,
      aliases: unique([...group.aliases, localizedFamily]),
      weight,
    };
  }).sort((left, right) => left.displayName.localeCompare(right.displayName) || left.family.localeCompare(right.family));
}

export function getAegSystemFontFamilyChoiceForName(
  value: string,
  choices: readonly AegSystemFontFamilyChoice[],
  bold: string | number | boolean = "0",
): AegSystemFontFamilyChoice | undefined {
  const name = normalize(value);
  if (!name) return undefined;
  const exact = choices.find(choice => normalize(choice.displayName) === name);
  if (exact) return exact;
  const matches = choices.filter(choice => choice.aliases.some(alias => normalize(alias) === name));
  if (!matches.length) return undefined;
  const targetWeight = targetWeightOf(bold);
  return [...matches].sort((left, right) => Math.abs(left.weight - targetWeight) - Math.abs(right.weight - targetWeight)
    || left.displayName.localeCompare(right.displayName))[0];
}

/** Keep the selected font suggestion active when the native font list arrives asynchronously. */
export function resolveAegSystemFontActiveName(
  value: string | undefined,
  bold: string | number | boolean,
  choices: readonly AegSystemFontFamilyChoice[],
  suggestions: readonly string[],
  activeName: string | null,
): string | null {
  if (!suggestions.length || (activeName && suggestions.includes(activeName))) return activeName;
  const currentChoice = getAegSystemFontFamilyChoiceForName(value ?? "", choices, bold);
  const currentFont = currentChoice && suggestions.includes(currentChoice.displayName)
    ? currentChoice.displayName
    : suggestions.find(font => normalize(font) === normalize(value));
  if (currentFont) return currentFont;
  return activeName === null ? suggestions[0] : activeName;
}

export function getAegSystemFontNamesFromFaces(faces: readonly AegLocalFontFace[]): string[] {
  return [...new Set(getAegSystemFontChoicesFromFaces(faces).map(choice => choice.fontName))]
    .sort((left, right) => left.localeCompare(right));
}

export function getAegSystemFontFamiliesFromFaces(faces: readonly AegLocalFontFace[]): string[] {
  return [...new Set(faces.map(face => face.family.trim()).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right));
}

export async function getAegSystemFontFamilies(fontAccess: AegLocalFontAccess): Promise<string[]> {
  if (typeof fontAccess.queryLocalFonts !== "function") return [];
  return getAegSystemFontFamiliesFromFaces(await fontAccess.queryLocalFonts());
}

function preferredChoice(choices: readonly AegSystemFontChoice[], bold: string | number | boolean): AegSystemFontChoice | undefined {
  if (!choices.length) return undefined;
  const targetWeight = targetWeightOf(bold);
  const byFontName = new Map<string, number>();
  for (const choice of choices) byFontName.set(normalize(choice.fontName), weightOf(choice));
  return [...choices].sort((left, right) =>
    Math.abs((byFontName.get(normalize(left.fontName)) ?? 400) - targetWeight)
      - Math.abs((byFontName.get(normalize(right.fontName)) ?? 400) - targetWeight)
    || left.fullName.localeCompare(right.fullName))[0];
}

function targetWeightOf(bold: string | number | boolean): number {
  return bold === true || (typeof bold === "string" && bold.trim() !== "0" && bold.trim() !== "")
    || (typeof bold === "number" && bold !== 0) ? 700 : 400;
}

export function resolveAegSystemFontName(
  value: string,
  faces: readonly AegLocalFontFace[],
  bold: string | number | boolean = "0",
): string {
  const name = value.trim();
  const key = normalize(name);
  if (!key) return name;
  const choices = getAegSystemFontChoicesFromFaces(faces);
  const exactFaceNames = choices.filter(choice => normalize(choice.fullName) === key
    || normalize(choice.postscriptName) === key);
  const matches = exactFaceNames.length ? exactFaceNames : choices.filter(choice =>
    normalize(choice.family) === key || normalize(choice.localizedFamily) === key || normalize(choice.nativeFamilyName) === key);
  return preferredChoice(matches, bold)?.fontName ?? name;
}

export function getAegSystemFontFacesForName(
  faces: readonly AegLocalFontFace[],
  fontName: string,
): AegLocalFontFace[] {
  const key = normalize(fontName);
  if (!key) return [];
  const exactFaceMatches = faces.filter(face => normalize(face.fullName) === key
    || normalize(face.postscriptName) === key);
  if (exactFaceMatches.length) return exactFaceMatches;
  return faces.filter(face => normalize(face.family) === key || normalize(localizedFamilyFromFace(face)) === key
    || normalize(nativeFamilyNameFromFace(face)) === key);
}

export async function getAegSystemFontBytes(
  faces: readonly AegLocalFontFace[],
  fontName: string,
): Promise<Uint8Array[]> {
  const matchingFaces = getAegSystemFontFacesForName(faces, fontName)
    .filter(face => typeof face.blob === "function");
  return Promise.all(matchingFaces.map(async face => new Uint8Array(await (await face.blob!()).arrayBuffer())));
}

export function hasAegSystemFontName(faces: readonly AegLocalFontFace[], fontName: string): boolean {
  return getAegSystemFontFacesForName(faces, fontName).length > 0;
}

interface ParsedAegAssStyleRow {
  lineIndex: number;
  prefix: string;
  format: string[];
  values: string[];
}

function* parsedAegAssStyleRows(parts: string[]): Generator<ParsedAegAssStyleRow> {
  let inStyles = false;
  let format: string[] = [];
  for (let lineIndex = 0; lineIndex < parts.length; lineIndex += 2) {
    const line = parts[lineIndex];
    if (/^\s*\[V4\+?\s+Styles\]\s*$/i.test(line)) {
      inStyles = true;
      format = [];
      continue;
    }
    if (/^\s*\[/.test(line)) {
      inStyles = false;
      continue;
    }
    if (!inStyles) continue;
    const formatMatch = /^\s*Format\s*:\s*(.*)$/i.exec(line);
    if (formatMatch) {
      format = formatMatch[1].split(",").map(field => field.trim().toLocaleLowerCase());
      continue;
    }
    const styleMatch = /^(\s*Style\s*:\s*)(.*)$/i.exec(line);
    if (!styleMatch || !format.length) continue;
    const values = styleMatch[2].split(",");
    if (values.length < format.length) continue;
    yield { lineIndex, prefix: styleMatch[1], format, values };
  }
}

/** Read font identities from the ASS track sent to libass, including generated and reset-only styles. */
export function getAegAssStyleFontSpecs(ass: string): AegAssStyleFontSpec[] {
  const specs: AegAssStyleFontSpec[] = [];
  const parts = ass.split(/(\r\n|\n|\r)/);
  for (const { format, values } of parsedAegAssStyleRows(parts)) {
    const nameIndex = format.indexOf("name");
    const fontIndex = format.indexOf("fontname");
    const boldIndex = format.indexOf("bold");
    if (nameIndex < 0 || fontIndex < 0) continue;
    const styleName = values[nameIndex].trim();
    const fontName = values[fontIndex].trim();
    if (!styleName || !fontName) continue;
    specs.push({ styleName, fontName, bold: boldIndex < 0 ? "0" : values[boldIndex].trim() });
  }
  return specs;
}

/** Rewrite only ASS Style Fontname values for the renderer; source/export documents stay intact. */
export function rewriteAegAssStyleFontNames(
  ass: string,
  resolve: (fontName: string, bold: string) => string,
): string {
  const parts = ass.split(/(\r\n|\n|\r)/);
  for (const { lineIndex, prefix, format, values } of parsedAegAssStyleRows(parts)) {
    const fontIndex = format.indexOf("fontname");
    if (fontIndex < 0) continue;
    const boldIndex = format.indexOf("bold");
    const fontName = values[fontIndex].trim();
    const nextFontName = resolve(fontName, boldIndex < 0 ? "0" : values[boldIndex].trim());
    if (nextFontName !== fontName) {
      values[fontIndex] = nextFontName;
      parts[lineIndex] = `${prefix}${values.join(",")}`;
    }
  }
  return parts.join("");
}
