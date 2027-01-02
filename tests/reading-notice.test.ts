import { afterEach, expect, it, vi } from "vitest";
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
it("waits for visibility, deduplicates navigation displays, and drops raw referrers before sending", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  let visible = false;
  const listeners = new Set<() => void>();
  vi.stubGlobal("window", { history: { state: { key: "first" } } });
  vi.stubGlobal("location", new URL("https://forum.example/t/1?lang=en&sl=en"));
  vi.stubGlobal("document", { get visibilityState() { return visible ? "visible" : "hidden"; }, referrer: "https://www.google.com/search?q=private+words",
    addEventListener: (name: string, fn: () => void) => { if (name === "visibilitychange") listeners.add(fn); }, removeEventListener: (_: string, fn: () => void) => listeners.delete(fn) });
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ counted: false }) }); vi.stubGlobal("fetch", fetch);
  const { markTopicRead } = await import("~/lib/translation-seen");
  const display = { page: "/t/1?lang=en&sl=en" };
  const cleanup = markTopicRead(display.page, "en", false);
  expect(fetch).not.toHaveBeenCalled();
  listeners.forEach(fn => fn());
  expect(fetch).not.toHaveBeenCalled();
  visible = true; listeners.forEach(fn => fn());
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ intent: "read", ids: [], internal: false, shared: true, referrerHost: "www.google.com", shown: "original" });
  expect(fetch.mock.calls[0][1].body).not.toContain("private");
  const again = markTopicRead(display.page, "en", false);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(listeners.size).toBe(0);
  cleanup(); again();
  vi.stubGlobal("location", new URL("https://forum.example/t/2"));
  markTopicRead("/t/2", "en", false)();
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({ internal: true, referrerHost: "" });
});
it("removes hidden-page callbacks when navigation leaves before the page becomes visible", async () => {
  vi.resetModules();
  let visible = false;
  const listeners = new Set<() => void>();
  vi.stubGlobal("window", { history: { state: null } });
  vi.stubGlobal("location", new URL("https://forum.example/t/3"));
  vi.stubGlobal("document", { get visibilityState() { return visible ? "visible" : "hidden"; }, referrer: "",
    addEventListener: (_: string, fn: () => void) => listeners.add(fn), removeEventListener: (_: string, fn: () => void) => listeners.delete(fn) });
  const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  const { markTopicRead } = await import("~/lib/translation-seen");
  markTopicRead("/t/3", "en", false)();
  visible = true; listeners.forEach(fn => fn());
  expect(fetch).not.toHaveBeenCalled();
});

async function arrivalTab(referrer: string) {
  vi.resetModules();
  vi.useFakeTimers();
  const fetch = vi.fn().mockImplementation(async () => counted());
  stubTab(fetch, referrer);
  const { markTopicRead } = await import("~/lib/translation-seen");
  function open(page: string, direct = false) {
    if (!direct) vi.stubGlobal("window", { history: { state: { key: page } } });
    vi.stubGlobal("location", new URL(page, "https://forum.example"));
    markTopicRead(page, "en", false)();
  }
  return { open, fetch, bodies: () => fetch.mock.calls.map(([, init]) => JSON.parse(init.body)) };
}

const outside = "https://outside.example/private?q=terms";
const opening = { intent: "read", ids: [], shown: "original", shared: false };
const externalRead = { ...opening, internal: false, referrerHost: "outside.example" };
const internalRead = { ...opening, internal: true, referrerHost: "" };

it("keeps only the arrival host for the first article after a list, even with a later share marker", async () => {
  const { open, bodies } = await arrivalTab(outside);
  open("/t/4?sl=en");
  await vi.advanceTimersByTimeAsync(0);
  open("/t/5");
  expect(bodies()).toEqual([externalRead, internalRead]);
});

it.each(["", "https://forum.example/private?q=terms", "https://forum.example/v/garden/embed/more"])(
  "keeps list navigation internal for an unknown or local arrival (%s)", async referrer => {
    const { open, bodies } = await arrivalTab(referrer);
    open("/t/4");
    expect(bodies()).toEqual([internalRead]);
  },
);

it("reserves the arrival for a pending report even if a later report fails first", async () => {
  const { open, fetch, bodies } = await arrivalTab(outside);
  const first = delayedOpen();
  fetch.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error("Offline"));
  open("/t/4");
  open("/t/5");
  await vi.advanceTimersByTimeAsync(0);
  open("/t/6");
  first.resolve(opened());
  await vi.advanceTimersByTimeAsync(0);
  expect(bodies()).toEqual([externalRead, internalRead, internalRead]);
});

