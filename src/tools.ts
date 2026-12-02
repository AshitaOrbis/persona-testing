/**
 * Playwright Bridge — browser tool definitions and dispatch.
 *
 * Provides 11 browser tools the AI can call, mirroring the tool surface
 * used by Claude Code's water-director persona agents.
 *
 * Security properties enforced here (not in the prompt):
 *   - Model-requested navigation is restricted to allowed origins (NavigationPolicy).
 *   - Click/keyboard-induced cross-origin escapes are detected and reverted.
 *   - Tool inputs are validated; timeouts are clamped.
 *   - Tool results are size-capped before reaching the model.
 *   - Typed text is never echoed back into the model transcript.
 */

import type { CDPSession, Frame, Page, Request, Route } from "playwright";
import type { ToolName, ToolStats } from "./schema.js";
import { NavigationPolicy, redactUrl } from "./policy.js";
import { mkdirSync, rmSync } from "fs";
import { join } from "path";

/** Maximum characters of any single tool result sent to the model. */
const MAX_TOOL_RESULT_CHARS = 20_000;
/** Maximum selector-wait timeout the model may request. */
const MAX_WAIT_TIMEOUT_MS = 30_000;
const TOOL_DEADLINE_ERROR =
  "[TOOL_DEADLINE_EXCEEDED] Run deadline expired; browser page closed.";

// ---------------------------------------------------------------------------
// Tool schema definitions (sent to the AI model)
// ---------------------------------------------------------------------------

export interface ToolDefinition {
  name: ToolName;
  description: string;
  input_schema: {
    type: "object";
    properties: Record<string, { type: string; description: string }>;
    required: string[];
  };
}

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "navigate",
    description:
      "Navigate the browser to a URL on the target application's origin. " +
      "Cross-origin, file:, data:, and javascript: URLs are blocked by policy.",
    input_schema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "The URL to navigate to (same-origin absolute URL or relative path).",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "click",
    description:
      "Click an element on the page. Use text=, role=, or CSS selectors. Prefer text= and role= selectors for resilience.",
    input_schema: {
      type: "object",
      properties: {
        selector: {
          type: "string",
          description:
            'Playwright selector, e.g. text="Sign In", role=button[name="Submit"], or #my-id.',
        },
      },
      required: ["selector"],
    },
  },
  {
    name: "type",
    description: "Type text into an input field. Clears existing content first.",
    input_schema: {
      type: "object",
      properties: {
        selector: { type: "string", description: "Selector for the input." },
        text: { type: "string", description: "Text to type." },
      },
      required: ["selector", "text"],
    },
  },
  {
    name: "hover",
    description: "Hover over an element to reveal tooltips or menus.",
    input_schema: {
      type: "object",
      properties: {
        selector: { type: "string", description: "Selector for the element." },
      },
      required: ["selector"],
    },
  },
  {
    name: "select_option",
    description: "Select an option from a <select> dropdown.",
    input_schema: {
      type: "object",
      properties: {
        selector: { type: "string", description: "Selector for the <select> element." },
        value: { type: "string", description: "The option value or label to select." },
      },
      required: ["selector", "value"],
    },
  },
  {
    name: "press_key",
    description: 'Press a keyboard key, e.g. "Enter", "Tab", "Escape".',
    input_schema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Key to press (Playwright key name)." },
      },
      required: ["key"],
    },
  },
  {
    name: "wait_for_selector",
    description: "Wait for an element matching the selector to appear in the DOM.",
    input_schema: {
      type: "object",
      properties: {
        selector: { type: "string", description: "Selector to wait for." },
        timeout_ms: {
          type: "integer",
          description: "Positive integer wait time in milliseconds (default 15000, max 30000, bounded by the run deadline).",
        },
      },
      required: ["selector"],
    },
  },
  {
    name: "screenshot",
    description:
      "Take a screenshot of the current page. Returns the file path. Use sparingly — prefer get_outline for page structure.",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            'Short descriptive name for the screenshot, e.g. "dashboard-overview".',
        },
      },
      required: ["name"],
    },
  },
  {
    name: "get_outline",
    description:
      "Get an accessibility snapshot of the page structure. Shows headings, buttons, links, inputs. Use this to understand what's on the page before interacting.",
    input_schema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "scroll_to_bottom",
    description: "Scroll to the bottom of the page to load lazy content.",
    input_schema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "get_url",
    description:
      "Get the current page URL (query string and fragment are redacted).",
    input_schema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
];

