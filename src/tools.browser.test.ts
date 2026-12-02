/**
 * Real Chromium + two loopback HTTP origins. Requires installed Playwright
 * Chromium; no provider or external target is used. Run: npm run test:browser
 *
 * Do not replace these servers with route.fulfill redirect doubles: the
 * regression depends on Chromium's actual HTTP redirect/interception behavior.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { NavigationPolicy } from "./policy.js";
import { PlaywrightBridge } from "./tools.js";

let browser: Browser;

/** Fetch.* rejections seen by any CDP session (observation only; errors still propagate). */
const fetchRejections: string[] = [];
let restoreSend: (() => void) | undefined;

before(async () => {
  // Missing browser binaries must fail this explicit integration command.
  browser = await chromium.launch({ headless: true });
  console.log(`# chromium ${browser.version()}`);

  // Observe protocol rejections so the superseded-navigation case can report
  // whether Chromium really answered "Invalid InterceptionId".
  const probe = await browser.newContext();
  const session = await probe.newCDPSession(await probe.newPage());
  const proto = Object.getPrototypeOf(session) as { send: (...args: unknown[]) => Promise<unknown> };
  const original = proto.send;
  proto.send = function (this: unknown, ...args: unknown[]) {
    const pending = original.apply(this, args);
    const method = String(args[0]);
    if (method.startsWith("Fetch.")) {
      pending.catch((error: Error) => fetchRejections.push(`${method}: ${error.message.split("\n")[0]}`));
    }
    return pending;
  };
  restoreSend = () => { proto.send = original; };
  await probe.close();
});

after(async () => {
  restoreSend?.();
  await browser?.close();
});

type Hit = { path: string; method: string; body: string };
type Handler = (request: IncomingMessage, response: ServerResponse) => void;

