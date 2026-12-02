/**
 * Playwright bridge boundary tests. These use an in-memory browser double so
 * popup timing and navigation failures are deterministic and do not require
 * network access. Redirects follow the locked SDK's semantics: only the first
 * request is routed and only the final document commits; every hop passes the
 * protocol (CDP) double. Real HTTP/browser coverage lives in
 * tools.browser.test.ts (npm run test:browser).
 *
 * Run: npm test
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Page } from "playwright";
import { NavigationPolicy } from "./policy.js";
import { PlaywrightBridge } from "./tools.js";
import { AnthropicProvider, OpenAIProvider } from "./loop.js";
import type { ToolName } from "./schema.js";

type FrameListener = (frame: FakeFrame) => void;
type PageListener = (page: FakePage) => void;
type RouteHandler = (route: FakeRoute) => Promise<void> | void;

class FakeFrame {
  constructor(readonly owner: FakePage) {}
  page(): FakePage {
    return this.owner;
  }
}

class FakeRequest {
  constructor(
    private readonly target: string,
    private readonly ownerFrame: FakeFrame,
  ) {}
  url(): string {
    return this.target;
  }
  frame(): FakeFrame {
    return this.ownerFrame;
  }
  isNavigationRequest(): boolean {
    return true;
  }
  resourceType(): string {
    return "document";
  }
}

class FakeRoute {
  aborted = false;

  constructor(private readonly req: FakeRequest) {}
  request(): FakeRequest {
    return this.req;
  }
  async abort(): Promise<void> {
    this.aborted = true;
  }
  async continue(): Promise<void> {}
}

type PausedRequest = {
  requestId: string;
  frameId: string;
  resourceType: string;
  request: { url: string };
};

/** Chromium's answer when a paused request was already dropped (e.g. superseded). */
function alreadyGone(method: string): Error {
  return new Error(`cDPSession.send: Protocol error (${method}): Invalid InterceptionId.`);
}

/** Protocol delivery only: the bridge, not the double, decides policy. */
class FakeCDPSession {
  enabled = false;
  setupError: Error | undefined;
  /** Persistent rejection for every continue/fail answer. */
  commandError: Error | undefined;
  /** One-shot rejections keyed by method. */
  readonly nextErrors = new Map<string, Error>();
  readonly commands: { method: string; params: Record<string, unknown> }[] = [];
  private pausedListener: ((event: PausedRequest) => void) | undefined;
  private readonly pending = new Map<string, (allowed: boolean) => void>();
  private counter = 0;

  on(event: string, listener: (event: PausedRequest) => void): void {
    if (event === "Fetch.requestPaused") this.pausedListener = listener;
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.commands.push({ method, params });
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
    if (method === "Fetch.enable") {
      if (this.setupError) throw this.setupError;
      this.enabled = true;
    }
    if (method === "Fetch.continueRequest" || method === "Fetch.failRequest") {
      const id = String(params.requestId);
      const error = this.nextErrors.get(method) ?? this.commandError;
      this.nextErrors.delete(method);
      if (error) {
        // A rejected answer never lets the paused request proceed here.
        this.pending.get(id)?.(false);
        this.pending.delete(id);
        throw error;
      }
      this.pending.get(id)?.(method === "Fetch.continueRequest");
      this.pending.delete(id);
    }
    return {};
  }

  async authorize(url: string, frameId = "main", resourceType = "Document"): Promise<boolean> {
    if (!this.enabled) return true;
    const requestId = String(++this.counter);
    const decision = new Promise<boolean>((resolve) => this.pending.set(requestId, resolve));
    this.pausedListener?.({ requestId, frameId, resourceType, request: { url } });
    return await decision;
  }

  close(): void {
    for (const resolve of this.pending.values()) resolve(false);
    this.pending.clear();
  }
}

class FakeContext {
  private routeHandler: RouteHandler | undefined;
  private readonly pageListeners: PageListener[] = [];
  readonly requestedUrls: string[] = [];
  readonly blockedUrls: string[] = [];
  readonly redirects = new Map<string, string[]>();
  readonly pages: FakePage[] = [];
  readonly cdp = new FakeCDPSession();
  readonly routedUrls: string[] = [];
  nextNavigationError: Error | undefined;
  routeGate: Promise<void> | undefined;
  closeCalls = 0;
  /** Runs while close() is awaited: what the page still delivers during shutdown. */
  duringClose: (() => Promise<void>) | undefined;

  async newCDPSession(): Promise<FakeCDPSession> {
    return this.cdp;
  }

  async close(): Promise<void> {
    this.closeCalls++;
    await this.duringClose?.();
    for (const page of this.pages) page.closed = true;
    this.cdp.close();
  }

  async route(_pattern: string, handler: RouteHandler): Promise<void> {
    await this.routeGate;
    this.routeHandler = handler;
  }

  on(event: string, listener: PageListener): void {
    if (event === "page") this.pageListeners.push(listener);
  }

  private emitPage(page: FakePage): void {
    for (const listener of this.pageListeners) listener(page);
  }

  async authorize(page: FakePage, url: string, firstRequest = true): Promise<void> {
    const route = new FakeRoute(new FakeRequest(url, page.mainFrame()));
    if (firstRequest && this.routeHandler) {
      this.routedUrls.push(url);
      await this.routeHandler(route);
    }
    if (route.aborted || !(await this.cdp.authorize(url))) {
      this.blockedUrls.push(url);
      throw new Error(`page.goto: net::ERR_FAILED at ${url}`);
    }
    this.requestedUrls.push(url);
  }