// ---------------------------------------------------------------------------
// Playwright Bridge — dispatches tool calls to real browser actions
// ---------------------------------------------------------------------------

export interface BridgeOptions {
  screenshotDir: string;
  personaSlug: string;
  policy: NavigationPolicy;
  runId: string;
}

export interface ToolDispatchOptions {
  /** Absolute Date.now() deadline. Expiry closes this run's page to cancel browser work. */
  deadline?: number;
}

export class PlaywrightBridge {
  private page: Page;
  private screenshotDir: string;
  private personaSlug: string;
  private policy: NavigationPolicy;
  private runId: string;
  private screenshotCounter = 0;
  readonly screenshots: string[] = [];
  private readonly boundaryReady: Promise<void>;
  private boundaryFailed = false;
  private policyViolationEpoch = 0;
  private lastPolicyViolation: string | null = null;
  private recoveringPrimaryPage = false;
  private deadlineExpired = false;
  private closing = false;
  private readonly policyViolationListeners = new Set<(message: string) => void>();

  private totalCalls = 0;
  private errorCount = 0;
  private policyBlockCount = 0;
  private navigationFailures = 0;

  constructor(page: Page, options: BridgeOptions) {
    this.page = page;
    this.screenshotDir = options.screenshotDir;
    this.personaSlug = options.personaSlug;
    this.policy = options.policy;
    this.runId = options.runId;
    mkdirSync(this.screenshotDir, { recursive: true });

    // Context routing checks the first document request of every Page
    // (including popups). A separate Chromium protocol guard checks every
    // main-frame HTTP hop: Playwright's route handler is not called again
    // after an HTTP redirect, so allowed -> forbidden -> allowed chains would
    // otherwise contact the forbidden host with no record.
    this.attachPageGuard(this.page, false);
    const context = this.page.context();
    context.on("page", (newPage) => this.attachPageGuard(newPage, true));
    this.boundaryReady = this.installNavigationBoundary();
    // Every bridge operation awaits boundaryReady and so observes a setup
    // failure; this only keeps an early rejection from being "unhandled".
    this.boundaryReady.catch(() => undefined);
  }

  get stats(): ToolStats {
    return {
      total_calls: this.totalCalls,
      errors: this.errorCount,
      policy_blocks: this.policyBlockCount,
      navigation_failures: this.navigationFailures,
    };
  }

  /** Apply the same final-URL predicate to the primary page and every popup. */
  private attachPageGuard(page: Page, unexpected: boolean): void {
    page.on("framenavigated", (frame: Frame) => {
      if (frame !== page.mainFrame()) return;
      const committedUrl = page.url();
      if (committedUrl === "about:blank" || this.policy.isAllowedUrl(committedUrl)) {
        return;
      }

      this.recordPolicyViolation("committed top-level navigation", committedUrl);
      if (page === this.page) {
        void this.recoverPrimaryPage();
      } else {
        void page.close({ runBeforeUnload: false }).catch(() => undefined);
      }
    });

    if (unexpected) {
      // The run owns exactly one Page. A popup is never silently adopted,
      // even when it begins at about:blank and navigates only after a delay.
      this.recordPolicyViolation("unexpected popup");
      void page.close({ runBeforeUnload: false }).catch(() => undefined);
    }
  }

