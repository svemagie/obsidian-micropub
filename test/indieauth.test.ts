import { expect, mock, test } from "bun:test";

const HTML = '<link rel="authorization_endpoint" href="https://x.test/auth"><link rel="token_endpoint" href="https://x.test/token">';
let html = HTML;
const posts: string[] = [];
mock.module("obsidian", () => ({
  requestUrl: async (req: { url: string; method: string; body?: string }) => {
    if (req.method !== "POST") return { text: html };
    posts.push(new URLSearchParams(req.body).get("code") ?? "");
    return { status: 200, json: { access_token: "t", me: "https://x.test/" } };
  },
  moment: { locale: () => "en" },
}));

const opened: string[] = [];
const calls: string[] = [];
const main = {
  open: (url: string) => opened.push(new URL(url).searchParams.get("state")!),
  focus: () => {
    calls.push("focus");
    // The focus event arrives a little later
    setTimeout(() => ((globalThis as any).activeWindow = main), 150);
  },
  localStorage: { getItem: () => null },
};
(globalThis as any).window = main;

const { IndieAuth, handleProtocolCallback } = await import("../src/IndieAuth");
const { closeSettings } = await import("../src/closeSettings");
const until = async (ok: () => boolean) => {
  while (!ok()) await new Promise((r) => setTimeout(r, 1));
};

test("the timer of an earlier attempt does not end a later one", async () => {
  const timers: Array<{ fn: () => void; active: boolean }> = [];
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  const start = async () => {
    const before = opened.length;
    (globalThis as any).setTimeout = (fn: () => void) => timers.push({ fn, active: true }) - 1;
    (globalThis as any).clearTimeout = (i: number) => { if (timers[i]) timers[i].active = false; };
    const result = IndieAuth.signIn("https://x.test");
    for (let i = 0; i < 50 && opened.length === before; i++) await Promise.resolve();
    return { result, state: opened.at(-1)! };
  };
  try {
    await start();
    const second = await start();
    expect(timers.length).toBe(2);
    // Five minutes after the first attempt
    if (timers[0].active) timers[0].fn();
    handleProtocolCallback({ code: "c2", state: second.state });
    expect((await second.result).accessToken).toBe("t");
    expect(posts).toEqual(["c2"]);
    expect(timers.some((t) => t.active)).toBe(false);
  } finally {
    globalThis.setTimeout = real.set;
    globalThis.clearTimeout = real.clear;
  }
});

test("the tab of an earlier attempt is ignored, the current one completes", async () => {
  const before = opened.length;
  const result = IndieAuth.signIn("https://x.test");
  await until(() => opened.length > before);
  const sent = posts.length;
  handleProtocolCallback({ code: "old", state: "earlier" });
  handleProtocolCallback({ code: "noState" });
  await new Promise((r) => setTimeout(r, 20));
  expect(posts.length).toBe(sent);
  handleProtocolCallback({ code: "c3", state: opened.at(-1)! });
  expect((await result).accessToken).toBe("t");
  expect(posts.slice(sent)).toEqual(["c3"]);
});

test("an unusable endpoint fails at once and leaves no timer behind", async () => {
  const real = globalThis.setTimeout;
  let timers = 0;
  html = '<link rel="authorization_endpoint" href="/auth"><link rel="token_endpoint" href="/token">';
  (globalThis as any).setTimeout = (...args: any[]) => { if (args[1] >= 60000) timers++; return (real as any)(...args); };
  try {
    await expect(IndieAuth.signIn("https://x.test")).rejects.toThrow();
    expect(timers).toBe(0);
  } finally {
    globalThis.setTimeout = real;
    html = HTML;
  }
});

test("settings are closed and the main window is active before sign-in goes on", async () => {
  (globalThis as any).activeWindow = {};
  await closeSettings({ setting: { close: () => calls.push("close") } } as any);
  expect(calls).toEqual(["close", "focus"]);
  expect((globalThis as any).activeWindow).toBe(main);
});