it.each(["network", "HTTP"])("lets the next article take the arrival after %s failure", async failure => {
  const { open, fetch, bodies } = await arrivalTab(outside);
  if (failure === "network") fetch.mockRejectedValueOnce(new Error("Offline"));
  else fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
  open("/t/4");
  await vi.advanceTimersByTimeAsync(0);
  open("/t/5");
  expect(bodies()).toEqual([externalRead, externalRead]);
});

it.each([true, false])("reports an embedded list without its URL only once (direct: %s)", async direct => {
  const { open, bodies } = await arrivalTab("https://forum.example/v/garden/embed?lang=en&limit=5");
  open("/t/4?sl=en", direct);
  await vi.advanceTimersByTimeAsync(0);
  open("/t/5");
  expect(bodies()).toEqual([{ ...opening, internal: false, embedded: true, shared: direct, referrerHost: "" }, internalRead]);
});

it.each(["article", "list"])("does not reuse the arrival after reloading the %s once an article was counted in this tab", async reloaded => {
  const { open, bodies } = await arrivalTab(outside);
  open("/t/4");
  await vi.advanceTimersByTimeAsync(0);
  vi.resetModules();
  const page = reloaded === "article" ? "/t/4" : "/v/garden";
  const history = { state: { key: page } };
  vi.stubGlobal("window", { history });
  const { markTopicRead } = await import("~/lib/translation-seen");
  if (reloaded === "article") markTopicRead(page, "en", false)();
  history.state = { key: "/t/5" };
  vi.stubGlobal("location", new URL("https://forum.example/t/5"));
  markTopicRead("/t/5", "en", false)();
  expect(bodies()).toEqual([externalRead, internalRead]);
});

it("does not treat an embed path on another origin as a local embedded list", async () => {
  const { open, bodies } = await arrivalTab("https://outside.example/v/garden/embed?lang=en");
  open("/t/4");
  expect(bodies()).toEqual([externalRead]);
});

it.each([
  ["/t/5?lang=ja&sl=ja", "/t/5?lang=ja", true],
  ["/t/5?lang=en", "/t/5?lang=en&sl=en", false],
  ["/t/5?lang=ja&posted=5&edited=5&followed=1", "/t/5?lang=ja", false],
] as const)("preserves arrival classification after transient query changes from %s to %s", async (page, address, shared) => {
  vi.resetModules();
  vi.stubGlobal("window", { history: { state: { key: "arrival" } } });
  vi.stubGlobal("location", new URL(address, "https://forum.example"));
  vi.stubGlobal("document", { visibilityState: "visible", referrer: "", addEventListener() {}, removeEventListener() {} });
  const fetch = vi.fn().mockResolvedValue({ ok: true }); vi.stubGlobal("fetch", fetch);
  const { markTopicRead } = await import("~/lib/translation-seen");
  const display = { page };
  markTopicRead(display.page, "en", false)();
  expect(fetch).toHaveBeenCalledTimes(1);
  markTopicRead(`${address}#reply`, "en", false)();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe(`/t/5/translations${new URL(address, "https://forum.example").search}`);
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ internal: false, shared });

});

function stubTab(fetch: ReturnType<typeof vi.fn>, referrer = "") {
  const saved = new Map<string, string>();
  vi.stubGlobal("window", { history: { state: null } });
  vi.stubGlobal("document", { visibilityState: "visible", referrer, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("location", new URL("https://forum.example/t/6?lang=ja"));
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  });
  return saved;
}

const counted = () => ({ ok: true, json: async () => ({ counted: true }) });

it.each([
  { result: "counted false", startsVisible: true, counted: false, elapsed: 0 },
  { result: "counted true and the deduplication window expires", startsVisible: false, counted: true, elapsed: 1_800_000 },
])("does not resend on tab return after $result", async ({ startsVisible, counted, elapsed }) => {
  vi.resetModules();
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ counted }) });
  stubTab(fetch);
  const tab = Object.assign(new EventTarget(), { visibilityState: startsVisible ? "visible" : "hidden", referrer: "" });
  vi.stubGlobal("document", tab);
  const setVisibility = (state: string) => {
    tab.visibilityState = state;
    tab.dispatchEvent(new Event("visibilitychange"));
  };
  const { markTopicRead } = await import("~/lib/translation-seen");
  const cleanup = markTopicRead("/t/6?lang=ja", "ja", false);
  if (!startsVisible) setVisibility("visible");
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(1);

  setVisibility("hidden");
  await vi.advanceTimersByTimeAsync(elapsed);
  setVisibility("visible");
  expect(fetch).toHaveBeenCalledTimes(1);
  cleanup();
});