  private async installNavigationBoundary(): Promise<void> {
    const context = this.page.context();
    await context.route("**/*", (route) => this.enforceNavigationRequest(route));
    // The harness uses Chromium. Do not silently fall back to incomplete
    // context routing if a protocol session cannot be installed: a rejection
    // here rejects boundaryReady, which every navigation and tool awaits.
    const session = await context.newCDPSession(this.page);
    const { frameTree } = await session.send("Page.getFrameTree");
    const mainFrameId = frameTree.frame.id;
    session.on("Fetch.requestPaused", (event) => {
      void this.enforcePausedNavigation(session, mainFrameId, event).catch(() =>
        this.failNavigationBoundary(),
      );
    });
    await session.send("Fetch.enable", {
      patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }],
    });
  }

  /**
   * Real loss of interception (session detached or closed, target crashed,
   * any protocol rejection other than an already-gone request): a paused
   * request may have been released without a decision, so fail closed.
   */
  private failNavigationBoundary(): void {
    // Interception lost to the bridge's own close() is the expected end of
    // the run, not a violation: the context is going away with the request.
    if (this.closing || this.page.isClosed() || this.boundaryFailed) return;
    this.boundaryFailed = true;
    this.recordPolicyViolation("unavailable navigation interception");
    void this.page.close({ runBeforeUnload: false }).catch(() => undefined);
  }

  private async enforcePausedNavigation(
    session: CDPSession,
    mainFrameId: string,
    event: {
      requestId: string;
      frameId: string;
      resourceType: string;
      request: { url: string };
    },
  ): Promise<void> {
    if (
      event.frameId === mainFrameId &&
      event.resourceType === "Document" &&
      !this.policy.isAllowedUrl(event.request.url)
    ) {
      // Counted before the protocol answer: if Chromium already dropped the
      // request, the attempt was still made and still never reached its host.
      this.recordPolicyViolation("top-level navigation request", event.request.url);
      await sendPausedDecision(session, "Fetch.failRequest", {
        requestId: event.requestId,
        errorReason: "BlockedByClient",
      });
      return;
    }
    await sendPausedDecision(session, "Fetch.continueRequest", { requestId: event.requestId });
  }

  /** Check the first request routed by Playwright, including popup requests. */
  private async enforceNavigationRequest(route: Route): Promise<void> {
    const request = route.request();
    if (!this.isTopLevelDocumentRequest(request)) {
      await route.continue();
      return;
    }

    const target = request.url();
    if (this.policy.isAllowedUrl(target)) {
      await route.continue();
      return;
    }

    this.recordPolicyViolation("top-level navigation request", target);
    await route.abort("blockedbyclient");

    const requestPage = request.frame().page();
    if (requestPage !== this.page) {
      await requestPage.close({ runBeforeUnload: false }).catch(() => undefined);
    }
  }

  private isTopLevelDocumentRequest(request: Request): boolean {
    if (!request.isNavigationRequest() || request.resourceType() !== "document") {
      return false;
    }
    try {
      const frame = request.frame();
      return frame === frame.page().mainFrame();
    } catch {
      return false;
    }
  }

  private recordPolicyViolation(action: string, rawUrl?: string): string {
    this.policyViolationEpoch++;
    this.policyBlockCount++;
    const target = rawUrl ? ` to ${redactUrl(rawUrl)}` : "";
    this.lastPolicyViolation =
      `Policy: blocked ${action}${target}; the destination is outside the ` +
      "original allowed origins and no result from it was retained.";
    for (const listener of [...this.policyViolationListeners]) {
      listener(this.lastPolicyViolation);
    }
    return this.lastPolicyViolation;
  }

  private async recoverPrimaryPage(): Promise<void> {
    if (this.recoveringPrimaryPage || this.deadlineExpired) return;
    this.recoveringPrimaryPage = true;
    try {
      await this.page.goto(this.policy.initialUrl, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
    } catch {
      if (!this.deadlineExpired) this.navigationFailures++;
    } finally {
      this.recoveringPrimaryPage = false;
    }
  }

  /**
   * Programmatic initial navigation to the operator-supplied URL.
   * Called by the harness before the model loop starts, so the full
   * (possibly secret-bearing) URL never needs to appear in the prompt.
   */
  async initialNavigate(fullUrl: string): Promise<void> {
    const startEpoch = this.policyViolationEpoch;
    try {
      await this.boundaryReady;
      if (this.boundaryFailed) throw new Error("Navigation interception is unavailable");
      const earlyCheck = this.policy.checkModelNavigation(fullUrl, this.policy.initialUrl);
      if (!earlyCheck.ok) {
        throw new Error(`Navigation blocked by policy: ${earlyCheck.reason}`);
      }
      await this.page.goto(fullUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await this.page.waitForTimeout(1000); // let SPA hydrate
      this.policy.allowInitialLanding(this.page.url());

      const drift = await this.enforceOrigin("initial navigation landing");
      if (drift || this.policyViolationEpoch !== startEpoch) {
        throw new Error(drift ?? this.lastPolicyViolation ?? "navigation blocked by policy");
      }
    } catch (err) {
      this.navigationFailures++;
      if (this.policyViolationEpoch !== startEpoch && this.lastPolicyViolation) {
        throw new Error(`[NAVIGATION_BLOCKED] action=initial_navigate: ${this.lastPolicyViolation}`);
      }
      throw sanitizeBridgeError(err, "initial_navigate", fullUrl);
    }
  }

  /**
   * Dispatch a tool call to the appropriate Playwright action.
   * Never throws — returns error strings so the AI can adapt.
   */
  async dispatch(
    name: ToolName,
    input: Record<string, unknown>,
    options: ToolDispatchOptions = {},
  ): Promise<string> {
    this.totalCalls++;
    if (this.deadlineExpired) {
      this.errorCount++;
      return TOOL_DEADLINE_ERROR;
    }
    const deadline = options.deadline;
    if (deadline !== undefined && deadline <= Date.now()) {
      this.errorCount++;
      this.cancelBrowserWork();
      return TOOL_DEADLINE_ERROR;
    }

    const screenshotPaths = new Set<string>();
    const operation = this.dispatchWithPolicy(name, input, screenshotPaths, deadline);
    if (deadline === undefined) return await operation;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<string>((resolve) => {
      const expire = () => {
        const remaining = deadline - Date.now();
        // Timers can fire slightly early; never report expiry before the
        // provider's absolute deadline or allow its next tool to start.
        if (remaining > 0) {
          timer = setTimeout(expire, remaining);
          return;
        }
        this.errorCount++;
        this.cancelBrowserWork();
        this.discardScreenshots(screenshotPaths);
        // Page closure aborts Playwright work; a disk writer may still settle
        // later. A cancelled bridge cannot admit any later successful tool.
        void operation.then(
          () => this.discardScreenshots(screenshotPaths),
          () => this.discardScreenshots(screenshotPaths),
        );
        resolve(TOOL_DEADLINE_ERROR);
      };
      timer = setTimeout(expire, Math.max(1, deadline - Date.now()));
    });
    try {
      return await Promise.race([operation, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Orderly end of the run: close the browser context this bridge guards and
   * wait for it. A page can still start a navigation while the close is
   * awaited; one that is refused is counted as usual, before this resolves.
   * Afterwards no page exists, so nothing more can be blocked and `stats` is
   * final.
   */
  async close(): Promise<void> {
    this.closing = true;
    await this.page.context().close();
  }

  private cancelBrowserWork(): void {
    if (this.deadlineExpired) return;
    this.deadlineExpired = true;
    // Playwright actions do not accept AbortSignal. Closing the owned page
    // cancels pending selectors, input, navigation, screenshots and evaluate.
    // Do not let asynchronous browser cleanup hold the run deadline open.
    void this.page.close({ runBeforeUnload: false }).catch(() => undefined);
  }

  private async dispatchWithPolicy(
    name: ToolName,
    input: Record<string, unknown>,
    screenshotPaths: Set<string>,
    deadline?: number,
  ): Promise<string> {
    let result: string;
    let operationEpoch = this.policyViolationEpoch;
    const attemptedUrl = this.resolveAttemptedNavigation(name, input);
    try {
      await this.boundaryReady;
      if (this.deadlineExpired) return TOOL_DEADLINE_ERROR;
      if (this.boundaryFailed) throw new Error("Navigation interception is unavailable");
      // The page can leave the allowed origins WITHOUT a tool action — e.g.
      // a <meta refresh> or a timed window.location redirect planted by the
      // tested page. Re-check before every tool call so read-only tools
      // (get_outline, screenshot, get_url, ...) never observe a foreign page.
      const drift = await this.enforceOrigin("page (background redirect)");
      if (this.deadlineExpired) return TOOL_DEADLINE_ERROR;
      if (drift) {
        result = drift;
      } else {
        operationEpoch = this.policyViolationEpoch;
        let notifyViolation!: (message: string) => void;
        const violationPromise = new Promise<{
          kind: "violation";
          message: string;
        }>((resolve) => {
          notifyViolation = (message) => resolve({ kind: "violation", message });
        });
        this.policyViolationListeners.add(notifyViolation);
        const operationPromise = Promise.resolve().then(() =>
          this.deadlineExpired
            ? TOOL_DEADLINE_ERROR
            : this.dispatchInner(name, input, screenshotPaths, deadline),
        );
        let outcome:
          | { kind: "result"; value: string }
          | { kind: "violation"; message: string };
        try {
          outcome = await Promise.race([
            operationPromise.then((value) => ({ kind: "result" as const, value })),
            violationPromise,
          ]);
        } finally {
          this.policyViolationListeners.delete(notifyViolation);
        }
        if (this.deadlineExpired) return TOOL_DEADLINE_ERROR;

        if (outcome.kind === "violation") {
          this.discardScreenshots(screenshotPaths);
          // The Playwright call may settle later. Swallow its result/error and
          // repeat cleanup in case a screenshot was written after the race.
          void operationPromise.then(
            () => this.discardScreenshots(screenshotPaths),
            () => this.discardScreenshots(screenshotPaths),
          );
          result = outcome.message;
        } else {
          result = outcome.value;
          const postOperationDrift = await this.enforceOrigin(`${name} (post-operation)`);
          if (postOperationDrift || this.policyViolationEpoch !== operationEpoch) {
            this.discardScreenshots(screenshotPaths);
            result =
              postOperationDrift ??
              this.lastPolicyViolation ??
              "Policy: navigation changed during the tool operation; its result was discarded.";
          }
        }
      }
    } catch (err) {
      this.discardScreenshots(screenshotPaths);
      if (this.deadlineExpired) return TOOL_DEADLINE_ERROR;
      if (this.policyViolationEpoch !== operationEpoch && this.lastPolicyViolation) {
        result = this.lastPolicyViolation;
      } else {
        this.errorCount++;
        if (name === "navigate") this.navigationFailures++;
        result = sanitizeBridgeError(err, name, attemptedUrl).message;
      }
    }
    return truncateResult(result);
  }

  private resolveAttemptedNavigation(
    name: ToolName,
    input: Record<string, unknown>,
  ): string | undefined {
    if (name !== "navigate" || typeof input.url !== "string") return undefined;
    try {
      return new URL(input.url, this.page.url() || this.policy.initialUrl).toString();
    } catch {
      return undefined;
    }
  }

  private discardScreenshots(paths: ReadonlySet<string>): void {
    // Keep ownership records intact: an invalidated writer can recreate its file
    // after immediate cleanup, even if a later dispatch has saved another image.
    for (const filepath of paths) {
      const index = this.screenshots.indexOf(filepath);
      if (index !== -1) this.screenshots.splice(index, 1);
      rmSync(filepath, { force: true });
    }
  }

  private async dispatchInner(
    name: ToolName,
    input: Record<string, unknown>,
    screenshotPaths: Set<string>,
    deadline?: number,
  ): Promise<string> {
    switch (name) {
      case "navigate":
        return await this.navigate(this.requireString(input, "url", name));
      case "click":
        return await this.click(this.requireString(input, "selector", name));
      case "type":
        return await this.typeText(
          this.requireString(input, "selector", name),
          this.requireString(input, "text", name),
        );
      case "hover":
        return await this.hover(this.requireString(input, "selector", name));
      case "select_option":
        return await this.selectOption(
          this.requireString(input, "selector", name),
          this.requireString(input, "value", name),
        );
      case "press_key":
        return await this.pressKey(this.requireString(input, "key", name));
      case "wait_for_selector":
        return await this.waitForSelector(
          this.requireString(input, "selector", name),
          clampTimeout(input.timeout_ms, deadline),
        );
      case "screenshot":
        return await this.takeScreenshot(this.requireString(input, "name", name), screenshotPaths);
      case "get_outline":
        return await this.getOutline();
      case "scroll_to_bottom":
        return await this.scrollToBottom();
      case "get_url":
        return redactUrl(this.page.url());
      default:
        this.errorCount++;
        return `Unknown tool: ${name}`;
    }
  }

  /** Validate a required string input; throws a structured error otherwise. */
  private requireString(input: Record<string, unknown>, key: string, tool: string): string {
    const v = input[key];
    if (typeof v !== "string" || v.length === 0) {
      throw new Error(
        `invalid input for ${tool}: "${key}" is required and must be a non-empty string`,
      );
    }
    return v;
  }

  // -- Individual tool implementations --

  private async navigate(url: string): Promise<string> {
    const check = this.policy.checkModelNavigation(url, this.page.url());
    if (!check.ok) {
      this.policyBlockCount++;
      return `Navigation blocked by policy: ${check.reason}`;
    }
    await this.page.goto(check.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    if (this.deadlineExpired) return TOOL_DEADLINE_ERROR;
    await this.page.waitForTimeout(1000); // let SPA hydrate
    if (this.deadlineExpired) return TOOL_DEADLINE_ERROR;
    // A same-origin URL may redirect cross-origin — detect and revert.
    const escaped = await this.enforceOrigin("navigate (redirect)");
    if (escaped) return escaped;
    return `Navigated to ${redactUrl(this.page.url())}`;
  }

  private async click(selector: string): Promise<string> {
    await this.page.click(selector, { timeout: 10_000 });
    if (this.deadlineExpired) return TOOL_DEADLINE_ERROR;
    await this.page.waitForTimeout(500);
    if (this.deadlineExpired) return TOOL_DEADLINE_ERROR;
    const escaped = await this.enforceOrigin("click");
    if (escaped) return escaped;
    return `Clicked: ${selector}`;
  }

  private async typeText(selector: string, text: string): Promise<string> {
    await this.page.fill(selector, text, { timeout: 10_000 });
    // Never echo the typed value back into the model transcript — it may be
    // a credential or PII that would otherwise end up in reports.
    return `Typed ${text.length} characters into ${selector}`;
  }

  private async hover(selector: string): Promise<string> {
    await this.page.hover(selector, { timeout: 10_000 });
    return `Hovered: ${selector}`;
  }

  private async selectOption(selector: string, value: string): Promise<string> {
    await this.page.selectOption(selector, value, { timeout: 10_000 });
    const escaped = await this.enforceOrigin("select_option");
    if (escaped) return escaped;
    return `Selected "${value}" in ${selector}`;
  }

  private async pressKey(key: string): Promise<string> {
    await this.page.keyboard.press(key);
    const escaped = await this.enforceOrigin("press_key");
    if (escaped) return escaped;
    return `Pressed: ${key}`;
  }

  private async waitForSelector(selector: string, timeoutMs: number): Promise<string> {
    await this.page.waitForSelector(selector, { timeout: timeoutMs });
    return `Found: ${selector}`;
  }

  private async takeScreenshot(name: string, screenshotPaths: Set<string>): Promise<string> {
    this.screenshotCounter++;
    const counter = String(this.screenshotCounter).padStart(3, "0");
    const safeName = name.replace(/[^a-z0-9_-]/gi, "-").toLowerCase().slice(0, 60);
    const filename = `${this.personaSlug}-${this.runId}-${counter}-${safeName}.png`;
    const filepath = join(this.screenshotDir, filename);

    screenshotPaths.add(filepath);
    this.screenshots.push(filepath);
    try {
      await this.page.screenshot({ path: filepath, fullPage: false });
    } catch (error) {
      this.discardScreenshots(screenshotPaths);
      throw error;
    }
    return `Screenshot saved: ${filepath}`;
  }

  private async getOutline(): Promise<string> {
    try {
      // Playwright 1.49+ ariaSnapshot
      const snapshot = await (this.page as any).ariaSnapshot();
      if (snapshot) return snapshot;
    } catch {
      // fallback
    }
    if (this.deadlineExpired) return TOOL_DEADLINE_ERROR;

    // Fallback: accessibility tree (older Playwright versions)
    try {
      const snapshot = await (this.page as any).accessibility?.snapshot();
      if (snapshot) return JSON.stringify(snapshot, null, 2);
    } catch {
      // fallback
    }
    if (this.deadlineExpired) return TOOL_DEADLINE_ERROR;

    // Last resort: extract headings, links, buttons via JS
    return await this.page.evaluate(() => {
      const items: string[] = [];
      document.querySelectorAll("h1,h2,h3,h4,a,button,[role=button],input,select,textarea").forEach((el) => {
        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute("role") || tag;
        const text = (el as HTMLElement).innerText?.slice(0, 100) || el.getAttribute("aria-label") || "";
        if (text.trim()) items.push(`[${role}] ${text.trim()}`);
      });
      return items.join("\n") || "(empty page)";
    });
  }

  private async scrollToBottom(): Promise<string> {
    await this.page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    if (this.deadlineExpired) return TOOL_DEADLINE_ERROR;
    await this.page.waitForTimeout(500);
    return "Scrolled to bottom";
  }

  /**
   * Re-check the final committed URL before and after every page operation.
   * BrowserContext routing is the first boundary; this is the result-discard
   * boundary for navigations that commit despite request interception.
   */
  private async enforceOrigin(action: string): Promise<string | null> {
    const current = this.page.url();
    if (current === "about:blank" || this.policy.isAllowedUrl(current)) return null;

    const violation = this.recordPolicyViolation(action, current);
    await this.recoverPrimaryPage();
    return violation;
  }
}

type PausedDecision = "Fetch.continueRequest" | "Fetch.failRequest";

/**
 * Answer one paused request. Chromium rejects the answer with
 * "Invalid InterceptionId" when it has already dropped that request, e.g. a
 * newer navigation superseded it while this process's event loop was busy.
 * That rejection is benign: a dropped request is gone and can never reach any
 * destination, so there is nothing left to allow or block. Playwright's own
 * network manager swallows the same rejection (crNetworkManager.js,
 * _sendMayFail). The match is deliberately narrow: only this exact protocol
 * error for the command just sent. Every other rejection (session closed or
 * detached, target crashed, unknown protocol errors) propagates and the
 * caller fails closed.
 */
async function sendPausedDecision(
  session: CDPSession,
  method: PausedDecision,
  params: { requestId: string; errorReason?: "BlockedByClient" },
): Promise<void> {
  try {
    await session.send(method, params);
  } catch (error) {
    if (isRequestAlreadyGone(error, method)) return; // benign: already gone
    throw error;
  }
}

function isRequestAlreadyGone(error: unknown, method: PausedDecision): boolean {
  return (
    error instanceof Error &&
    error.message.includes(`Protocol error (${method}): Invalid InterceptionId`)
  );
}

const URL_IN_ERROR_TEXT = /https?:\/\/[^\s"'<>]+/giu;

/**
 * The sole exception-to-text boundary. Navigation and typing errors drop raw
 * Playwright call logs; other tool errors retain only URL-sanitized text.
 */
function sanitizeBridgeError(
  error: unknown,
  action: string,
  attemptedUrl?: string,
): Error {
  const rawClass = error instanceof Error ? error.name : "Error";
  if (action === "type") {
    // Error messages and arbitrary class names can both contain the fill value.
    const errorClass = rawClass === "TimeoutError" || rawClass === "TargetClosedError"
      ? rawClass
      : "Error";
    return new Error(`[TOOL_ACTION_FAILED] action=type class=${errorClass}`);
  }
  const errorClass = /^[A-Za-z][A-Za-z0-9]*Error$/.test(rawClass) ? rawClass : "Error";
  const navigation = action === "navigate" || action === "initial_navigate";
  const code = navigation ? "NAVIGATION_FAILED" : "TOOL_ACTION_FAILED";
  const target = attemptedUrl ? ` target=${redactUrl(attemptedUrl)}` : "";

  if (navigation) {
    return new Error(`[${code}] action=${action} class=${errorClass}${target}`);
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  const safeMessage = rawMessage.replace(URL_IN_ERROR_TEXT, (url) => redactUrl(url));
  return new Error(`[${code}] action=${action} class=${errorClass}: ${safeMessage}`);
}

function clampTimeout(raw: unknown, deadline?: number): number {
  if (raw !== undefined && (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0)) {
    throw new Error('invalid input for wait_for_selector: "timeout_ms" must be a positive integer');
  }
  const timeout = Math.min(raw ?? 15_000, MAX_WAIT_TIMEOUT_MS);
  const remaining = deadline === undefined ? timeout : Math.floor(deadline - Date.now());
  if (remaining < 1) throw new Error(TOOL_DEADLINE_ERROR);
  return Math.min(timeout, remaining);
}

function truncateResult(result: string): string {
  if (result.length <= MAX_TOOL_RESULT_CHARS) return result;
  return (
    result.slice(0, MAX_TOOL_RESULT_CHARS) +
    `\n\n[tool result truncated from ${result.length} to ${MAX_TOOL_RESULT_CHARS} characters]`
  );
}
