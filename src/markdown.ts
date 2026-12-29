/**
 * markdown.ts — turns Obsidian-only Markdown into Markdown a blog can render.
 *
 * markdown-it decides what is code and what is an image, so this file agrees
 * with a CommonMark renderer instead of guessing with patterns of its own.
 */

import MarkdownIt from "markdown-it";

const md = new MarkdownIt({ html: true });

// Record where each code span sits in the text that is being parsed
let inlineSource = "";
let codeSpans: Array<[number, number]> = [];
type InlineRule = Parameters<typeof md.inline.ruler.at>[1];
const backticks = (md.inline.ruler as unknown as {
  __rules__: Array<{ name: string; fn: InlineRule }>;
}).__rules__.find((rule) => rule.name === "backticks")!.fn;
md.inline.ruler.at("backticks", (state, silent) => {
  const start = state.pos;
  const matched = backticks(state, silent);
  // An opener without a closer also matches, as plain text
  const run = /^`+/.exec(state.src.slice(start, start + 1000))?.[0].length ?? 0;
  if (matched && state.src === inlineSource && state.pos > start + run) {
    codeSpans.push([start, state.pos]);
  }
  return matched;
});

const blocks = new MarkdownIt({ html: true });
blocks.core.ruler.enableOnly(["normalize", "block"]);

/** Source ranges of all code in `body`, in order. */
function findCode(body: string): Array<[number, number]> {
  // Same line breaks as markdown-it, so its line numbers fit
  const lines: Array<{ start: number; text: string }> = [];
  let start = 0;
  for (const m of body.matchAll(/\r\n?|\n/g)) {
    lines.push({ start, text: body.slice(start, m.index) });
    start = m.index! + m[0].length;
  }
  lines.push({ start, text: body.slice(start) });

  const ranges: Array<[number, number]> = [];
  const env = {};
  let row = 0; // line of the current table row
  let cell = 0; // where to look for the next cell in that row

  for (const token of blocks.parse(body, env)) {
    if (token.type === "tr_open" && token.map) {
      row = token.map[0];
      cell = 0;
    }
    if ((token.type === "fence" || token.type === "code_block") && token.map) {
      const last = lines[Math.min(token.map[1], lines.length) - 1];
      ranges.push([lines[token.map[0]].start, last.start + last.text.length]);
    }
    if (token.type !== "inline" || !token.content) continue;

    // Where each line of the block's text starts in the source. Without quote
    // and list markers it is the end of its line, or one cell of a table row.
    const parts = token.content.split("\n");
    const offsets = parts.map((part, i) => {
      if (!token.map) {
        // The parser has already turned \| into |
        const source = part.replace(/\|/g, "\\|");
        const at = lines[row].text.indexOf(source, cell);
        if (at !== -1) cell = at + source.length;
        return at === -1 ? -1 : lines[row].start + at;
      }
      const line = lines[token.map[0] + i];
      if (!line) return -1;
      const text = line.text.trimEnd();
      const at = text.endsWith(part.trimEnd())
        ? text.length - part.trimEnd().length
        : text.indexOf(part);
      return at === -1 ? -1 : line.start + at;
    });
    // Text that cannot be located is not treated as code: comments in it go
    if (offsets.includes(-1) || !token.content.includes("`")) continue;

    inlineSource = token.content;
    codeSpans = [];
    md.inline.parse(token.content, md, env, []);
    const partStarts: number[] = [];
    parts.reduce((sum, part) => (partStarts.push(sum), sum + part.length + 1), 0);
    const toSource = (pos: number) => {
      let lo = 0;
      let hi = partStarts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (partStarts[mid] <= pos) lo = mid;
        else hi = mid - 1;
      }
      const escapes = token.map
        ? 0
        : token.content.slice(0, pos).split("|").length - 1;
      return offsets[lo] + pos - partStarts[lo] + escapes;
    };
    for (const [from, to] of codeSpans) {
      ranges.push([toSource(from), toSource(to - 1) + 1]);
    }
  }

  // Link labels are read twice, so drop repeats and nested ranges
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let end = -1;
  return ranges.filter(([from, to]) => from >= end && ((end = to), true));
}

/** One byte per character, 1 where it lies in one of the ranges. */
function flags(ranges: Array<[number, number]>, length: number): Uint8Array {
  const result = new Uint8Array(length);
  for (const [from, to] of ranges) result.fill(1, from, to);
  return result;
}

const HOLD_OPEN = "\uE000";
const HOLD_CLOSE = "\uE001";

/**
 * Remove %%comments%% and swap code for placeholders, so later steps neither
 * publish private text nor rewrite code samples. `restore` puts the code back.
 *
 * Whichever starts first wins: a comment that contains code is removed whole,
 * code that contains %% is kept. An unclosed comment runs to the end.
 */