  openDelayedPopup(url: string): FakePage {
    const popup = new FakePage(this, "about:blank");
    this.emitPage(popup);
    popup.delayedNavigation = url;
    return popup;
  }
}

class FakePage {
  private currentUrl: string;
  private readonly frame: FakeFrame;
  private readonly frameListeners: FrameListener[] = [];
  closed = false;
  delayedNavigation: string | undefined;
  popupOnClick: string | undefined;
  waitNavigation: string | undefined;
  waitNeverResolvesAfterNavigation = false;
  readonly actionCalls: string[] = [];
  readonly waitTimeouts: number[] = [];
  private readonly pendingActions = new Set<(error: Error) => void>();
  hangAction: string | undefined;
  closeCalls = 0;

  get activeOperations(): number {
    return this.pendingActions.size;
  }

  private async action(name: string): Promise<void> {
    this.actionCalls.push(name);
    if (this.closed) throw new Error("Target page has been closed");
    if (name === this.hangAction) {
      await new Promise<void>((_resolve, reject) => this.pendingActions.add(reject));
    }
  }

  fillFailure: unknown;
  readonly fills: Array<{ selector: string; text: string }> = [];

  constructor(
    private readonly browserContext: FakeContext,
    initialUrl: string,
  ) {
    this.currentUrl = initialUrl;
    this.frame = new FakeFrame(this);
    browserContext.pages.push(this);
  }

  context(): FakeContext {
    return this.browserContext;
  }

  mainFrame(): FakeFrame {
    return this.frame;
  }

  on(event: string, listener: FrameListener): void {
    if (event === "framenavigated") this.frameListeners.push(listener);
  }

  url(): string {
    return this.currentUrl;
  }

  private commit(url: string): void {
    this.currentUrl = url;
    for (const listener of this.frameListeners) listener(this.frame);
  }

  async goto(url: string): Promise<null> {
    await this.action("navigate");
    if (this.closed) throw new Error("Target page has been closed");
    const chain = [url, ...(this.browserContext.redirects.get(url) ?? [])];
    for (const [index, hop] of chain.entries()) {
      await this.browserContext.authorize(this, hop, index === 0);
      if (this.browserContext.nextNavigationError) {
        const failure = this.browserContext.nextNavigationError;
        this.browserContext.nextNavigationError = undefined;
        throw failure;
      }
    }
    this.commit(chain.at(-1)!);
    return null;
  }

  async waitForTimeout(): Promise<void> {
    await this.action("wait_for_timeout");
    if (this.delayedNavigation) {
      const target = this.delayedNavigation;
      this.delayedNavigation = undefined;
      await this.goto(target).catch(() => undefined);
    }
  }

  async click(): Promise<void> {
    await this.action("click");
    if (this.popupOnClick) this.browserContext.openDelayedPopup(this.popupOnClick);
  }

  async fill(selector: string, text: string): Promise<void> {
    // bq-6114 records the fill and can fail it; bq-6109 records/hangs/cancels the action.
    this.fills.push({ selector, text });
    await this.action("type");
    if (this.fillFailure !== undefined) throw this.fillFailure;
  }

  async waitForSelector(_selector?: string, options?: { timeout?: number }): Promise<object> {
    this.waitTimeouts.push(options?.timeout ?? -1);
    await this.action("wait_for_selector");
    if (this.waitNavigation) this.commit(this.waitNavigation);
    if (this.waitNeverResolvesAfterNavigation) {
      return await new Promise<object>(() => undefined);
    }
    return {};
  }

  async close(): Promise<void> {
    this.closeCalls++;
    this.closed = true;
    for (const reject of this.pendingActions) reject(new Error("Target page has been closed"));
    this.pendingActions.clear();
    if (this === this.browserContext.pages[0]) this.browserContext.cdp.close();
  }

  isClosed(): boolean {
    return this.closed;
  }

  async hover(): Promise<void> {
    await this.action("hover");
  }

  async selectOption(): Promise<void> {
    await this.action("select_option");
  }

  readonly keyboard = { press: async () => this.action("press_key") };

  async evaluate(): Promise<string> {
    await this.action("evaluate");
    return "Observed page outline";
  }

  async goBack(): Promise<null> {
    return null;
  }

  async screenshot({ path }: { path: string }): Promise<Buffer> {
    // bq-6109 records/hangs/cancels the action; bq-6112 writes a real file.
    await this.action("screenshot");
    const image = Buffer.from("synthetic screenshot");
    writeFileSync(path, image);
    return image;
  }
}