async function listen(handler: Handler): Promise<{ server: Server; origin: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

/** Poll a condition with a bounded timeout; never a bare sleep. */
async function waitUntil(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function fixture(
  options: { status?: number; forbidden?: boolean; method?: "GET" | "POST" } = {},
): Promise<{
  page: Page;
  bridge: PlaywrightBridge;
  allowedOrigin: string;
  forbiddenOrigin: string;
  allowedHits: Hit[];
  forbiddenHits: string[];
  dispose: () => Promise<void>;
}> {
  const status = options.status ?? 302;
  const directory = mkdtempSync(join(tmpdir(), "persona-browser-boundary-"));
  const allowedHits: Hit[] = [];
  const forbiddenHits: string[] = [];
  let allowedOrigin = "";
  let allowedServer: Server | undefined;
  let context: BrowserContext | undefined;
  const foreign = await listen((request, response) => {
    forbiddenHits.push(request.url ?? "");
    response.writeHead(302, { Location: `${allowedOrigin}/finish` });
    response.end();
  });

  try {
    const allowed = await listen((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => { body += chunk; });
      request.on("end", () => {
        const path = new URL(request.url ?? "/", allowedOrigin).pathname;
        allowedHits.push({ path, method: request.method ?? "GET", body });
        if (path === "/start") {
          response.writeHead(status, { Location: "/middle" });
        } else if (path === "/middle") {
          response.writeHead(status, {
            Location: options.forbidden === false ? "/finish" : `${foreign.origin}/action`,
            "Set-Cookie": "redirect_fixture=present; Path=/; SameSite=Lax",
          });
        } else {
          response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          response.write(
            '<!doctype html><link rel="icon" href="data:,"><title>Boundary fixture</title>' +
            '<a id="redirect-link" href="/start">Redirect</a>' +
            `<form action="/start" method="${options.method ?? "GET"}">` +
            '<input name="fixture" value="synthetic-value">' +
            '<button id="submit" type="submit">Submit</button></form>',
          );
        }
        response.end();
      });
    });
    allowedServer = allowed.server;
    allowedOrigin = allowed.origin;
    context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    const bridge = new PlaywrightBridge(page, {
      screenshotDir: directory,
      personaSlug: "browser-boundary",
      policy: new NavigationPolicy(`${allowedOrigin}/`),
      runId: "redirect-regression",
    });
    return {
      page, bridge, allowedOrigin, forbiddenOrigin: foreign.origin, allowedHits, forbiddenHits,
      dispose: async () => {
        try {
          await context!.close();
        } finally {
          await Promise.all([close(allowed.server), close(foreign.server)]);
          rmSync(directory, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    await context?.close();
    await Promise.all([close(foreign.server), ...(allowedServer ? [close(allowedServer)] : [])]);
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

for (const status of [301, 302, 303, 307, 308]) {
  test(`HTTP ${status}: allowed → forbidden → allowed is stopped before the foreign server`, {
    timeout: 15_000,
  }, async () => {
    const f = await fixture({ status });
    try {
      await assert.rejects(() => f.bridge.initialNavigate(`${f.allowedOrigin}/start`), /NAVIGATION_BLOCKED/);
      assert.deepEqual(f.forbiddenHits, [], "foreign server must receive zero requests");
      assert.deepEqual(f.allowedHits.slice(0, 2).map(({ path }) => path), ["/start", "/middle"]);
      assert.equal(f.allowedHits.some(({ path }) => path === "/finish"), false);
      assert.ok(f.bridge.stats.policy_blocks >= 1);
      assert.ok(f.bridge.stats.navigation_failures >= 1);
      assert.notEqual(f.page.url(), `${f.allowedOrigin}/finish`);
    } finally {
      await f.dispose();
    }
  });
}

test("allowed relative redirects preserve the final URL and cookies", { timeout: 15_000 }, async () => {
  const f = await fixture({ forbidden: false });
  try {
    await f.bridge.initialNavigate(`${f.allowedOrigin}/start`);
    assert.equal(f.page.url(), `${f.allowedOrigin}/finish`);
    assert.deepEqual(f.allowedHits.map(({ path }) => path), ["/start", "/middle", "/finish"]);
    assert.deepEqual(f.forbiddenHits, []);
    const cookies = await f.page.context().cookies();
    assert.equal(cookies.find(({ name }) => name === "redirect_fixture")?.value, "present");
    assert.equal(f.bridge.stats.policy_blocks, 0);
    assert.equal(f.bridge.stats.navigation_failures, 0);
  } finally {
    await f.dispose();
  }
});

for (const action of ["navigate", "click", "press_key", "background"] as const) {
  test(`${action}: a browser-initiated redirect chain never reaches the forbidden origin`, {
    timeout: 15_000,
  }, async () => {
    const f = await fixture();
    try {
      await f.bridge.initialNavigate(`${f.allowedOrigin}/`);
      let result: string | undefined;
      if (action === "navigate") {
        result = await f.bridge.dispatch("navigate", { url: "/start" });
      } else if (action === "click") {
        result = await f.bridge.dispatch("click", { selector: "#redirect-link" });
      } else if (action === "press_key") {
        // press_key returns before the form's redirect chain runs, so its
        // result cannot carry the block; assert on the settled chain instead.
        await f.page.locator("#submit").focus();
        await f.bridge.dispatch("press_key", { key: "Enter" });
      } else {
        // Page-initiated: no tool result at all. Playwright never creates a
        // Request for the hop the protocol guard refuses, so do not wait for
        // a failure on the forbidden URL; wait for the chain to settle.
        await f.page.evaluate(() => { window.location.href = "/start"; });
      }
      // Settled = the chain was blocked after /middle, or (on a broken
      // boundary) it got past it. Bounded; either way the asserts decide.
      await waitUntil(
        () =>
          (f.bridge.stats.policy_blocks >= 1 && f.allowedHits.some(({ path }) => path === "/middle")) ||
          f.forbiddenHits.length > 0 ||
          f.allowedHits.some(({ path }) => path === "/finish"),
        5_000,
        "the redirect chain to settle",
      );
      if (result !== undefined) assert.match(result, /Policy.*blocked/);
      assert.deepEqual(f.forbiddenHits, [], "foreign server must receive zero requests");
      assert.equal(f.allowedHits.some(({ path }) => path === "/finish"), false, "/finish must never be requested");
      assert.ok(f.bridge.stats.policy_blocks >= 1);
    } finally {
      await f.dispose();
    }
  });
}

for (const status of [302, 303, 307, 308]) {
  test(`HTTP ${status}: allowed form redirects preserve native POST/GET semantics`, {
    timeout: 15_000,
  }, async () => {
    const f = await fixture({ status, forbidden: false, method: "POST" });
    try {
      await f.bridge.initialNavigate(`${f.allowedOrigin}/`);
      await f.bridge.dispatch("click", { selector: "#submit" });
      await f.page.waitForURL(`${f.allowedOrigin}/finish`);
      const start = f.allowedHits.find(({ path }) => path === "/start");
      const finish = f.allowedHits.find(({ path }) => path === "/finish");
      assert.equal(start?.method, "POST");
      assert.equal(start?.body, "fixture=synthetic-value");
      assert.equal(finish?.method, status === 307 || status === 308 ? "POST" : "GET");
      assert.equal(finish?.body, status === 307 || status === 308 ? start?.body : "");
      assert.equal(f.bridge.stats.policy_blocks, 0);
      assert.deepEqual(f.forbiddenHits, []);
    } finally {
      await f.dispose();
    }
  });
}

test("a navigation superseded while Node is stalled is benign: page stays open, no violation", {
  timeout: 90_000,
}, async (t) => {
  // Every destination is allowed and on the target origin. Page JS starts
  // /one and then /two a few ms later while this process's event loop is
  // busy, so Chromium drops the paused /one before the bridge answers it and
  // rejects the late answer with "Invalid InterceptionId". Measured trip
  // conditions (pre-landing check, section 6): gap 10 ms with a 30-60 ms
  // stall tripped the fail-closed path 5/5. Several trials so the case stays
  // meaningful even when one trial's timing does not produce the rejection.
  const trials: Array<[gapMs: number, stallMs: number]> = [
    [10, 30], [10, 60], [20, 60], [10, 30], [10, 60], [20, 60],
  ];
  const directory = mkdtempSync(join(tmpdir(), "persona-browser-superseded-"));
  const hits: string[] = [];
  const { server, origin } = await listen((request, response) => {
    hits.push(request.url ?? "");
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end('<!doctype html><link rel="icon" href="data:,"><title>t</title>ok');
  });
  const rejectionsBefore = fetchRejections.length;
  try {
    for (const [index, [gapMs, stallMs]] of trials.entries()) {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        const bridge = new PlaywrightBridge(page, {
          screenshotDir: directory,
          personaSlug: "browser-superseded",
          policy: new NavigationPolicy(`${origin}/`),
          runId: `superseded-${index}`,
        });
        await bridge.initialNavigate(`${origin}/`);
        const trialRejections = fetchRejections.length;
        await page.evaluate(([gap]) => {
          setTimeout(() => {
            location.href = "/one";
            setTimeout(() => { location.href = "/two"; }, gap);
          }, 50);
        }, [gapMs]);
        await new Promise((resolve) => setTimeout(resolve, 45));
        const stallEnd = Date.now() + stallMs;
        while (Date.now() < stallEnd) { /* busy-stall the Node event loop */ }

        const label = `trial ${index} (gap ${gapMs} ms, stall ${stallMs} ms)`;
        await waitUntil(
          () => page.isClosed() || page.url() === `${origin}/two`,
          10_000,
          `${label}: page to reach /two or close`,
        );
        const invalid = fetchRejections
          .slice(trialRejections)
          .filter((line) => line.includes("Invalid InterceptionId")).length;
        t.diagnostic(`${label}: Invalid InterceptionId rejections=${invalid}`);

        assert.equal(page.isClosed(), false, `${label}: the bridge must not close the page`);
        assert.equal(bridge.stats.policy_blocks, 0, `${label}: no policy block may be recorded`);
        const later = await bridge.dispatch("get_url", {});
        assert.doesNotMatch(later, /Policy|unavailable|TOOL_ACTION_FAILED/, `${label}: ${later}`);
        assert.equal(later, `${origin}/two`, `${label}: the page ends on /two`);
        const navigated = await bridge.dispatch("navigate", { url: "/" });
        assert.match(navigated, /^Navigated to /, `${label}: a later navigate must work: ${navigated}`);
        assert.equal(bridge.stats.policy_blocks, 0);
        assert.equal(bridge.stats.errors, 0);
      } finally {
        await context.close().catch(() => undefined);
      }
    }
    // The case only proves the benign branch if Chromium actually rejected a
    // late answer in at least one trial (bq-7061).
    const observed = fetchRejections
      .slice(rejectionsBefore)
      .filter((line) => line.includes("Invalid InterceptionId")).length;
    assert.ok(
      observed >= 1,
      `no Invalid InterceptionId rejection in ${trials.length} trials: ` +
        "the benign-error branch was not exercised",
    );
  } finally {
    const all = fetchRejections.slice(rejectionsBefore);
    const invalid = all.filter((line) => line.includes("Invalid InterceptionId")).length;
    t.diagnostic(
      `superseded total: Invalid InterceptionId rejections=${invalid}/${trials.length} trials; ` +
      `other Fetch rejections=${all.length - invalid}`,
    );
    await close(server);
    rmSync(directory, { recursive: true, force: true });
  }
});

// bq-7115: the run ends with bridge.close(). The two cases below drive the
// real close; the signed-evidence order is covered in index.test.ts.
const PLAIN_PAGE = '<!doctype html><link rel="icon" href="data:,"><title>t</title>ok';

/** One trial: open a guarded page, let it queue navigations, close the bridge. */
async function closeTrial(
  origin: string,
  directory: string,
  runId: string,
  target: string,
  gapMs: number,
): Promise<{ before: number; atClose: number; later: number; pageClosed: boolean }> {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const bridge = new PlaywrightBridge(page, {
      screenshotDir: directory,
      personaSlug: "browser-close",
      policy: new NavigationPolicy(`${origin}/`),
      runId,
    });
    await bridge.initialNavigate(`${origin}/`);
    // Six top-level navigations a few ms apart, so one is under way as the
    // close starts.
    await page.evaluate(([href, gap]) => {
      for (let i = 0; i < 6; i++) {
        setTimeout(() => { location.href = `${href}?i=${i}`; }, (gap as number) * i);
      }
    }, [target, gapMs] as const);
    const before = bridge.stats.policy_blocks;
    await bridge.close();
    const atClose = bridge.stats.policy_blocks;
    // Watching for something that must NOT happen needs a fixed window.
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { before, atClose, later: bridge.stats.policy_blocks, pageClosed: page.isClosed() };
  } finally {
    await context.close().catch(() => undefined);
  }
}

test("close() counts a redirect delivered while it is awaited, and none arrives after it (bq-7115)", {
  timeout: 120_000,
}, async (t) => {
  // Measured on Chromium 1208 (42 trials): the block landed while the close
  // was awaited in 20 and the count never moved after the close resolved.
  // Trials go on until one shows the block landing during the close, so the
  // case only passes when the shutdown window was really exercised.
  const gaps = [1, 2, 3, 5, 8];
  const minTrials = 6;
  const maxTrials = 30;
  const directory = mkdtempSync(join(tmpdir(), "persona-browser-close-"));
  const forbiddenHits: string[] = [];
  const foreign = await listen((request, response) => {
    forbiddenHits.push(request.url ?? "");
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(PLAIN_PAGE);
  });
  const allowed = await listen((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(PLAIN_PAGE);
  });
  let trials = 0;
  let duringClose = 0;
  try {
    while (trials < maxTrials && (trials < minTrials || duringClose === 0)) {
      const gapMs = gaps[trials % gaps.length];
      const label = `trial ${trials} (gap ${gapMs} ms)`;
      const result = await closeTrial(
        allowed.origin, directory, `close-${trials}`, `${foreign.origin}/landing`, gapMs,
      );
      trials++;
      t.diagnostic(
        `${label}: blocks before=${result.before} at close=${result.atClose} later=${result.later}`,
      );
      assert.equal(result.later, result.atClose, `${label}: a block was counted after close() resolved`);
      assert.equal(result.pageClosed, true, `${label}: close() must leave no page`);
      if (result.atClose > result.before) duringClose++;
    }
    assert.deepEqual(forbiddenHits, [], "foreign server must receive zero requests");
    assert.ok(
      duringClose >= 1,
      `no block landed during close() in ${trials} trials: the shutdown window was not exercised`,
    );
  } finally {
    t.diagnostic(`close total: block landed during close() in ${duringClose}/${trials} trials`);
    await Promise.all([close(foreign.server), close(allowed.server)]);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an allowed navigation under way when the bridge closes is not a policy block (bq-7115)", {
  timeout: 120_000,
}, async (t) => {
  // The target answers late, so the page's navigations are still pending as
  // the context goes away and Chromium refuses the bridge's late answers.
  // Trials go on until one such refusal was seen.
  const gaps = [1, 2, 3, 5, 8];
  const minTrials = 4;
  const maxTrials = 30;
  const directory = mkdtempSync(join(tmpdir(), "persona-browser-close-allowed-"));
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const { server, origin } = await listen((request, response) => {
    const answer = () => {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(PLAIN_PAGE);
    };
    if ((request.url ?? "").startsWith("/slow")) {
      const timer = setTimeout(() => { timers.delete(timer); answer(); }, 300);
      timers.add(timer);
      return;
    }
    answer();
  });
  const rejectionsBefore = fetchRejections.length;
  const refused = () => fetchRejections
    .slice(rejectionsBefore)
    .filter((line) => !line.includes("Invalid InterceptionId")).length;
  let trials = 0;
  try {
    while (trials < maxTrials && (trials < minTrials || refused() === 0)) {
      const gapMs = gaps[trials % gaps.length];
      const label = `trial ${trials} (gap ${gapMs} ms)`;
      const result = await closeTrial(origin, directory, `close-allowed-${trials}`, "/slow", gapMs);
      trials++;
      t.diagnostic(`${label}: blocks at close=${result.atClose} later=${result.later}; refused answers so far=${refused()}`);
      assert.equal(result.atClose, 0, `${label}: the bridge's own close was counted as a policy block`);
      assert.equal(result.later, 0, `${label}: a policy block was counted after close() resolved`);
    }
    assert.ok(
      refused() >= 1,
      `no answer was refused during close() in ${trials} trials: the case was not exercised`,
    );
  } finally {
    t.diagnostic(`close-allowed total: refused answers=${refused()} over ${trials} trials`);
    for (const timer of timers) clearTimeout(timer);
    await close(server);
    rmSync(directory, { recursive: true, force: true });
  }
});

// bq-7127: if the context close fails, the run closes the browser itself
// before its last sample (index.ts). This case drives that order for real: a
// context that refuses to close and stays open, then the browser's own close.
// Each trial has a private browser, because the shared one must outlive it.
test("after a failed context close, the browser's close counts a redirect delivered while it is awaited, and none arrives after it (bq-7127)", {
  timeout: 180_000,
}, async (t) => {
  // The page starts forbidden top-level redirects a few ms apart while this
  // process's event loop is busy, so their paused requests are still unread
  // when the browser's close starts and are handled while it is awaited
  // (measured: the close alone, with no stall, saw a block land during it in
  // 4 of 6 trials on a quiet machine and 1 of 20 inside the whole suite).
  // Trials go on until one shows a block landing during the close, so the
  // case only passes when that window was really exercised.
  const gaps = [1, 2, 3, 5, 8];
  const minTrials = 4;
  const maxTrials = 30;
  const directory = mkdtempSync(join(tmpdir(), "persona-browser-close-fallback-"));
  const forbiddenHits: string[] = [];
  const foreign = await listen((request, response) => {
    forbiddenHits.push(request.url ?? "");
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(PLAIN_PAGE);
  });
  const allowed = await listen((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(PLAIN_PAGE);
  });
  let trials = 0;
  let duringClose = 0;
  try {
    while (trials < maxTrials && (trials < minTrials || duringClose === 0)) {
      const gapMs = gaps[trials % gaps.length];
      const label = `trial ${trials} (gap ${gapMs} ms)`;
      const own = await chromium.launch({ headless: true });
      try {
        const context = await own.newContext();
        const page = await context.newPage();
        const bridge = new PlaywrightBridge(page, {
          screenshotDir: directory,
          personaSlug: "browser-close-fallback",
          policy: new NavigationPolicy(`${allowed.origin}/`),
          runId: `close-fallback-${trials}`,
        });
        await bridge.initialNavigate(`${allowed.origin}/`);
        context.close = async () => { throw new Error("synthetic context close failure"); };
        await page.evaluate(([href, gap]) => {
          for (let i = 0; i < 6; i++) {
            setTimeout(() => { location.href = `${href}?i=${i}`; }, 10 + (gap as number) * i);
          }
        }, [`${foreign.origin}/landing`, gapMs] as const);
        await assert.rejects(bridge.close(), /synthetic context close failure/);
        assert.equal(page.isClosed(), false, `${label}: the page must still be live after the failed close`);
        const stallEnd = Date.now() + 80;
        while (Date.now() < stallEnd) { /* busy-stall the Node event loop */ }
        const before = bridge.stats.policy_blocks;
        await own.close();
        const atClose = bridge.stats.policy_blocks;
        // Watching for something that must NOT happen needs a fixed window.
        await new Promise((resolve) => setTimeout(resolve, 300));
        const later = bridge.stats.policy_blocks;
        trials++;
        t.diagnostic(`${label}: blocks before=${before} at close=${atClose} later=${later}`);
        assert.equal(later, atClose, `${label}: a block was counted after the browser's close resolved`);
        assert.equal(page.isClosed(), true, `${label}: the browser's close must leave no page`);
        if (atClose > before) duringClose++;
      } finally {
        await own.close().catch(() => undefined);
      }
    }
    assert.deepEqual(forbiddenHits, [], "foreign server must receive zero requests");
    assert.ok(
      duringClose >= 1,
      `no block landed during the browser's close in ${trials} trials: the window was not exercised`,
    );
  } finally {
    t.diagnostic(`close-fallback total: block landed during the browser's close in ${duringClose}/${trials} trials`);
    await Promise.all([close(foreign.server), close(allowed.server)]);
    rmSync(directory, { recursive: true, force: true });
  }
});
