/** Keeps a message readable when it repeats a very long name of the checked file. */

/**
 * A word of a message that is longer than this was not written by the tool.
 * Long enough for any path or pattern that people write by hand.
 */
const LONGEST_WORD = 200;
/** So many blank characters in a row are cut too. */
const LONGEST_GAP = 16;
/** No message of the tool is near this long without a piece of a checked file in it. */
const LONGEST_MESSAGE = 2000;
/** Marks that close a quoted name and end a sentence. They stay after a cut. */
const CLOSING = /["'`>)\].,;:]{1,3}$/;

/** `text` up to `length`, without half of a character that takes two code units. */
function head(text: string, length: number): string {
  const last = text.charCodeAt(length - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length);
}

/**
 * A message with the long pieces of a checked file cut out of it. A message
 * repeats names from the file, and a name there can be megabytes long. A
 * word of more than 200 characters is cut after the 200th, a long run of
 * blank characters is left out, and each cut says how much is missing. The
 * range of a finding says where the whole name is.
 *
 * The cost is in proportion to the length of the text.
 */
export function shortMessage(text: string): string {
  if (text.length <= LONGEST_WORD) return text;
  let result = "";
  // Words and the blank runs between them, in turn. Neither half can match
  // where the other one does, so the text is walked once.
  for (const [piece] of text.matchAll(/\S+|\s+/g)) {
    if (/\s/.test(piece[0]!)) {
      result +=
        piece.length > LONGEST_GAP
          ? ` [${piece.length} blank characters] `
          : piece;
    } else if (piece.length > LONGEST_WORD) {
      const closing = CLOSING.exec(piece.slice(-3))?.[0] ?? "";
      const word = piece.slice(0, piece.length - closing.length);
      if (word.length > LONGEST_WORD) {
        const kept = head(word, LONGEST_WORD);
        result += `${kept}... [${word.length - kept.length} more characters]${closing}`;
      } else {
        result += piece;
      }
    } else {
      result += piece;
    }
    if (result.length > LONGEST_MESSAGE) break;
  }
  if (result.length <= LONGEST_MESSAGE) return result;
  return `${head(result, LONGEST_MESSAGE)}... [the message is cut here]`;
}