function bridgeFor(
  page: FakePage,
  policy: NavigationPolicy,
  screenshotDir = join(tmpdir(), "persona-testing-policy-tests"),
): PlaywrightBridge {
  return new PlaywrightBridge(page as unknown as Page, {
    screenshotDir,
    personaSlug: "policy",
    policy,
    runId: "20260823",
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (error) {
    failed++;
    console.error(`  FAIL: ${name}`);
    console.error(`    ${(error as Error).message}`);
  }
}

console.log("\nPlaywright Boundary Tests\n");

await test("302 redirect chain cannot land on or authorize a private origin", async () => {
  const start = "https://app.example.com/start";
  const privateLanding = "http://169.254.169.254/latest/meta-data/";
  const context = new FakeContext();
  const page = new FakePage(context, "about:blank");
  context.redirects.set(start, [privateLanding]);
  const policy = new NavigationPolicy(start);
  const bridge = bridgeFor(page, policy);

  await assert.rejects(() => bridge.initialNavigate(start));
  assert.equal(policy.isAllowedUrl(privateLanding), false);
  assert.equal(context.blockedUrls.includes(privateLanding), true);
  assert.equal(context.requestedUrls.includes(privateLanding), false);
});

await test("a forbidden intermediate redirect is blocked even when the final origin is allowed", async () => {
  const start = "https://app.example.com/start";
  const privateHop = "http://169.254.169.254/latest/meta-data/";
  const finish = "https://app.example.com/finish";
  const context = new FakeContext();
  const page = new FakePage(context, "about:blank");
  context.redirects.set(start, [privateHop, finish]);
  const bridge = bridgeFor(page, new NavigationPolicy(start));

  await assert.rejects(() => bridge.initialNavigate(start), /NAVIGATION_BLOCKED/);

  assert.equal(context.blockedUrls.includes(privateHop), true);
  assert.equal(context.requestedUrls.includes(privateHop), false);
  assert.equal(context.requestedUrls.includes(finish), false);
  assert.equal(bridge.stats.policy_blocks, 1);
  assert.equal(bridge.stats.navigation_failures, 1);
  assert.deepEqual(context.routedUrls, [start]);
});

await test("each allowed redirect hop continues and only the final document commits", async () => {
  const start = "http://app.example.com/start";
  const middle = "https://app.example.com/middle";
  const finish = "https://app.example.com/finish";
  const context = new FakeContext();
  const page = new FakePage(context, "about:blank");
  context.redirects.set(start, [middle, finish]);
  const bridge = bridgeFor(page, new NavigationPolicy(start));

  await bridge.initialNavigate(start);

  assert.deepEqual(context.requestedUrls, [start, middle, finish]);
  assert.deepEqual(context.routedUrls, [start]);
  assert.equal(page.url(), finish);
  assert.equal(bridge.stats.policy_blocks, 0);
  assert.equal(context.cdp.commands.filter(({ method }) => method === "Fetch.continueRequest").length, 3);
});

await test("model navigation refuses a forbidden hop after an allowed intermediate redirect", async () => {
  const start = "https://app.example.com/start";
  const forbidden = "https://forbidden.example/action?dummy=sensitive#dummy-fragment";
  const context = new FakeContext();
  const page = new FakePage(context, "https://app.example.com/");
  context.redirects.set(start, ["https://app.example.com/middle", forbidden, "https://app.example.com/finish"]);
  const bridge = bridgeFor(page, new NavigationPolicy(start));

  const result = await bridge.dispatch("navigate", { url: start });

  assert.match(result, /Policy.*blocked/);
  assert.doesNotMatch(result, /sensitive|dummy-fragment/);
  assert.equal(context.requestedUrls.includes(forbidden), false);
  assert.equal(bridge.stats.policy_blocks, 1);
});

await test("a guard that cannot be installed prevents the first document request", async () => {
  const start = "https://app.example.com/start";
  const context = new FakeContext();
  context.cdp.setupError = new Error("Synthetic protocol initialization failure");
  const page = new FakePage(context, "about:blank");
  const bridge = bridgeFor(page, new NavigationPolicy(start));

  await assert.rejects(() => bridge.initialNavigate(start), /NAVIGATION_FAILED/);

  assert.deepEqual(context.requestedUrls, []);
  assert.deepEqual(context.routedUrls, []);
  assert.equal(bridge.stats.navigation_failures, 1);
  assert.match(await bridge.dispatch("get_url", {}), /TOOL_ACTION_FAILED/);
  assert.deepEqual(page.actionCalls, []);
});

await test("a real protocol continuation failure closes the page and refuses later tools", async () => {
  const start = "https://app.example.com/start";
  const context = new FakeContext();
  const page = new FakePage(context, "about:blank");
  const bridge = bridgeFor(page, new NavigationPolicy(start));
  await bridge.initialNavigate(start);
  context.cdp.commandError = new Error("Synthetic protocol continuation failure");

  const result = await bridge.dispatch("navigate", { url: "/next" });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.match(result, /Policy.*blocked/);
  assert.equal(page.closed, true);
  assert.equal(bridge.stats.policy_blocks, 1);
  const laterResult = await bridge.dispatch("get_url", {});
  assert.match(laterResult, /TOOL_ACTION_FAILED/);
  assert.doesNotMatch(laterResult, /app\.example\.com/);
});

for (const [label, error] of [
  ["a closed protocol session", new Error("cDPSession.send: Target page, context or browser has been closed")],
  ["a detached session", new Error("cDPSession.send: Protocol error (Fetch.continueRequest): Internal server error, session closed.")],
  ["an unprefixed 'Invalid InterceptionId' text", new Error("Invalid InterceptionId.")],
  ["the already-gone text for a different command", alreadyGone("Fetch.failRequest")],
] as const) {
  await test(`${label} on a page-initiated hop still fails closed`, async () => {
    const context = new FakeContext();
    const page = new FakePage(context, "https://app.example.com/");
    const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
    await bridge.initialNavigate("https://app.example.com/");
    context.cdp.nextErrors.set("Fetch.continueRequest", error);

    assert.equal(await context.cdp.authorize("https://app.example.com/next"), false);
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(page.closed, true);
    assert.equal(bridge.stats.policy_blocks, 1);
    const later = await bridge.dispatch("get_url", {});
    assert.match(later, /TOOL_ACTION_FAILED/);
    assert.doesNotMatch(later, /app\.example\.com/);
    await assert.rejects(() => bridge.initialNavigate("https://app.example.com/"), /NAVIGATION/);
  });
}

await test("an already-gone allowed request (Invalid InterceptionId on continue) is benign", async () => {
  const context = new FakeContext();
  const page = new FakePage(context, "https://app.example.com/");
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
  await bridge.initialNavigate("https://app.example.com/");
  context.cdp.nextErrors.set("Fetch.continueRequest", alreadyGone("Fetch.continueRequest"));

  // A newer navigation superseded this one before the bridge answered it.
  assert.equal(await context.cdp.authorize("https://app.example.com/one"), false);
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(page.closed, false);
  assert.equal(bridge.stats.policy_blocks, 0);
  assert.equal(await bridge.dispatch("get_url", {}), "https://app.example.com/");
  assert.match(await bridge.dispatch("navigate", { url: "/two" }), /^Navigated to https:\/\/app\.example\.com\/two/);
  assert.equal(page.url(), "https://app.example.com/two");
  assert.deepEqual(bridge.stats, { total_calls: 2, errors: 0, policy_blocks: 0, navigation_failures: 0 });
});

await test("an already-gone forbidden request still counts one block and closes nothing", async () => {
  const forbidden = "https://forbidden.example/action";
  const context = new FakeContext();
  const page = new FakePage(context, "https://app.example.com/");
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
  await bridge.initialNavigate("https://app.example.com/");
  context.cdp.nextErrors.set("Fetch.failRequest", alreadyGone("Fetch.failRequest"));

  assert.equal(await context.cdp.authorize(forbidden), false);
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(bridge.stats.policy_blocks, 1);
  assert.equal(context.requestedUrls.includes(forbidden), false);
  assert.equal(context.pages.some((candidate) => candidate.closed), false);
  assert.equal(await bridge.dispatch("get_url", {}), "https://app.example.com/");
  assert.match(await bridge.dispatch("navigate", { url: "/next" }), /^Navigated to /);
  assert.equal(bridge.stats.policy_blocks, 1);
});

// bq-7115: the run ends by closing the bridge. Whatever the page still does
// while that close is awaited is counted before it resolves.
await test("close() closes the browser context once and counts a block delivered while it is awaited", async () => {
  const forbidden = "https://forbidden.example/action";
  const context = new FakeContext();
  const page = new FakePage(context, "https://app.example.com/");
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
  await bridge.initialNavigate("https://app.example.com/");
  context.duringClose = async () => {
    assert.equal(await context.cdp.authorize(forbidden), false);
  };

  await bridge.close();

  assert.equal(context.closeCalls, 1);
  assert.equal(bridge.stats.policy_blocks, 1);
  assert.equal(context.requestedUrls.includes(forbidden), false);
  assert.equal(page.closed, true);
});

for (const [label, error] of [
  ["a closed protocol session", new Error("cDPSession.send: Target page, context or browser has been closed")],
  ["a detached session", new Error("cDPSession.send: Protocol error (Fetch.continueRequest): Internal server error, session closed.")],
] as const) {
  await test(`${label} during the bridge's own close is not a policy block`, async () => {
    const context = new FakeContext();
    const page = new FakePage(context, "https://app.example.com/");
    const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
    await bridge.initialNavigate("https://app.example.com/");
    let pageOpenWhenRefused: boolean | undefined;
    context.duringClose = async () => {
      // An allowed navigation is paused as the close starts. Its answer is
      // refused because the session is going away, and the page does not
      // read closed yet.
      context.cdp.nextErrors.set("Fetch.continueRequest", error);
      assert.equal(await context.cdp.authorize("https://app.example.com/next"), false);
      await new Promise<void>((resolve) => setImmediate(resolve));
      pageOpenWhenRefused = !page.isClosed();
    };

    await bridge.close();
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(pageOpenWhenRefused, true, "the case needs the page still open when the answer is refused");
    assert.equal(bridge.stats.policy_blocks, 0);
    assert.equal(page.closeCalls, 0, "the bridge must not fail closed on its own shutdown");
  });
}

await test("a forbidden navigation whose refusal is lost to the bridge's own close counts exactly one block", async () => {
  const forbidden = "https://forbidden.example/action";
  const context = new FakeContext();
  const page = new FakePage(context, "https://app.example.com/");
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
  await bridge.initialNavigate("https://app.example.com/");
  context.duringClose = async () => {
    context.cdp.nextErrors.set(
      "Fetch.failRequest",
      new Error("cDPSession.send: Target page, context or browser has been closed"),
    );
    assert.equal(await context.cdp.authorize(forbidden), false);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };

  await bridge.close();
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(bridge.stats.policy_blocks, 1);
  assert.equal(context.requestedUrls.includes(forbidden), false);
  assert.equal(page.closeCalls, 0);
});

await test("a failed protocol block never falls back to continuing a forbidden request", async () => {
  const start = "https://app.example.com/start";
  const context = new FakeContext();
  const page = new FakePage(context, "about:blank");
  const bridge = bridgeFor(page, new NavigationPolicy(start));
  await bridge.initialNavigate(start);
  context.redirects.set(start, ["https://forbidden.example/action", start]);
  context.cdp.nextErrors.set("Fetch.failRequest", new Error("Synthetic protocol block failure"));

  const result = await bridge.dispatch("navigate", { url: start });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.match(result, /Policy.*blocked/);
  assert.equal(page.closed, true);
  assert.equal(context.requestedUrls.includes("https://forbidden.example/action"), false);
  assert.equal(
    context.cdp.commands.some(({ method, params }) =>
      method === "Fetch.continueRequest" && context.cdp.commands.some((other) =>
        other.method === "Fetch.failRequest" && other.params.requestId === params.requestId)),
    false,
    "a refused request must never also be continued",
  );
});

await test("iframe documents and non-document requests retain the existing network scope", async () => {
  const start = "https://app.example.com/start";
  const context = new FakeContext();
  const page = new FakePage(context, "about:blank");
  const bridge = bridgeFor(page, new NavigationPolicy(start));
  await bridge.initialNavigate(start);

  assert.equal(await context.cdp.authorize("https://outside.example/frame", "child", "Document"), true);
  assert.equal(await context.cdp.authorize("https://outside.example/script", "main", "Script"), true);
  assert.equal(bridge.stats.policy_blocks, 0);
});

await test("delayed popup navigation to a forbidden private origin is refused and closed", async () => {
  const context = new FakeContext();
  const page = new FakePage(context, "https://app.example.com/");
  page.popupOnClick = "http://10.0.0.1/admin";
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));

  const result = await bridge.dispatch("click", { selector: "#open-popup" });
  await page.waitForTimeout();
  const popup = context.pages.at(-1);

  assert.match(result, /Clicked|Policy/);
  assert.ok(popup && popup !== page);
  assert.equal(popup.closed, true);
  assert.equal(context.requestedUrls.includes("http://10.0.0.1/admin"), false);
});