it("keeps the actual language and version distinct across reloads with a fixed 30-minute expiry", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  const fetch = vi.fn().mockImplementation(async () => counted());
  const saved = stubTab(fetch);
  const page = "/t/6?lang=ja";
  let { markTopicRead } = await import("~/lib/translation-seen");
  markTopicRead(page, "ja", false, "fixture-mark")();
  await vi.advanceTimersByTimeAsync(0);
  markTopicRead(page, "en", true)();
  await vi.advanceTimersByTimeAsync(0);
  markTopicRead(page, "fr", true)();
  await vi.advanceTimersByTimeAsync(0);
  markTopicRead(page, "ja", false)();
  await vi.advanceTimersByTimeAsync(1_799_999);
  vi.resetModules();
  ({ markTopicRead } = await import("~/lib/translation-seen"));
  markTopicRead(page, "ja", false)();
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(init.body).internal)).toEqual([false, true, true]);
  expect([...saved.keys()]).toEqual(["tomola:read-dedupe:v1"]);
  expect(Object.keys(JSON.parse([...saved.values()][0]))).toEqual(["/t/6:ja:orig", "/t/6:en:tr", "/t/6:fr:tr"]);
  expect([...saved.values()][0]).not.toContain("fixture-mark");
  await vi.advanceTimersByTimeAsync(1);
  markTopicRead(page, "ja", false)();
  expect(fetch).toHaveBeenCalledTimes(4);
});

it.each(["access", "quota"])("uses the same fixed window in memory when storage fails on %s", async mode => {
  vi.resetModules();
  vi.useFakeTimers();
  const fetch = vi.fn().mockImplementation(async () => counted());
  stubTab(fetch);
  const fail = () => { throw new Error("Storage unavailable"); };
  vi.stubGlobal("sessionStorage", { getItem: mode === "access" ? fail : () => null, setItem: fail });
  const { markTopicRead } = await import("~/lib/translation-seen");
  const report = () => markTopicRead("/t/6?lang=ja", "ja", false)();
  report();
  await vi.advanceTimersByTimeAsync(0);
  report();
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_800_000);
  report();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("evicts the oldest record after 100 successes", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  const fetch = vi.fn().mockImplementation(async () => counted());
  const saved = stubTab(fetch);
  const { markTopicRead } = await import("~/lib/translation-seen");
  const report = (id: number) => {
    vi.stubGlobal("location", new URL(`https://forum.example/t/${id}`));
    markTopicRead(`/t/${id}`, "ja", false)();
  };
  for (let id = 1; id <= 101; id++) {
    report(id);
    await vi.advanceTimersByTimeAsync(1);
  }
  expect(Object.keys(JSON.parse([...saved.values()][0]))).toHaveLength(100);
  report(2);
  expect(fetch).toHaveBeenCalledTimes(101);
  report(1);
  expect(fetch).toHaveBeenCalledTimes(102);
});

it("allows another attempt after transport failure, HTTP error, or counted false", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  const fetch = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce({ ok: false, arrayBuffer: async () => new ArrayBuffer(0) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ counted: false }) }).mockImplementation(async () => counted());
  const saved = stubTab(fetch);
  const { markTopicRead } = await import("~/lib/translation-seen");
  for (let i = 0; i < 3; i++) {
    markTopicRead("/t/6?lang=ja", "ja", false)();
    await vi.advanceTimersByTimeAsync(0);
    expect(saved.size).toBe(0);
  }
  markTopicRead("/t/6?lang=ja", "ja", false)();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(saved.size).toBe(1);
  expect(fetch.mock.calls.map(([, request]) => JSON.parse(request.body).internal)).toEqual([false, false, false, true]);
});

