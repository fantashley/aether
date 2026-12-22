import { parseCommand } from "./commands";
import { caretInOpenCode, showsAsText, type Mention } from "./mentions";

/**
 * The emoji each emoticon turns into. Only ones that are hardly ever meant
 * as anything else: not 8) or B), which number a list, nor D:, a drive.
 */
const EMOTICONS = new Map(
  Object.entries({
    "🙂": ":) :-) =)",
    "😄": ":D :-D =D",
    "😛": ":P :p :-P :-p =P",
    "😉": ";) ;-)",
    "😜": ";P ;p ;-P ;-p",
    "🙁": ":( :-( =(",
    "😢": ":'(",
    "😂": ":')",
    "🤣": ":'D",
    "😮": ":O :o :-O :-o",
    "😕": ":/ :-/",
    "😐": ":| :-|",
    "😘": ":* :-*",
    "😆": "XD xD",
    "😠": ">:(",
    "😈": ">:)",
    "❤️": "<3",
    "💔": "</3",
  }).flatMap(([emoji, all]) => all.split(" ").map((typed) => [typed, emoji] as const)),
);

export interface Emoticon {
  start: number;
  typed: string;
  emoji: string;
}

/**
 * The emoticon that ends at `end`, if there is one: a word of its own, not
 * in a name mentioned, and shown as plain text in the message as it will be
 * sent. Not in a command either, except /me, whose words are the message.
 * (`edited`: the text of a message being edited has no commands.)
 */
export function emoticonBefore(text: string, end: number, mentions: Mention[] = [], edited = false): Emoticon | null {
  const typed = /(?:^|\s)(\S{2,4})$/.exec(text.slice(0, end))?.[1];
  const emoji = typed && EMOTICONS.get(typed);
  if (!emoji) return null;
  const start = end - typed.length;
  if (mentions.some((m) => m.start < end && m.end > start)) return null;
  // The part that's sent, and where it starts: as the composer sends it.
  const body = text.trim();
  let from = text.length - text.trimStart().length;
  let sent = body;
  const command = edited ? null : parseCommand(body);
  if (command) {
    if (command.name !== "me") return null;
    from += command.at;
    sent = command.args;
  } else if (!edited && body.startsWith("//")) {
    from++;
    sent = body.slice(1);
  }
  const at = start - from;
  return showsAsText(sent, at, typed) && !caretInOpenCode(sent, at) ? { start, typed, emoji } : null;
}