await test("wait_for_selector discards a result when the page navigates after the precheck", async () => {
  const context = new FakeContext();
  const page = new FakePage(context, "https://app.example.com/");
  page.waitNavigation = "https://attacker.example/internal-marker";
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));

  const result = await bridge.dispatch("wait_for_selector", { selector: "#internal-secret" });

  assert.match(result, /Policy|blocked/i);
  assert.doesNotMatch(result, /^Found:/);
});

await test("a committed forbidden navigation releases an in-flight observer immediately", async () => {
  const context = new FakeContext();
  const page = new FakePage(context, "https://app.example.com/");
  page.waitNavigation = "https://attacker.example/internal-marker";
  page.waitNeverResolvesAfterNavigation = true;
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));

  const result = await Promise.race([
    bridge.dispatch("wait_for_selector", { selector: "#never-resolves" }),
    new Promise<string>((resolve) => setTimeout(() => resolve("TEST_TIMEOUT"), 100)),
  ]);

  assert.notEqual(result, "TEST_TIMEOUT");
  assert.match(result, /Policy|blocked/i);
});

await test("initial navigation failure never exposes credentials, query, or fragment in thrown text or logs", async () => {
  const secretUrl = "https://user:pass@app.example.com/reset?token=SECRET#fragmentSECRET";
  const context = new FakeContext();
  const page = new FakePage(context, "about:blank");
  context.nextNavigationError = new Error(`page.goto: timeout while navigating to ${secretUrl}`);
  const bridge = bridgeFor(page, new NavigationPolicy(secretUrl));
  const logLines: string[] = [];
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = (...args: unknown[]) => logLines.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => logLines.push(args.map(String).join(" "));

  let thrown = "";
  try {
    await bridge.initialNavigate(secretUrl);
  } catch (error) {
    thrown = (error as Error).message;
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
  }

  const exposed = `${thrown}\n${logLines.join("\n")}`;
  assert.ok(thrown.length > 0);
  assert.doesNotMatch(exposed, /SECRET|fragmentSECRET|user|pass/);
  assert.match(thrown, /app\.example\.com\/reset/);
});

