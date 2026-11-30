// Main-process romanization (fork). These libraries are ~2 MB; in the renderer they were
// inlined into the script injected on every launch. Here they sit in a chunk that the
// backend imports only the first time a lyric needs romanizing.
// Japanese stays in the renderer: kuroshiro is small and fetches its dictionary over HTTP.

import { romanize as romanizeThaiFrag } from '@dehoist/romanize-thai';
import Sanscript from '@indic-transliteration/sanscript';
import { romanize as esHangulRomanize } from 'es-hangul';
// Submodule import: the package's CJS default export doesn't survive the main-process bundle.
import { translate as hanjaTranslate } from 'hanja/lib/translate';
import { pinyin } from 'pinyin-pro';
import { detect } from 'tinyld';

const hasKorean = (line: string) => /[ㄱ-ㅎㅏ-ㅣ가-힣]+/.test(line);
const hasChinese = (line: string) => /[\u4E00-\u9FFF]+/.test(line);
const hasThai = (line: string) => /[\u0E00-\u0E7F]+/.test(line);
const hasBengali = (line: string) => /[\u0980-\u09FF]+/.test(line);
const hasHindi = (line: string) => /[\u0900-\u097F]+/.test(line);

const romanizeHangul = (line: string) =>
  esHangulRomanize(hanjaTranslate(line, 'SUBSTITUTION'));

const romanizeChinese = (line: string) =>
  line.replaceAll(/[\u4E00-\u9FFF]+/g, (match) =>
    pinyin(match, { separator: ' ' }),
  );

const thaiSegmenter = Intl.Segmenter.supportedLocalesOf('th').includes('th')
  ? new Intl.Segmenter('th', { granularity: 'word' })
  : null;

const romanizeThai = (line: string) => {
  if (!thaiSegmenter) return romanizeThaiFrag(line);
  return Array.from(thaiSegmenter.segment(line))
    .map((segment) =>
      segment.isWordLike
        ? romanizeThaiFrag(segment.segment)
        : segment.segment.trim(),
    )
    .join(' ')
    .trim();
};

const romanizeBengali = (line: string) => {
  try {
    let out = Sanscript.t(line, 'bengali', 'iast');
    out = out.normalize('NFD');
    out = out.replace(/[̀-ͯ]/g, '');
    out = out.replace(/[়া-্]/g, '');
    return out.toLowerCase();
  } catch {
    return line;
  }
};

const romanizeHindi = (line: string) => {
  try {
    let out = Sanscript.t(line, 'devanagari', 'iast');
    out = out.normalize('NFD').replace(/[̀-ͯ]/g, ''); // strip accents
    return out.replace(/[^a-zA-Z\s]/g, '') || line; // remove any remaining symbols
  } catch {
    return line;
  }
};

const handlers: Record<string, (line: string) => string> = {
  ko: romanizeHangul,
  zh: romanizeChinese,
  th: romanizeThai,
  bn: romanizeBengali,
  hi: romanizeHindi,
};

/**
 * Detects the language and romanizes it when it's one handled here.
 * `text: null` means the caller must continue: Japanese (`lang: 'ja'`) or the fallback chain.
 */
export const romanize = (line: string): { lang: string; text: string | null } => {
  const lang = detect(line);
  const handler = handlers[lang];
  return { lang, text: handler ? handler(line) : null };
};

/** Fallback when detection was inconclusive; Japanese is already handled by the renderer. */
export const romanizeFallback = (line: string) => {
  if (hasKorean(line)) line = romanizeHangul(line);
  if (hasChinese(line)) line = romanizeChinese(line);
  if (hasThai(line)) line = romanizeThai(line);
  if (hasBengali(line)) line = romanizeBengali(line);
  if (hasHindi(line)) line = romanizeHindi(line);
  return line;
};
