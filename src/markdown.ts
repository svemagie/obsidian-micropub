/**
 * markdown.ts — turns Obsidian-only Markdown into Markdown a blog can render.
 */

// Leftmost match wins: a comment that contains code is removed whole, and
// code that contains %% is kept as written.
//   1. fenced code block (an unclosed fence runs to the end, as in Obsidian)
//   2. inline code, which cannot cross a blank line
//   3. %%comment%%, inline or multi-line (unclosed runs to the end)
const CODE_OR_COMMENT =
  /^[ \t>]*(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:^[ \t>]*\1[`~]*[ \t]*$|(?![\s\S]))|(?![\s\S]))|(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\2(?!`)|%%[\s\S]*?(?:%%|(?![\s\S]))/gm;

const HOLD_OPEN = "\uE000";
const HOLD_CLOSE = "\uE001";

/**
 * Remove %%comments%% and swap code for placeholders, so later steps neither
 * publish private text nor rewrite code samples. `restore` puts the code back.
 */
export function protectCode(body: string): {
  text: string;
  restore: (s: string) => string;
} {
  const held: string[] = [];
  const text = body.replace(CODE_OR_COMMENT, (match) => {
    if (match.startsWith("%%")) return "";
    held.push(match);
    return `${HOLD_OPEN}${held.length - 1}${HOLD_CLOSE}`;
  });
  const restore = (s: string) =>
    s.replace(
      new RegExp(`${HOLD_OPEN}(\\d+)${HOLD_CLOSE}`, "g"),
      (placeholder, i: string) => held[Number(i)] ?? placeholder,
    );
  return { text, restore };
}

/** ==highlight== becomes <mark>; a callout becomes a quote with a bold title. */
export function convertObsidianMarkup(text: string): string {
  return text
    .replace(
      /^([ \t]*(?:>[ \t]?)+)\[!([^\]\n]+)\][+-]?[ \t]*(.*)$/gm,
      (_match, quote: string, type: string, title: string) => {
        const heading =
          title.trim() || type.charAt(0).toUpperCase() + type.slice(1);
        return `${quote}**${heading}**\n${quote.trimEnd()}`;
      },
    )
    .replace(/(?<![=\w])==(?=[^\s=])([^\n]*?[^\s=])==(?!=)/g, "<mark>$1</mark>");
}
