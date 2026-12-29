/**
 * markdown.ts — turns Obsidian-only Markdown into Markdown a blog can render.
 */

const HOLD_OPEN = "\uE000";
const HOLD_CLOSE = "\uE001";
const URL_OPEN = "\uE002";
const URL_CLOSE = "\uE003";

/** Split a line into its quote depth, indentation and remaining text. */
function parseLine(line: string): { quotes: number; indent: number; rest: string } {
  let quotes = 0;
  let rest = line;
  for (let m; (m = rest.match(/^ {0,3}>[ ]?/)); quotes++) rest = rest.slice(m[0].length);
  const space = rest.match(/^[ \t]*/)![0];
  return {
    quotes,
    indent: space.replace(/\t/g, "    ").length,
    rest: rest.slice(space.length),
  };
}

const LIST_MARKER = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;
// A backtick fence may not have backticks in its info string: ```x``` is inline
const FENCE = /^(`{3,}(?=[^`]*$)|~{3,})/;
// Lines that cannot continue the paragraph above them
const NEW_BLOCK = /^(?:$|[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|#{1,6}(?:[ \t]|$)|`{3}|~{3}|\||<|=+[ \t]*$|(?:[-*_][ \t]*){3,}$)/;

/**
 * Remove %%comments%% and swap code for placeholders, so later steps neither
 * publish private text nor rewrite code samples. `restore` puts the code back.
 *
 * Whichever starts first wins: a comment that contains code is removed whole,
 * code that contains %% is kept. Where it is unclear whether something is code,
 * the scan decides against it, so that a comment is removed rather than sent.
 */
export function protectCode(body: string): {
  text: string;
  restore: (s: string) => string;
} {
  const held: string[] = [];
  const hold = (code: string) =>
    `${HOLD_OPEN}${held.push(code) - 1}${HOLD_CLOSE}`;
  const lineEnd = (from: number) => {
    const n = body.indexOf("\n", from);
    return n === -1 ? body.length : n;
  };
  const lineAt = (from: number) =>
    body.slice(from, lineEnd(from)).replace(/\r$/, "");

  let out = "";
  let pos = 0;
  let listIndent = 0; // content column of the list item we are in

  while (pos < body.length) {
    if (pos === 0 || body[pos - 1] === "\n") {
      const line = parseLine(lineAt(pos));
      let { indent, rest } = line;
      if (rest && indent < listIndent) listIndent = 0;
      for (let m; indent - listIndent < 4 && (m = rest.match(LIST_MARKER)); ) {
        indent += m[0].replace(/\t/g, "    ").length;
        listIndent = indent;
        rest = rest.slice(m[0].length);
      }
      const fence = indent - listIndent < 4 ? rest.match(FENCE)?.[1] : undefined;
      if (fence) {
        const end = fenceEnd(lineEnd(pos), fence, line.quotes, listIndent);
        out += hold(body.slice(pos, end));
        pos = end;
        continue;
      }
    }

    const char = body[pos];
    if (char === "\\" && (body[pos + 1] === "`" || body[pos + 1] === "\\")) {
      out += body.slice(pos, pos + 2);
      pos += 2;
    } else if (body.startsWith("%%", pos)) {
      const close = body.indexOf("%%", pos + 2);
      pos = close === -1 ? body.length : close + 2;
    } else if (char === "`") {
      const run = body.slice(pos).match(/^`+/)![0];
      const end = codeSpanEnd(pos + run.length, run.length);
      const code = body.slice(pos, end ?? pos + run.length);
      out += end === null ? code : hold(code);
      pos += code.length;
    } else {
      out += char;
      pos++;
    }
  }

  /** Offset just after the fenced block whose opening line ends at `from`. */
  function fenceEnd(
    from: number, fence: string, quotes: number, itemIndent: number,
  ): number {
    let end = from;
    while (end < body.length) {
      const start = end + 1;
      const line = parseLine(lineAt(start));
      // The block also ends with the quote or list item that contains it
      if (line.quotes < quotes || (line.rest && line.indent < itemIndent)) return end;
      end = lineEnd(start);
      const close = line.rest.match(/^(`{3,}|~{3,})[ \t]*$/)?.[1];
      if (
        close && close[0] === fence[0] && close.length >= fence.length &&
        line.indent - itemIndent < 4
      ) return end;
    }
    return end;
  }

  /** Offset after the matching backticks in this paragraph, or null. */
  function codeSpanEnd(from: number, length: number): number | null {
    const first = body.lastIndexOf("\n", from - 1) + 1;
    const { quotes, rest } = parseLine(lineAt(first));
    let limit = lineEnd(from);
    // Headings and table rows are one line each
    if (!/^(?:#{1,6}[ \t]|\|)/.test(rest)) {
      while (limit < body.length) {
        const next = parseLine(lineAt(limit + 1));
        if (next.quotes !== quotes || NEW_BLOCK.test(next.rest)) break;
        limit = lineEnd(limit + 1);
      }
    }
    for (const m of body.slice(from, limit).matchAll(/`+/g)) {
      if (m[0].length === length) return from + m.index! + length;
    }
    return null;
  }

  const restore = (s: string) =>
    s.replace(
      new RegExp(`${HOLD_OPEN}(\\d+)${HOLD_CLOSE}`, "g"),
      (placeholder, i: string) => held[Number(i)] ?? placeholder,
    );
  return { text: out, restore };
}

/** ==highlight== becomes <mark>; a callout becomes a quote with a bold title. */
export function convertObsidianMarkup(text: string): string {
  // Keep link targets, HTML tags and bare URLs out of the highlight step
  const urls: string[] = [];
  const hold = (url: string) => `${URL_OPEN}${urls.push(url) - 1}${URL_CLOSE}`;

  return text
    .replace(
      /^([ \t]*(?:>[ \t]?)+)\[!([^\]\n]+)\][+-]?[ \t]*(.*)$/gm,
      (_match, quote: string, type: string, title: string) => {
        const heading =
          title.trim() || type.charAt(0).toUpperCase() + type.slice(1);
        return `${quote}**${heading}**\n${quote.trimEnd()}`;
      },
    )
    .replace(
      /\]\((?:[^()\n]|\([^()\n]*\))*\)|<[a-z/][^>\n]*>|https?:\/\/[^\s<>)\]]+/gi,
      (url: string, offset: number, whole: string) => {
        // In "==see https://x.test==" the last == closes the highlight
        const before = whole.slice(whole.lastIndexOf("\n", offset) + 1, offset);
        const closes =
          url.startsWith("http") && before.split("==").length % 2 === 0;
        const tail = closes ? url.match(/==[.,;:!?]*$/)?.[0] ?? "" : "";
        return hold(url.slice(0, url.length - tail.length)) + tail;
      },
    )
    .replace(/(?<![=\w])==(?=[^\s=])([^\n]*?[^\s=])==(?!=)/g, "<mark>$1</mark>")
    .replace(
      new RegExp(`${URL_OPEN}(\\d+)${URL_CLOSE}`, "g"),
      (placeholder, i: string) => urls[Number(i)] ?? placeholder,
    );
}
