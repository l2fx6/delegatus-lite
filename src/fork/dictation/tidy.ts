/* Whisper learned from subtitles, so on silence and noise it invents closing
   credits ("Дякую за перегляд!"). A whole sentence that is only such a credit
   is dropped; a sentence that merely mentions one survives ("я не казав
   дякую за перегляд" is a real thing to say). Ported from voice-kit's
   `stt.tidy`. */
const PHANTOMS: readonly RegExp[] = [
  /^дяку(ю|ємо) за перегляд$/u,
  /^субтитрувальниц/u,
  /^редактор(ка)? субтитрів/u,
  /^субтитри (зроблен|створен|підготува|від |робив|робила)/u,
  /(субтитр|спільнот).*amara org/u,
  /^підписуйтесь на (наш )?канал/u,
  /^спасибо за просмотр$/u,
  /^продолжение следует$/u,
  /^субтитры (сделал|создавал|делал|подготовил)/u,
  /dimatorzok/u,
  /^thank(s| you) for watching$/u,
  /^you$/u,
];

/* Pure hesitation sounds, never words: "е-е-е", "ммм", "ем", "хм", "uh",
   "um". "а" and "ну" can carry meaning, so only the stretched "а-а-а" goes;
   filler words proper are the polish pass's job (polish.ts). */
const HESITATION = /(?<![\p{L}\p{N}'’ʼ-])(?:е(?:-?е)+|е|ее+|е?м(?:-?м)+|ем+(?:-ем+)*|хм+|а(?:-а)+|uh+|um+|uhm|erm|hmm+)(?![\p{L}\p{N}'’ʼ-])[,…]?/giu;

/** Hesitation sounds out of one sentence, the commas they leave tidied, and
    a capital restored when the sentence began with one. */
function dropHesitations(sentence: string): string {
  const stripped = sentence
    .replace(HESITATION, " ")
    .replace(/\s+([,.!?…])/gu, "$1")
    .replace(/,(?=\s*[,.!?…])/gu, "")
    .replace(/^[\s,]+/u, "")
    .split(/\s+/u)
    .filter(Boolean)
    .join(" ");
  if (!stripped || !/^\p{Lu}/u.test(sentence.trimStart())) return stripped;
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

/** Service tags (`[BLANK_AUDIO]`, `(music)`), hesitation sounds and invented
    credits out; the rest joined with single spaces. An empty string means nothing was said. */
export function tidyTranscript(raw: string | null | undefined): string {
  const text = (raw ?? "").replace(/\[[^\]]*\]|\((?:музика|music|silence|тиша)\)/giu, " ");
  const sentences = text.split(/\s+/u).filter(Boolean).join(" ").split(/(?<=[.!?…])\s+/u);
  return sentences
    .map(dropHesitations)
    .filter((sentence) => {
      const norm = sentence.toLowerCase().replace(/[^\p{L}\p{N}_\s]/gu, " ").split(/\s+/u).filter(Boolean).join(" ");
      return norm.length > 0 && !PHANTOMS.some((phantom) => phantom.test(norm));
    })
    .join(" ");
}
