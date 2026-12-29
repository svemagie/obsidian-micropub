import { beforeEach, expect, mock, test } from "bun:test";

const sent: any[] = [];
const uploads: string[] = [];
let mediaStatus = 201;

(globalThis as any).window = {};
mock.module("obsidian", () => ({
  parseYaml: (s: string) => Bun.YAML.parse(s),
  requestUrl: async (p: any) => {
    if (p.url.endsWith("/media")) {
      uploads.push(new TextDecoder().decode(p.body).match(/filename="([^"]+)"/)![1]);
      return { status: mediaStatus, headers: { location: "https://x.test/m.png" }, text: "boom", json: {} };
    }
    sent.push(JSON.parse(p.body));
    return { status: 201, headers: { location: "https://x.test/p" }, text: "", json: {} };
  },
}));
const { Publisher } = await import("../src/Publisher");
const md = new (await import("markdown-it")).default({ html: true });
const { protectCode } = await import("../src/markdown");

const FILES = ["img/a.png", "img/my pic.png"].map((path) => ({
  path, name: path.split("/").pop()!, extension: "png",
}));

async function publish(raw: string) {
  const writes: string[] = [];
  const app = {
    vault: {
      read: async () => raw,
      getFiles: () => FILES,
      readBinary: async () => new ArrayBuffer(2),
      modify: async (_: unknown, c: string) => { writes.push(c); },
    },
    metadataCache: {
      getFirstLinkpathDest: (p: string) =>
        FILES.find((f) => f.name === p.split("/").pop()) ?? null,
      getFileCache: () => null,
    },
  };
  const settings = {
    micropubEndpoint: "https://x.test/mp", mediaEndpoint: "", accessToken: "t",
    defaultSyndicateTo: [], writeUrlToFrontmatter: true, mapGardenTags: true,
    defaultVisibility: "public", siteUrl: "",
  };
  const result = await new Publisher(app as any, settings as any)
    .publish({ path: "n.md", basename: "n" } as any);
  return { result, writes, request: sent.at(-1) };
}
const content = async (raw: string) => (await publish(raw)).request.properties.content[0];

beforeEach(() => { sent.length = 0; uploads.length = 0; mediaStatus = 201; });

