import { stripAnsi } from './ansi.ts';

// Unicode bidirectional embeddings, overrides and isolates (U+202A to U+202E, U+2066 to U+2069).
// A terminal that applies them shows a row in an order different from the text it holds, so a
// file line or a command shown for review could read as something else.
const BIDI_CONTROLS = /[\u202a-\u202e\u2066-\u2069]/g;

export const withoutBidiControls = (text: string): string => text.replace(BIDI_CONTROLS, '');

// Text from files, commands, tools and providers, cleaned to be written to the terminal: escape
// sequences, control bytes and bidirectional controls are removed, and so are carriage returns,
// which would overwrite the start of the row.
export const terminalText = (text: string): string =>
  withoutBidiControls(stripAnsi(text).replace(/\r/g, ''));

// Characters a terminal shows as nothing, as something else or not at all: control characters but
// the line feed, format characters such as bidirectional controls and zero-width spaces, line and
// paragraph separators, spaces other than U+0020, lone surrogates, the characters Unicode lets a
// renderer leave out (variation selectors, Hangul fillers and the like), and the blank Braille
// pattern, which is drawn as a space.
const HIDDEN =
  /[^\P{Cc}\n]|\p{Cf}|\p{Cs}|\p{Zl}|\p{Zp}|[^\P{Zs} ]|\p{Default_Ignorable_Code_Point}|\u2800/gu;

// Text shown for the operator to approve, where what is shown must be what runs: each hidden
// character is written as its code point, as `<U+202E>`, which `mark` can set apart, instead of
// being removed as terminalText removes it.
export const reviewText = (text: string, mark: (code: string) => string = (code) => code): string =>
  text.replace(HIDDEN, (char) => {
    const code = (char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');
    return mark(`<U+${code}>`);
  });