export function protectCode(body: string): {
  text: string;
  restore: (s: string) => string;
} {
  // Stands where a comment was, so the text after it does not move to the
  // start of the line and turn into an indented code block
  let mark = 0xe010;
  while (body.includes(String.fromCharCode(mark))) mark++;
  const gap = String.fromCharCode(mark);

  let marked = body; // comments replaced by `gap`
  let text = body; // comments removed: what will be published
  let code = findCode(text);

  // Removing a comment changes what is code, so repeat until none is left
  for (let pass = 0; ; pass++) {
    const markedCode = pass === 0 ? code : findCode(marked);
    const inMarked = flags(markedCode, marked.length);
    const inText = flags(code, text.length);

    let out = "";
    let pos = 0; // start of the part not yet copied
    let search = 0;
    let gaps = 0; // gaps before `counted`
    let counted = 0;
    let range = 0;
    for (;;) {
      const open = marked.indexOf("%%", search);
      if (open === -1) break;
      for (; counted < open; counted++) if (marked[counted] === gap) gaps++;
      // Kept only if it is code both with the gap and in the published text
      if (pass < 200 && inMarked[open] && inText[open - gaps]) {
        search = open + 1;
        continue;
      }
      const close = marked.indexOf("%%", open + 2);
      const end = close === -1 ? marked.length : close + 2;
      out += marked.slice(pos, open) + gap;
      pos = search = end;
      // Code that starts in the comment and runs past it was no code at all:
      // look at the rest afresh
      while (range < markedCode.length && markedCode[range][1] <= end) range++;
      if (range < markedCode.length && markedCode[range][0] < end) break;
    }
    if (pos === 0) break;
    marked = out + marked.slice(pos);
    text = marked.split(gap).join("");
    code = findCode(text);
  }

  const held: string[] = [];
  let masked = "";
  let pos = 0;
  for (const [from, to] of code) {
    held.push(text.slice(from, to));
    masked += `${text.slice(pos, from)}${HOLD_OPEN}${held.length - 1}${HOLD_CLOSE}`;
    pos = to;
  }
  masked += text.slice(pos);

  const restore = (s: string) =>
    s.replace(
      new RegExp(`${HOLD_OPEN}(\\d+)${HOLD_CLOSE}`, "g"),
      (placeholder, i: string) => held[Number(i)] ?? placeholder,
    );
  return { text: masked, restore };
}

/** Whether an image target lives outside the vault: a URL or a path on the blog. */
export function isRemote(target: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(target);
}

/** Targets of images that still point into the vault, as Markdown or HTML. */
export function findLocalImages(markdown: string): string[] {
  const found = new Set<string>();
  const add = (src: string | null | undefined) => {
    if (!src || isRemote(src)) return;
    try {
      found.add(decodeURI(src));
    } catch {
      found.add(src);
    }
  };
  const visit = (tokens: ReturnType<typeof md.parse>) => {
    for (const token of tokens) {
      if (token.type === "image") add(token.attrGet("src"));
      if (token.type === "html_block" || token.type === "html_inline") {
        // Leftmost first: comments and elements whose content is plain text
        // are passed over, and so is anything inside a quoted attribute
        for (const tag of token.content.matchAll(
          /<!--[\s\S]*?(?:--!?>|$)|<(textarea|script|style|title)(?=[\s/>])[\s\S]*?(?:<\/\1\s*>|$)|<img(?=[\s/>])((?:"[^"]*"|'[^']*'|[^'">])*)>|<[a-z](?:"[^"]*"|'[^']*'|[^'">])*>/gi,
        )) {
          for (const m of (tag[2] ?? "").matchAll(
            /([^\s=/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g,
          )) {
            if (m[1].toLowerCase() !== "src") continue;
            add((m[2] ?? m[3] ?? m[4] ?? "").trim());
            break; // a browser uses the first src
          }
        }
      }
      if (token.children) visit(token.children);
    }
  };
  visit(md.parse(markdown, {}));
  return [...found];
}

const URL_OPEN = "\uE002";
const URL_CLOSE = "\uE003";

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
      /^[ \t>]*\[[^\]\n]+\]:[ \t]*\S.*$|\]\((?:[^()\n]|\([^()\n]*\))*\)|<[a-z/][^>\n]*>|https?:\/\/[^\s<>]+/gim,
      (url: string, offset: number, whole: string) => {
        // In "==see https://x.test==" the last == closes the highlight
        const before = whole.slice(whole.lastIndexOf("\n", offset) + 1, offset);
        const closes =
          url.startsWith("http") && before.split("==").length % 2 === 0;
        const tail = closes ? url.match(/==[.,;:!?)]*$/)?.[0] ?? "" : "";
        return hold(url.slice(0, url.length - tail.length)) + tail;
      },
    )
    .replace(/(?<![=\w])==(?=[^\s=])([^\n]*?[^\s=])==(?!=)/g, "<mark>$1</mark>")
    .replace(
      new RegExp(`${URL_OPEN}(\\d+)${URL_CLOSE}`, "g"),
      (placeholder, i: string) => urls[Number(i)] ?? placeholder,
    );
}