await test("model navigation failure returns only a redacted target", async () => {
  const secretUrl = "https://user:pass@app.example.com/reset?token=SECRET#fragmentSECRET";
  const context = new FakeContext();
  const page = new FakePage(context, "https://app.example.com/");
  context.nextNavigationError = new Error(`page.goto: timeout while navigating to ${secretUrl}`);
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));

  const result = await bridge.dispatch("navigate", { url: secretUrl });

  assert.doesNotMatch(result, /SECRET|fragmentSECRET|user|pass/);
  assert.match(result, /app\.example\.com\/reset/);
  assert.match(result, /NAVIGATION_FAILED/);
});

for (const settlement of ["resolve", "reject"] as const) {
  await test(`late screenshot ${settlement} cleans only the cancelled operation's image`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "persona-screenshot-race-"));
    const context = new FakeContext();
    const page = new FakePage(context, "https://app.example.com/");
    const bridge = bridgeFor(page, new NavigationPolicy(page.url()), dir);
    const started = deferred<string>();
    const release = deferred<void>();
    const writeScreenshot = page.screenshot.bind(page);
    try {
      await bridge.dispatch("screenshot", { name: "before" });
      const before = bridge.screenshots[0];
      page.screenshot = async (options) => {
        started.resolve(options.path);
        await release.promise;
        const image = await writeScreenshot(options);
        if (settlement === "reject") throw new Error("deferred screenshot failed after writing");
        return image;
      };

      const cancelled = bridge.dispatch("screenshot", { name: "cancelled" });
      const invalid = await started.promise;
      context.openDelayedPopup("https://app.example.com/popup");
      const result = await cancelled;
      assert.match(result, /Policy: blocked unexpected popup/);
      assert.doesNotMatch(result, /^Screenshot saved:/);
      assert.deepEqual(bridge.screenshots, [before]);

      page.screenshot = writeScreenshot;
      const laterResult = await bridge.dispatch("screenshot", { name: "after" });
      assert.match(laterResult, /^Screenshot saved:/);
      const after = bridge.screenshots[1];
      assert.equal(existsSync(after), true);
      release.resolve();
      // Drain the writer, dispatchInner, and its late cleanup callbacks.
      await new Promise<void>((resolve) => setImmediate(resolve));

      assert.deepEqual(
        {
          invalidExists: existsSync(invalid),
          laterExists: existsSync(after),
          screenshots: bridge.screenshots,
          files: readdirSync(dir).sort(),
        },
        {
          invalidExists: false,
          laterExists: true,
          screenshots: [before, after],
          files: [basename(before), basename(after)].sort(),
        },
      );
      assert.deepEqual(bridge.stats, {
        total_calls: 3, errors: 0, policy_blocks: 1, navigation_failures: 0,
      });
    } finally {
      release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

await test("a rejected writer preserves a later screenshot and removes its own partial file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "persona-screenshot-failure-"));
  const context = new FakeContext();
  const page = new FakePage(context, "https://app.example.com/");
  const bridge = bridgeFor(page, new NavigationPolicy(page.url()), dir);
  const started = deferred<string>();
  const release = deferred<void>();
  const writeScreenshot = page.screenshot.bind(page);
  try {
    page.screenshot = async (options) => {
      started.resolve(options.path);
      await release.promise;
      await writeScreenshot(options);
      throw new Error("screenshot failed after writing");
    };
    const rejected = bridge.dispatch("screenshot", { name: "partial" });
    const partial = await started.promise;
    page.screenshot = writeScreenshot;
    assert.match(await bridge.dispatch("screenshot", { name: "valid" }), /^Screenshot saved:/);
    const valid = bridge.screenshots[1];
    release.resolve();
    assert.match(await rejected, /TOOL_ACTION_FAILED/);

    assert.deepEqual(
      { partialExists: existsSync(partial), validExists: existsSync(valid), screenshots: bridge.screenshots },
      { partialExists: false, validExists: true, screenshots: [valid] },
    );
    assert.equal(bridge.stats.errors, 1);
    assert.equal(bridge.stats.policy_blocks, 0);
  } finally {
    release.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("late cleanup for a cancelled non-screenshot tool preserves a later screenshot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "persona-screenshot-unrelated-"));
  const context = new FakeContext();
  const page = new FakePage(context, "https://app.example.com/");
  const bridge = bridgeFor(page, new NavigationPolicy(page.url()), dir);
  const started = deferred<void>();
  const release = deferred<object>();
  try {
    page.waitForSelector = async () => {
      started.resolve();
      return await release.promise;
    };
    const cancelled = bridge.dispatch("wait_for_selector", { selector: "#later" });
    await started.promise;
    context.openDelayedPopup("https://app.example.com/popup");
    assert.match(await cancelled, /Policy: blocked unexpected popup/);
    assert.match(await bridge.dispatch("screenshot", { name: "valid" }), /^Screenshot saved:/);
    const valid = bridge.screenshots[0];
    release.resolve({});
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.deepEqual(
      { validExists: existsSync(valid), screenshots: bridge.screenshots },
      { validExists: true, screenshots: [valid] },
    );
  } finally {
    release.resolve({});
    await new Promise<void>((resolve) => setImmediate(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

async function settleWithin<T>(promise: Promise<T>, timeoutMs = 250): Promise<T | "TEST_TIMEOUT"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<"TEST_TIMEOUT">((resolve) => {
        timer = setTimeout(() => resolve("TEST_TIMEOUT"), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const invalidWaits: Array<[string, unknown]> = [
  ["zero", 0], ["negative", -10], ["sub-unit", 0.5], ["fractional", 1.5],
  ["NaN", NaN], ["infinity", Infinity], ["negative infinity", -Infinity],
  ["null", null], ["empty", ""], ["whitespace", " "],
  ["numeric string", "1000"], ["text", "bad"], ["boolean", true],
  ["object", {}], ["array", []], ["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
];
for (const [label, timeout_ms] of invalidWaits) {
  await test(`wait_for_selector rejects ${label} before calling Playwright`, async () => {
    const page = new FakePage(new FakeContext(), "https://app.example.com/");
    const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
    const result = await bridge.dispatch("wait_for_selector", { selector: "#target", timeout_ms });
    assert.match(result, /TOOL_ACTION_FAILED.*timeout_ms/i);
    assert.deepEqual(page.waitTimeouts, [], "invalid waits must not reach Playwright");
    assert.equal(bridge.stats.errors, 1);
  });
}

for (const [requested, expected] of [[undefined, 15_000], [1, 1], [30_000, 30_000], [90_000, 30_000]] as const) {
  await test(`valid selector timeout ${requested ?? "default"} reaches Playwright as ${expected}`, async () => {
    const page = new FakePage(new FakeContext(), "https://app.example.com/");
    const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
    assert.match(await bridge.dispatch("wait_for_selector", { selector: "#target", timeout_ms: requested }), /^Found:/);
    assert.deepEqual(page.waitTimeouts, [expected]);
    assert.equal(bridge.stats.errors, 0);
  });
}

for (const requested of [undefined, 30_000, 1]) {
  await test(`selector timeout ${requested ?? "default"} is positive and bounded by the remaining deadline`, async () => {
    const page = new FakePage(new FakeContext(), "https://app.example.com/");
    const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
    const result = await bridge.dispatch("wait_for_selector", { selector: "#target", timeout_ms: requested }, { deadline: Date.now() + 100 });
    assert.match(result, /^Found:/);
    assert.ok(page.waitTimeouts[0] >= 1 && page.waitTimeouts[0] <= Math.min(requested ?? 15_000, 100));
    assert.equal(page.closed, false);
  });
}

await test("an expired deadline closes the page and starts no browser action", async () => {
  const page = new FakePage(new FakeContext(), "https://app.example.com/");
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
  const result = await bridge.dispatch("wait_for_selector", { selector: "#target" }, { deadline: Date.now() - 1 });
  assert.match(result, /TOOL_DEADLINE_EXCEEDED/);
  assert.equal(page.closed, true);
  assert.deepEqual(page.actionCalls, []);
  assert.equal(bridge.stats.errors, 1);
  assert.match(await bridge.dispatch("click", { selector: "#later" }), /TOOL_DEADLINE_EXCEEDED/);
  assert.deepEqual(page.actionCalls, []);
  assert.equal(page.closeCalls, 1, "cancellation closes the page only once");
});

await test("deadline covers pending boundary setup and prevents a late browser action", async () => {
  const context = new FakeContext();
  let release!: () => void;
  context.routeGate = new Promise<void>((resolve) => { release = resolve; });
  const page = new FakePage(context, "https://app.example.com/");
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
  const running = bridge.dispatch("click", { selector: "#late" }, { deadline: Date.now() + 40 });
  try {
    const result = await settleWithin(running);
    assert.notEqual(result, "TEST_TIMEOUT", "deadline must cover setup, not only dispatchInner");
    assert.match(result, /TOOL_DEADLINE_EXCEEDED/);
    assert.equal(page.closed, true);
  } finally {
    release();
    await running;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(page.actionCalls, [], "late setup completion must not start the cancelled click");
  assert.equal(bridge.stats.errors, 1, "late completion must not double-count the cancelled call");
});

await test("a successful dispatch clears its deadline timer", async () => {
  const page = new FakePage(new FakeContext(), "https://app.example.com/");
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
  assert.match(await bridge.dispatch("get_url", {}, { deadline: Date.now() + 30 }), /app\.example\.com/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(page.closed, false, "a completed tool must not close the page later");
  assert.equal(bridge.stats.errors, 0);
});

await test("deadline interrupts origin recovery without counting cancellation as a navigation failure", async () => {
  const page = new FakePage(new FakeContext(), "https://other.example.com/");
  page.hangAction = "navigate";
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
  const running = bridge.dispatch("get_url", {}, { deadline: Date.now() + 40 });
  try {
    const result = await settleWithin(running);
    assert.notEqual(result, "TEST_TIMEOUT");
    assert.match(result, /TOOL_DEADLINE_EXCEEDED/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(page.closed, true);
    assert.equal(page.activeOperations, 0);
    assert.equal(bridge.stats.errors, 1);
    assert.equal(bridge.stats.policy_blocks, 1);
    assert.equal(bridge.stats.navigation_failures, 0);
  } finally {
    await page.close();
    await running;
  }
});

const longActions: Array<{ name: ToolName; input: Record<string, unknown>; hangs: string }> = [
  { name: "wait_for_selector", input: { selector: "#never", timeout_ms: 30_000 }, hangs: "wait_for_selector" },
  { name: "click", input: { selector: "#never" }, hangs: "click" },
  { name: "type", input: { selector: "#never", text: "sample" }, hangs: "type" },
  { name: "hover", input: { selector: "#never" }, hangs: "hover" },
  { name: "select_option", input: { selector: "#never", value: "sample" }, hangs: "select_option" },
  { name: "press_key", input: { key: "Enter" }, hangs: "press_key" },
  { name: "screenshot", input: { name: "sample" }, hangs: "screenshot" },
  { name: "get_outline", input: {}, hangs: "evaluate" },
  { name: "scroll_to_bottom", input: {}, hangs: "evaluate" },
  { name: "navigate", input: { url: "/pending" }, hangs: "navigate" },
  { name: "navigate", input: { url: "/pending" }, hangs: "wait_for_timeout" },
];
for (const kind of ["anthropic", "openai"] as const) {
  for (const action of longActions) {
    await test(`${kind} cancels outstanding ${action.name}/${action.hangs} at the run deadline`, async () => {
      const page = new FakePage(new FakeContext(), "https://app.example.com/");
      page.hangAction = action.hangs;
      const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
      const options = { apiKey: "offline-test-key", deadlineMs: 40, maxIterations: 3 };
      const provider = kind === "anthropic" ? new AnthropicProvider(options) : new OpenAIProvider(options);
      let requests = 0;
      const create = async () => {
        requests++;
        return kind === "anthropic"
          ? {
              stop_reason: "tool_use",
              content: [
                { type: "tool_use", id: "first", name: action.name, input: action.input },
                { type: "tool_use", id: "second", name: "get_url", input: {} },
              ],
              usage: { input_tokens: 10, output_tokens: 1 },
            }
          : {
              choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null,
                tool_calls: [
                  { type: "function", id: "first", function: { name: action.name, arguments: JSON.stringify(action.input) } },
                  { type: "function", id: "second", function: { name: "get_url", arguments: "{}" } },
                ],
              } }],
              usage: { prompt_tokens: 10, completion_tokens: 1 },
            };
      };
      (provider as any).client = kind === "anthropic" ? { messages: { create } } : { chat: { completions: { create } } };
      const running = provider.run("system", "user", bridge);
      try {
        const result = await settleWithin(running);
        assert.notEqual(result, "TEST_TIMEOUT", "provider remained pending beyond its 40 ms deadline");
        if (result === "TEST_TIMEOUT") return;
        assert.equal(result.executionStatus, "BUDGET_EXHAUSTED");
        assert.equal(result.stopReason, "deadline");
        assert.equal(page.closed, true, "a Promise.race alone must not leave the browser action running");
        assert.equal(page.activeOperations, 0);
        assert.equal(requests, 1, "deadline must not trigger another provider request");
        assert.equal(bridge.stats.total_calls, 1, "the next tool in the same response must not run");
        assert.equal(bridge.stats.errors, 1, "deadline is one failed call, not an application navigation failure");
        assert.equal(bridge.stats.navigation_failures, 0);
        assert.deepEqual(bridge.screenshots, []);
      } finally {
        await page.close();
        await running;
      }
    });
  }
}


await test("failed fill drops the typed value and raw call log from results and logs", async () => {
  const text = "SYNTHETIC_PASSWORD_MARKER";
  const selector = "#non-editable";
  const context = new FakeContext();
  const page = new FakePage(context, "https://app.example.com/");
  page.fillFailure = new Error(
    `page.fill: Element is not an input, textarea or contenteditable element\n` +
    `Call log:\n  - fill("${text}")\n  - RAW_FILL_LOG_MARKER`,
  );
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
  const logLines: string[] = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  let result: string;
  try {
    console.log = (...args: unknown[]) => logLines.push(args.map(String).join(" "));
    console.warn = (...args: unknown[]) => logLines.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => logLines.push(args.map(String).join(" "));
    result = await bridge.dispatch("type", { selector, text });
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }

  assert.deepEqual(page.fills, [{ selector, text }]);
  assert.equal(result, "[TOOL_ACTION_FAILED] action=type class=Error");
  assert.deepEqual(logLines, []);
  assert.deepEqual(bridge.stats, {
    total_calls: 1, errors: 1, policy_blocks: 0, navigation_failures: 0,
  });
});

await test("fill timeout drops escaped call-log values while preserving the safe error class", async () => {
  const text = 'SYNTHETIC_MULTILINE\n"value"\\end';
  const encoded = JSON.stringify(text);
  assert.equal(encoded.includes(text), false);
  const page = new FakePage(new FakeContext(), "https://app.example.com/");
  const failure = new Error(`page.fill: Timeout\nCall log:\n  - fill(${encoded})`);
  failure.name = "TimeoutError";
  page.fillFailure = failure;
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));

  const result = await bridge.dispatch("type", { selector: "#missing", text });

  assert.equal(page.fills.length, 1);
  assert.equal(result, "[TOOL_ACTION_FAILED] action=type class=TimeoutError");
});

await test("failed fill does not echo an unrecognized error class", async () => {
  const text = "SyntheticPasswordMarker";
  const failure = new Error("RAW_FILL_LOG_MARKER");
  failure.name = `${text}Error`;
  const page = new FakePage(new FakeContext(), "https://app.example.com/");
  page.fillFailure = failure;
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));

  const result = await bridge.dispatch("type", { selector: "#field", text });

  assert.equal(result, "[TOOL_ACTION_FAILED] action=type class=Error");
});

await test("failed fill drops non-Error thrown values without stringifying them", async () => {
  let stringified = false;
  for (const failure of ["SYNTHETIC_PASSWORD_MARKER", null, {
    toString() {
      stringified = true;
      return "SYNTHETIC_PASSWORD_MARKER";
    },
  }]) {
    const page = new FakePage(new FakeContext(), "https://app.example.com/");
    page.fillFailure = failure;
    const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));

    const result = await bridge.dispatch("type", {
      selector: "#field", text: "SYNTHETIC_PASSWORD_MARKER",
    });

    assert.equal(result, "[TOOL_ACTION_FAILED] action=type class=Error");
    assert.equal(bridge.stats.errors, 1);
  }
  assert.equal(stringified, false);
});

await test("closed-page fill errors retain only the safe error class", async () => {
  const page = new FakePage(new FakeContext(), "https://app.example.com/");
  const failure = new Error("SYNTHETIC_PASSWORD_MARKER");
  failure.name = "TargetClosedError";
  page.fillFailure = failure;
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));

  const result = await bridge.dispatch("type", {
    selector: "#field", text: "SYNTHETIC_PASSWORD_MARKER",
  });

  assert.equal(result, "[TOOL_ACTION_FAILED] action=type class=TargetClosedError");
});

await test("invalid type inputs return structured failures without attempting a fill", async () => {
  const page = new FakePage(new FakeContext(), "https://app.example.com/");
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
  const inputs = [
    { selector: "#field" },
    { text: "SYNTHETIC_PASSWORD_MARKER" },
    { selector: "#field", text: 123 },
  ];
  for (const input of inputs) {
    assert.equal(
      await bridge.dispatch("type", input),
      "[TOOL_ACTION_FAILED] action=type class=Error",
    );
  }
  assert.deepEqual(page.fills, []);
  assert.equal(bridge.stats.errors, inputs.length);
});

await test("successful fill still sends the original value and returns only its character count", async () => {
  const page = new FakePage(new FakeContext(), "https://app.example.com/");
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));
  const selector = "#field";
  const text = "SYNTHETIC_PASSWORD_MARKER";

  const result = await bridge.dispatch("type", { selector, text });

  assert.deepEqual(page.fills, [{ selector, text }]);
  assert.equal(result, `Typed ${text.length} characters into ${selector}`);
  assert.equal(bridge.stats.errors, 0);
});

await test("other action failures keep their URL-sanitized diagnostic", async () => {
  const page = new FakePage(new FakeContext(), "https://app.example.com/");
  page.click = async () => {
    throw new Error("Missing click target at https://app.example.com/edit?token=SYNTHETIC_TOKEN#SYNTHETIC_FRAGMENT");
  };
  const bridge = bridgeFor(page, new NavigationPolicy("https://app.example.com/"));

  const result = await bridge.dispatch("click", { selector: "#missing" });

  assert.match(result, /TOOL_ACTION_FAILED.*action=click.*Missing click target/);
  assert.match(result, /app\.example\.com\/edit/);
  assert.doesNotMatch(result, /SYNTHETIC_TOKEN|SYNTHETIC_FRAGMENT/);
});

console.log(`\n${"─".repeat(40)}`);
console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);

if (failed > 0) {
  process.exit(1);
} else {
  console.log("All tests passed.\n");
}
