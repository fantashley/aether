/** Composer slash commands, as Element has them. */
export interface CommandInfo {
  name: string;
  /** What goes after it, if anything. */
  args?: string;
  description: string;
}

export const COMMANDS: CommandInfo[] = [
  { name: "me", args: "<action>", description: "Say what you're doing, like “/me waves”" },
  { name: "shrug", args: "[message]", description: "Put ¯\\_(ツ)_/¯ before a message" },
  { name: "tableflip", args: "[message]", description: "Put (╯°□°）╯︵ ┻━┻ before a message" },
  { name: "unflip", args: "[message]", description: "Put ┬──┬ ノ( ゜-゜ノ) before a message" },
  { name: "lenny", args: "[message]", description: "Put ( ͡° ͜ʖ ͡°) before a message" },
  { name: "plain", args: "<message>", description: "Send a message as it is, without Markdown" },
  { name: "html", args: "<html>", description: "Send a message written in HTML" },
  { name: "spoiler", args: "<message>", description: "Send a message hidden until it's clicked" },
  { name: "topic", args: "<topic>", description: "Set this room's topic" },
  { name: "nick", args: "<name>", description: "Change your display name in this room only" },
  { name: "invite", args: "<@user:server>", description: "Invite someone to this room" },
  { name: "join", args: "<#room:server>", description: "Join a room by its address" },
  { name: "leave", description: "Leave this room" },
];

export const FACES: Record<string, string> = {
  shrug: "¯\\_(ツ)_/¯",
  tableflip: "(╯°□°）╯︵ ┻━┻",
  unflip: "┬──┬ ノ( ゜-゜ノ)",
  lenny: "( ͡° ͜ʖ ͡°)",
};

/**
 * The command a message starts with: "/name" alone or followed by
 * whitespace. Null for an ordinary message, including "//…" (written to
 * start a message with a slash) and paths like "/usr/bin".
 */
export function parseCommand(text: string): { name: string; args: string; at: number } | null {
  const m = /^\/([a-z]+)(?:\s+([\s\S]*))?$/i.exec(text);
  if (!m) return null;
  const rest = m[2] ?? "";
  // Where the arguments start in the text, for what's mentioned in them.
  const at = text.length - rest.length + (rest.length - rest.trimStart().length);
  return { name: m[1].toLowerCase(), args: rest.trim(), at };
}

/** Commands to suggest while "/name" is being typed (nothing after it yet). */
export function commandHints(text: string): CommandInfo[] {
  const m = /^\/([a-z]*)$/i.exec(text);
  if (!m) return [];
  const typed = m[1].toLowerCase();
  return COMMANDS.filter((c) => c.name.startsWith(typed));
}

export function commandInfo(name: string): CommandInfo | undefined {
  return COMMANDS.find((c) => c.name === name);
}

/** Markdown's special characters escaped, so text (a face, say) is sent as written. */
export function escapeMarkdown(s: string): string {
  return s.replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, "\\$&");
}