function observeTab() {
  const fetch = vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) });
  const saved = stubTab(fetch);
  const tab = Object.assign(new EventTarget(), { visibilityState: "visible", referrer: "" });
  vi.stubGlobal("document", tab);
  const observers: (() => void)[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      // A queued callback can still arrive after disconnect.
      observers.push(() => callback([{ isIntersecting: true }]));
    }
    observe() {}
    disconnect() {}
  });
  const change = (state: string) => {
    tab.visibilityState = state;
    tab.dispatchEvent(new Event("visibilitychange"));
  };
  const requests = () => fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
  return { saved, fetch, change, observers, requests, target: {} as Element };
}

it.each([true, false])("only sends an early visible end after a successful read (counted %s)", async success => {
  vi.resetModules();
  vi.useFakeTimers();
  const { fetch, change, observers, requests, target, saved } = observeTab();
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ counted: success, endMark: "daily" }) });
  const { markTopicRead } = await import("~/lib/translation-seen");
  const stop = markTopicRead("/t/6?lang=ja", "ja", false, undefined, target);
  const seen = observers[0];
  seen();
  change("hidden");
  await vi.advanceTimersByTimeAsync(0);
  expect(requests().map(r => r.intent)).toEqual(["read"]);
  change("visible");
  seen();
  change("hidden");
  change("visible");
  stop();
  markTopicRead("/t/6?lang=ja", "ja", false, undefined, target)();
  expect(requests().filter(r => r.intent === "end")).toEqual(success ? [{ intent: "end", ids: [], mark: "daily" }] : []);
  expect([...saved.values()].join("")).not.toContain("daily");
});

it("ignores stale and background intersections across language, version and topic switches", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  const { fetch, change, observers, requests, target } = observeTab();
  for (const endMark of ["ja", "en", "fr"]) fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ counted: true, endMark }) });
  const { markTopicRead } = await import("~/lib/translation-seen");
  const page = "/t/6?lang=ja";
  const stop = markTopicRead(page, "ja", false, undefined, target);
  change("hidden");
  observers[0]();
  await vi.advanceTimersByTimeAsync(0);
  change("visible");
  stop();
  const translated = markTopicRead(page, "en", true, undefined, target);
  const stale = observers.at(-1)!;
  translated();
  const french = markTopicRead(page, "fr", true, undefined, target);
  await vi.advanceTimersByTimeAsync(0);
  stale();
  const current = observers.at(-1)!;
  vi.stubGlobal("location", new URL("https://forum.example/t/7"));
  current();
  expect(requests().map(r => r.intent)).toEqual(["read", "read", "read"]);
  french();
  vi.stubGlobal("location", new URL("https://forum.example/t/6?lang=ja"));
  const again = markTopicRead(page, "en", true, undefined, target);
  observers.at(-1)!();
  observers.at(-1)!();
  expect(requests().slice(3)).toEqual([{ intent: "end", ids: [], mark: "en" }]);
  again();
});

async function readingTab(webdriver = false) {
  vi.resetModules();
  vi.useFakeTimers();
  const { fetch, saved, requests, observers, target } = observeTab();
  vi.stubGlobal("navigator", { webdriver });
  type Listener = (event: object) => void;
  const listeners = new Map<string, Set<Listener>>();
  const tab = {
    visibilityState: "visible", referrer: "",
    addEventListener(name: string, fn: Listener, opts: AddEventListenerOptions) {
      expect(opts.passive).toBe(true);
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(fn);
    },
    removeEventListener(name: string, fn: Listener) { listeners.get(name)?.delete(fn); },
  };
  vi.stubGlobal("document", tab);
  function emit(type: string, fields = {}) {
    for (const fn of [...listeners.get(type) ?? []]) fn({ type, isTrusted: true, ...fields });
  }
  function change(state: string) {
    tab.visibilityState = state;
    emit("visibilitychange");
  }
  const clean = () => {
    expect([...listeners.values()].flatMap(group => [...group])).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  };
  const { markTopicRead } = await import("~/lib/translation-seen");
  const open = (lang: "ja" | "en" = "ja", translated = false, end?: Element) =>
    markTopicRead(location.pathname + location.search, lang, translated, undefined, end);
  const confirmations = () => requests().filter(request => request.intent === "confirm");
  return { open, emit, change, fetch, clean, confirmations, requests, saved, observers, target };
}

const opened = (confirmMark = "signed", counted = true) => ({
  ok: true, json: async () => ({ counted, confirmMark, endMark: "end" }),
});

function delayedOpen() {
  let resolve!: (response: ReturnType<typeof opened>) => void;
  const promise = new Promise<ReturnType<typeof opened>>(done => { resolve = done; });
  return { promise, resolve };
}

