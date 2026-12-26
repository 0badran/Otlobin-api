const ARABIC_INDIC_DIGIT_RE = /[\u0660-\u0669]/g;
const EXTENDED_ARABIC_INDIC_DIGIT_RE = /[\u06F0-\u06F9]/g;

/**
 * Single shared digit normalizer: converts Arabic-Indic (٠-٩), Extended Arabic-Indic (۰-۹),
 * and the Arabic decimal separator (٫) into standard ASCII digits (0-9 / .).
 * Zero dependencies — drop the exact same file into API, Customer, and Store apps.
 */
export function normalizeDigits(input: string): string {
  return input
    .replace(ARABIC_INDIC_DIGIT_RE, (ch) => String(ch.charCodeAt(0) - 0x0660))
    .replace(EXTENDED_ARABIC_INDIC_DIGIT_RE, (ch) => String(ch.charCodeAt(0) - 0x06f0))
    .replace(/\u066B/g, ".");
}