test("comments never leave the vault", async () => {
  expect(await content("a %%x%% b")).toBe("a  b");
  expect(await content("a\n%%\nx ![[a.png]]\n\n`y` z\n%%\nb")).toBe("a\n\nb");
  expect(uploads).toEqual([]);
});
test("an unclosed comment is removed to the end", async () => {
  expect(await content("a\n%% x\n\ny")).toBe("a");
});
test("the note itself keeps its comments", async () => {
  expect((await publish("a %%x%%")).writes[0]).toContain("a %%x%%");
});
test("code is sent as written", async () => {
  for (const code of [
    "`%%a%% ==b== [[c]] ![[none.png]]`",
    "``a ` %%b%%``",
    "```\n%%a%%\n\n==b== [[c]] ![[none.png]]\n> [!note] x\n```",
    "~~~~js\n%%a%%\n~~~\n==b==\n~~~~",
    "> ```\n> %%a%%\n> ```",
    "```\n%%a%%",
  ]) {
    sent.length = 0;
    expect(await content(`x\n\n${code}`)).toBe(`x\n\n${code}`);
  }
});
test("text after a code block is still cleaned", async () => {
  expect(await content("```\n%%a%%\n```\nb %%c%%d")).toBe("```\n%%a%%\n```\nb d");
  sent.length = 0;
  expect(await content("a ` b\n\n%%c%% ` d")).toBe("a ` b\n\n ` d");
});
test("highlights and callouts", async () => {
  expect(await content("==a b== c")).toBe("<mark>a b</mark> c");
  sent.length = 0;
  expect(await content("a == b == c, https://x.test/?q=ab==&r==")).toBe("a == b == c, https://x.test/?q=ab==&r==");
  sent.length = 0;
  expect(await content("> [!note]- Titel\n> Text")).toBe("> **Titel**\n>\n> Text");
  sent.length = 0;
  expect(await content("> [!warning]\n> Text")).toBe("> **Warning**\n>\n> Text");
});
test("image references", async () => {
  const cases: Array<[string, string]> = [
    ["![[a.png]]", "![a.png](https://x.test/m.png)"],
    ["![[a.png|300]]", "![a.png](https://x.test/m.png)"],
    ["![[a.png|300x200]]", "![a.png](https://x.test/m.png)"],
    ["![[a.png|Ein Bild|300]]", "![Ein Bild](https://x.test/m.png)"],
    ["![alt|300](img/a.png)", "![alt](https://x.test/m.png)"],
    ["![](../img/my%20pic.png)", "![](https://x.test/m.png)"],
    ['![x](<img/my pic.png> "T")', '![x](https://x.test/m.png "T")'],
    ["![r](https://y.test/==a==.png)", "![r](https://y.test/==a==.png)"],
    ["![r](/images/==a==.png)", "![r](/images/==a==.png)"],
    ["![404](a.png)", "![404](https://x.test/m.png)"],
    ["![A | B](a.png)", "![A | B](https://x.test/m.png)"],
    ["![r](https://y.test/r.png)", "![r](https://y.test/r.png)"],
    ["![r](/images/r.png)", "![r](/images/r.png)"],
  ];
  for (const [input, output] of cases) {
    sent.length = 0;
    expect(await content(input)).toBe(output);
  }
});
test("an image used twice is uploaded once", async () => {
  await publish("![[a.png]] ![[a.png|300]]");
  expect(uploads).toEqual(["a.png"]);
});
test("a failed or missing image stops the publish", async () => {
  mediaStatus = 500;
  for (const body of [
    "![[a.png]]", "![[none.png]]", "![x](none.png)", '![x](none.png "title")', "![x](<none.png>)",
    "![x](img(1)/none.png)", '![x](none.png "A \\"b\\" c")', "![x](none.svg#icon)",
    "![a [b]](none.png)", "| P |\n| --- |\n| ![[none.png\\|300]] |", '<img src="none.png" width="300">', "a <img alt=x src=none.png> b", '<img alt="a > b" src="none.png">', '<title-card>C</title-card><img src="none.png">', '<!-- d --!><img src="none.png">', '<img src="none.png" alt="Where the <title> goes">', "![x][pic]\n\n[pic]: none.png", "---\nmp-url: https://x.test/p\n---\n![x](none.png 'title')",
  ]) {
    const { result, writes } = await publish(body);
    expect(result.success).toBe(false);
    expect(result.error).toContain(body.includes("none") ? "none." : "a.png");
    expect(sent).toEqual([]);
    expect(writes).toEqual([]);
  }
});
test("post-status", async () => {
  expect((await publish("a")).request.properties["post-status"]).toEqual(["draft"]);
  sent.length = 0;
  expect((await publish("---\nmp-url: https://x.test/p\n---\na")).request.replace)
    .toEqual({ content: ["a"] });
  sent.length = 0;
  expect((await publish("---\nmp-url: https://x.test/p\npost-status: draft\n---\na")).request.replace["post-status"])
    .toEqual(["draft"]);
});

test("text that only looks like code does not shield a comment", async () => {
  for (const [input, output] of [
    ["\\` %%s%% \\`", "\\`  \\`"],
    ["```code```\n\n%%s%%", "```code```"],
    ["> `a\n>\n> %%s%% `", "> `a\n>\n>  `"],
    ["a ` b\n- %%s%% `", "a ` b\n-  `"],
    ["# a `\n%%s%% `", "# a `\n `"],
    ["`a\nb` %%s%% `c`", "`a\nb`  `c`"],
    ["> ```\n> a\n\n%%s%% b", "> ```\n> a\n\n b"],
    ["- ```\n  a\n\n%%s%% b", "- ```\n  a\n\n b"],
    ["x\n\n    ```\n%%s%% b", "x\n\n    ```\n b"],
    ["```\r\na\r\n```\r\n%%s%%b", "```\r\na\r\n```\r\nb"],
  ]) expect(await content(input)).toBe(output);
});
test("code in lists and with odd fences is sent as written", async () => {
  for (const code of [
    "- ```\n  example\n\n  ![[a.png]] %%x%%\n  ```",
    "1. a\n\n   ```\n   %%x%%\n   ```",
    "- a\n\n    ```\n    %%x%%\n    ```",
    "```\n```~\n%%literal%%\n```",
    "a `b\n%%c%%` d",
  ]) expect(await content(code)).toBe(code);
  expect(uploads).toEqual([]);
});
test("highlights around URLs", async () => {
  expect(await content("==siehe https://x.test==.")).toBe("<mark>siehe https://x.test</mark>.");
  expect(await content("==[a](https://x.test/?q==)==")).toBe("<mark>[a](https://x.test/?q==)</mark>");
});