it.each(["wheel", "touchstart", "pointerdown", "keydown", "pointermove"])("waits for ten visible seconds after early %s input", async type => {
  const { open, fetch, emit, change, confirmations, clean, saved } = await readingTab();
  fetch.mockResolvedValueOnce(opened()).mockRejectedValueOnce(new Error("Offline"));
  const stop = open();
  await vi.advanceTimersByTimeAsync(2000);
  emit(type, { movementY: -1 });
  await vi.advanceTimersByTimeAsync(1000);
  change("hidden");
  await vi.advanceTimersByTimeAsync(60_000);
  change("visible");
  await vi.advanceTimersByTimeAsync(6999);
  expect(confirmations()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  clean();
  emit(type, { movementX: 1 });
  stop();
  open();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(confirmations()).toEqual([{ intent: "confirm", ids: [], mark: "signed" }]);
  expect([...saved.keys()]).toEqual(["tomola:read-dedupe:v1"]);
  expect([...saved.values()].join("")).not.toContain("signed");
  clean();
});

it("ignores synthetic movement, scrolling, untrusted and hidden input and confirms immediately on late input", async () => {
  const { open, fetch, emit, change, confirmations, clean } = await readingTab();
  fetch.mockResolvedValueOnce(opened());
  open();
  emit("scroll");
  emit("pointermove", { movementX: 0, movementY: 0 });
  emit("wheel", { isTrusted: false });
  change("hidden");
  emit("touchstart");
  change("visible");
  await vi.advanceTimersByTimeAsync(40_000);
  expect(confirmations()).toEqual([]);
  emit("pointermove", { movementX: 1, movementY: 0 });
  expect(confirmations()).toHaveLength(1);
  clean();
});

it.each([true, false])("waits for a delayed opening response before confirming (counted %s)", async success => {
  const { open, fetch, emit, confirmations, clean } = await readingTab();
  const delayed = delayedOpen();
  fetch.mockReturnValueOnce(delayed.promise);
  open();
  emit("keydown");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(confirmations()).toEqual([]);
  delayed.resolve(opened("late", success));
  await vi.advanceTimersByTimeAsync(0);
  expect(confirmations()).toHaveLength(success ? 1 : 0);
  clean();
});

it.each([true, false])("keeps early end reports independent of read eligibility (webdriver %s)", async webdriver => {
  const { open, fetch, emit, requests, clean, observers, target } = await readingTab(webdriver);
  fetch.mockResolvedValueOnce(opened());
  open("ja", false, target);
  observers[0]();
  emit("wheel");
  await vi.advanceTimersByTimeAsync(12_000);
  expect(requests().map(r => r.intent)).toEqual(webdriver ? ["read", "end"] : ["read", "end", "confirm"]);
  clean();
});

it("still observes the end after confirmation", async () => {
  const { open, fetch, emit, requests, clean, observers, target } = await readingTab();
  fetch.mockResolvedValueOnce(opened());
  open("ja", false, target);
  emit("wheel");
  await vi.advanceTimersByTimeAsync(10_000);
  observers[0]();
  expect(requests().map(r => r.intent)).toEqual(["read", "confirm", "end"]);
  clean();
});

it("resumes only the same language and rendition, even across a late response during navigation", async () => {
  const { open, fetch, emit, confirmations, clean } = await readingTab();
  const delayed = delayedOpen();
  fetch.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce(opened("translated")).mockResolvedValueOnce(opened("other"));
  const stop = open();
  emit("wheel");
  await vi.advanceTimersByTimeAsync(4000);
  stop();
  clean();
  const translated = open("ja", true);
  delayed.resolve(opened("first"));
  await vi.advanceTimersByTimeAsync(12_000);
  translated();
  clean();
  const other = open("en", true);
  emit("keydown");
  vi.stubGlobal("location", new URL("https://forum.example/t/7"));
  await vi.advanceTimersByTimeAsync(12_000);
  clean();
  other();
  vi.stubGlobal("location", new URL("https://forum.example/t/6?lang=ja"));
  open();
  await vi.advanceTimersByTimeAsync(5999);
  expect(confirmations()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(confirmations().map(r => r.mark)).toEqual(["first"]);
  clean();
  open("ja", true);
  emit("touchstart");
  expect(confirmations().map(r => r.mark)).toEqual(["first", "translated"]);
  clean();
});
