// These belong to a character that does show, so they stay: one variation selector after it, a joiner inside an emoji,
// and a joiner in a script such as Persian or Hindi. Several in a row can spell out text that nobody sees.
const VARIATION = String.raw`(?<=[\p{Emoji}\p{Lo}\p{N}\p{P}\p{S}]\p{VS})(?!\p{VS})`;
const EMOJI_JOINER = String.raw`(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f]\u200d)(?=\p{Extended_Pictographic})`;
const LETTER_JOINER = String.raw`(?<=[\p{Lo}\p{M}][\u200c\u200d])(?![\u200c\u200d])`;

/** Characters that can't be seen, and those that turn the reading direction. */
const HIDDEN_CHARACTERS = new RegExp(
  String.raw`(?![\t\n\r])[\p{Cc}\p{Default_Ignorable_Code_Point}](?!${VARIATION}|${EMOJI_JOINER}|${LETTER_JOINER})`,
  "gu",
);

/** The text with each hidden character as its code, such as [U+200B], so whoever reviews it knows it is there. */
export function showHiddenCharacters(text: string): string {
  return text.replace(
    HIDDEN_CHARACTERS,
    (character) => `[U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`,
  );
}

export function withoutHiddenCharacters(text: string): string {
  return text.replace(HIDDEN_CHARACTERS, "");
}