test("second review: blocks end where a Markdown parser ends them", async () => {
  for (const [input, output] of [
    ["```md\n> ```\n```\n%%s%%x", "```md\n> ```\n```\nx"],
    ["- # H `\n  %%s%% `", "- # H `\n   `"],
    ["| a | b |\n|---|---|\n| ` | %%s%% ` |", "| a | b |\n|---|---|\n| ` |  ` |"],
    ["%%a%% x %%b\n\n```\nc\n```\n%% y `%%z%%`", "x  y `%%z%%`"],
  ]) expect(await content(input)).toBe(output);
  for (const same of [
    "- > ```\n  > ![[a.png]] %%l%%\n  > ```",
    "`one\n<https://example.test> two %%l%%`",
    "| a |\n|---|\n| `%%l%%` |",
    "[x `%%l%%`](https://x.test)",
    "[x][ref]\n\n[ref]: images/==draft==.png",
    "https://x.test/a(b)/==draft==",
    "\\![x](missing.png)",
  ]) expect(await content(same)).toBe(same);
  expect(uploads).toEqual([]);
});
test("large notes do not block", async () => {
  const start = performance.now();
  await content(Array(30000).fill("A sentence about `code` and %%x%% ordinary text.").join("\n"));
  await content("%%\n\n%% `a` ".repeat(300));
  expect(performance.now() - start).toBeLessThan(5000);
});

test("final review", async () => {
  expect(await content("Public\n\n%% Draft\n%%    %% Internal %%")).toBe("Public");
  expect(await content("| P |\n| --- |\n| ![[a.png\\|300]] |")).toBe("| P |\n| --- |\n| ![a.png](https://x.test/m.png) |");
  uploads.length = 0;
  for (const same of [
    "    ![x](missing.png)\n    Next line",
    "| E |\n| --- |\n| `a \\| b %% l %% [[n]] ![[a.png]]` |",
    '<img src="https://y.test/r.png">',
    '<img src="https://y.test/r.png" src="none.png">',
    '<a title="<img src=none.png>">x</a>',
    "<!-- <img src='none.png'> -->",
  ]) expect(await content(same)).toBe(same);
  sent.length = 0;
  const { result } = await publish("![e](a.png)\n\n![x][pic]\n\n[pic]: missing.png");
  expect(result.error).toContain("missing.png");
  expect(sent).toEqual([]);
  expect(uploads).toEqual([]);
});
test("many multi-line comments do not block", async () => {
  const start = performance.now();
  expect(await content("Entry\n%%\nDraft `note`\n%%\n\n".repeat(4000))).not.toContain("Draft");
  expect(performance.now() - start).toBeLessThan(3000);
});
test("no comment survives outside code in random notes", async () => {
  const bits = ["%%", "%% ", "`", "```", "\n", "\n\n", "    ", "> ", "- ", "| ", "SECRET ", "x ", "~~~"];
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 3000; i++) {
    const note = Array.from({ length: 3 + rnd(14) }, () => bits[rnd(bits.length)]).join("");
    const { text } = protectCode(note);
    expect(text).not.toContain("%%");
    // A second run finds nothing more to remove
    const once = protectCode(note);
    const clean = once.restore(once.text);
    const twice = protectCode(clean);
    expect(twice.restore(twice.text)).toBe(clean);
    // Independent check: rendered, %% shows up inside code elements only
    const html = md.render(clean).replace(/<code[^>]*>[\s\S]*?<\/code>/g, "");
    if (html.includes("%%")) throw new Error(JSON.stringify({ note, clean }));
  }
});

test("closing check: a backtick inside a comment shields nothing", async () => {
  const ticks = Array.from({ length: 20 }, (_, i) => "`".repeat(i + 1));
  const fence = "`".repeat(25);
  const chain = (parts: string[]) =>
    `Start ${parts.join(" ")} ${[...ticks].reverse().join(" ")} ${fence}%% literal %%${fence}`;
  for (const [input, output] of [
    ["%%first `\n%%    %%secret%%`\n\nPublic", "    `\n\nPublic"],
    ["%%`X0%%``P0%%X1`%%P1%%`X2%%P2", "``P0P1P2"],
    ["%%don't ` forget%%use `%%z%%`", "use `%%z%%`"],
    ["` a\n%%\ns1\n\n%%\nfoo %%s2%% `", "` a\n\nfoo  `"],
    [chain(ticks.map((t) => `%% ${t} %%`)), chain(ticks.map(() => ""))],
    ["<textarea><img src=missing.png></textarea>", "<textarea><img src=missing.png></textarea>"],
  ]) expect(await content(input)).toBe(output);
});
