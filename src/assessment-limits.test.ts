/**
 * bq-6113: assessment size limit, its coupling to the response token ceiling,
 * and regressions for the markdown-it 15.0.2 quadratic inline-HTML scan.
 *
 * New exports are reached through a namespace import or a dynamic import so
 * that, against code without the limit, each test fails on its own assertion
 * instead of the whole file failing to link.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import MarkdownIt from "markdown-it";
import * as parser from "./parser.js";
import type { PlaywrightBridge } from "./tools.js";

const { parseAssessment } = parser;
const markdownItVersion: string = createRequire(import.meta.url)("markdown-it/package.json").version;

// Freeze the documented policy independently of production so a change to the
// cap cannot silently move these boundary expectations (see SECURITY.md).
const LIMIT_BYTES = 64 * 1024;
const TOKENIZER_ENTERED = new Error("bq-6113 tokenizer entered");

function atTokenizerBoundary(run: (calls: () => number) => void): void {
  const original = MarkdownIt.prototype.parse;
  let calls = 0;
  MarkdownIt.prototype.parse = () => {
    calls++;
    throw TOKENIZER_ENTERED;
  };
  try {
    run(() => calls);
  } finally {
    MarkdownIt.prototype.parse = original;
  }
}

// --- Size guard ------------------------------------------------------------
// No test feeds more than 1 MiB of input.

for (const [name, markdown] of [
  ["ASCII one byte over", "x".repeat(LIMIT_BYTES + 1)],
  ["three-byte Unicode", "界".repeat(Math.floor(LIMIT_BYTES / 3) + 1)],
  ["surrogate pairs", "\u{1F642}".repeat(LIMIT_BYTES / 4 + 1)],
  ["whitespace", " ".repeat(LIMIT_BYTES + 1)],
  ["bounded large input", "x".repeat(1024 * 1024)],
]) {
  test(`bq-6113 size guard refuses ${name} before tokenization`, () => {
    atTokenizerBoundary((calls) => {
      const result = parseAssessment(markdown, "Test Persona", "https://example.com");
      assert.equal(calls(), 0, "oversized input reached the Markdown tokenizer");
      assert.equal(result.readiness_pct, 0);
      assert.equal(result.critical_bugs, false);
      assert.deepEqual(result.criteria, {});
      assert.deepEqual(result.items, []);
      assert.equal(result.report_markdown, markdown, "oversized input must be kept whole, never truncated");
      assert.deepEqual(result.parse_errors, [
        "Report exceeds assessment size limit (65536 UTF-8 bytes); refused before Markdown parsing",
      ]);
    });
  });
}

for (const [name, markdown] of [
  ["ASCII", "x".repeat(LIMIT_BYTES)],
  ["three-byte Unicode", "界".repeat(Math.floor(LIMIT_BYTES / 3)) + "a"],
  ["surrogate pairs", "\u{1F642}".repeat(LIMIT_BYTES / 4)],
]) {
  test(`bq-6113 size guard permits exactly 65536 bytes of ${name}`, () => {
    assert.equal(Buffer.byteLength(markdown, "utf8"), LIMIT_BYTES);
    atTokenizerBoundary((calls) => {
      assert.throws(
        () => parseAssessment(markdown, "Test Persona", "https://example.com"),
        (error: unknown) => error === TOKENIZER_ENTERED,
      );
      assert.equal(calls(), 1);
    });
  });
}

// --- Coupling: byte cap <-> response token ceiling -------------------------

test("bq-6113 coupling: the assessment cap covers the response token ceiling", async () => {
  const limits = await import("./limits.js");
  assert.ok(limits.ASSESSMENT_BYTES_PER_TOKEN >= 4, "the bytes-per-token sizing ratio must not be lowered");
  assert.ok(
    limits.MAX_ASSESSMENT_BYTES >= limits.NORMAL_RESPONSE_MAX_TOKENS * limits.ASSESSMENT_BYTES_PER_TOKEN,
    `MAX_ASSESSMENT_BYTES ${limits.MAX_ASSESSMENT_BYTES} is below ` +
      `${limits.NORMAL_RESPONSE_MAX_TOKENS} tokens x ${limits.ASSESSMENT_BYTES_PER_TOKEN} bytes`,
  );
  assert.equal(parser.MAX_ASSESSMENT_BYTES, limits.MAX_ASSESSMENT_BYTES, "the parser must enforce the shared cap");
});

test("bq-6113 coupling: the documented cap is 65,536 bytes (update SECURITY.md and this test together)", async () => {
  const limits = await import("./limits.js");
  assert.equal(limits.MAX_ASSESSMENT_BYTES, LIMIT_BYTES);
});

test("bq-6113 coupling: both providers request the shared response token ceiling", async () => {
  const { NORMAL_RESPONSE_MAX_TOKENS } = await import("./limits.js");
  const { AnthropicProvider, OpenAIProvider } = await import("./loop.js");
  const bridge = { dispatch: async () => "unused" } as unknown as PlaywrightBridge;
  const seen: Record<string, number> = {};

  const anthropic = new AnthropicProvider({ apiKey: "test-key", maxIterations: 1 });
  (anthropic as any).client = {
    messages: {
      create: async (body: { max_tokens: number }) => {
        seen.anthropic = body.max_tokens;
        return {
          content: [{ type: "text", text: "done" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    },
  };
  const openai = new OpenAIProvider({ apiKey: "test-key", maxIterations: 1 });
  (openai as any).client = {
    chat: {
      completions: {
        create: async (body: { max_tokens: number }) => {
          seen.openai = body.max_tokens;
          return {
            choices: [{ finish_reason: "stop", message: { role: "assistant", content: "done" } }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          };
        },
      },
    },
  };
  await anthropic.run("system", "user", bridge);
  await openai.run("system", "user", bridge);
  assert.deepEqual(seen, { anthropic: NORMAL_RESPONSE_MAX_TOKENS, openai: NORMAL_RESPONSE_MAX_TOKENS });
});

// --- Dependency regression: markdown-it inline HTML comment scan -----------
//
// markdown-it 15.0.2's html_inline rule runs `src.slice(pos).match(HTML_TAG_RE)`
// at every `<!`; on unterminated `<!--` openers the comment alternative scans
// to the end of the input each time, so total scan work is quadratic.
// 15.0.3 searches once with indexOf and remembers the miss (skipHtmlSpecial).
//
// Work is counted deterministically, independent of machine load: characters
// handed to every RegExp exec (String#match/test/replace/... all route through
// a patched exec) plus characters examined by String#indexOf, during one
// synchronous parse. CPU and wall time are logged, never asserted.

interface ScanWork {
  bytes: number;
  work: number;
  regexCalls: number;
  searchCalls: number;
  cpuMs: number;
  wallMs: number;
}

function countScanWork(source: string, parse: (source: string) => unknown): ScanWork {
  const exec = RegExp.prototype.exec;
  const indexOf = String.prototype.indexOf;
  let work = 0;
  let regexCalls = 0;
  let searchCalls = 0;
  RegExp.prototype.exec = function (this: RegExp, input: string) {
    const text = String(input);
    regexCalls++;
    work += text.length - (this.global || this.sticky ? Math.min(this.lastIndex, text.length) : 0);
    return exec.call(this, text);
  };
  String.prototype.indexOf = function (this: string, needle: string, from?: number) {
    const text = String(this);
    const start = Math.max(0, Math.min(text.length, Math.trunc(Number(from) || 0)));
    const at = indexOf.call(text, needle, from);
    searchCalls++;
    work += (at < 0 ? text.length : at + String(needle).length) - start;
    return at;
  };
  const cpu = process.cpuUsage();
  const started = performance.now();
  try {
    parse(source);
  } finally {
    RegExp.prototype.exec = exec;
    String.prototype.indexOf = indexOf;
  }
  const wallMs = performance.now() - started;
  const used = process.cpuUsage(cpu);
  return {
    bytes: Buffer.byteLength(source, "utf8"), work, regexCalls, searchCalls,
    cpuMs: +((used.user + used.system) / 1000).toFixed(1), wallMs: +wallMs.toFixed(1),
  };
}

function logWork(label: string, measured: ScanWork): void {
  console.log(`bq-6113 work ${JSON.stringify({
    markdownIt: markdownItVersion, case: label, ...measured,
    workPerByte: +(measured.work / measured.bytes).toFixed(2),
  })}`);
}

const commentOpeners = (count: number) => "x " + "<!--".repeat(count);
// Linear parsing costs a few units per byte (15.0.3: 5); 15.0.2 costs about
// one unit per byte per opener (16,388 per byte at 128 KB).
const MAX_WORK_PER_BYTE = 64;
// Doubling the input doubles linear work (15.0.3: 2.00) and quadruples
// quadratic work (15.0.2: 4.00).
const MAX_DOUBLING_RATIO = 3;

let directSeries: { half: ScanWork; full: ScanWork } | undefined;
function directInstanceSeries(): { half: ScanWork; full: ScanWork } {
  if (directSeries) return directSeries;
  assert.equal(typeof parser.createMarkdownParser, "function", "parser must expose its Markdown-it configuration");
  const md = parser.createMarkdownParser();
  const parse = (source: string) => md.parse(source, {});
  parse("warmup");
  // 64 KB and 128 KB of openers: both above the app cap, so only the direct
  // instance (never parseAssessment) can reach them.
  const half = countScanWork(commentOpeners(16_384), parse);
  logWork("direct 64 KB comment openers", half);
  const full = countScanWork(commentOpeners(32_768), parse);
  logWork("direct 128 KB comment openers", full);
  directSeries = { half, full };
  return directSeries;
}

test("bq-6113 dependency: 128 KB of comment openers costs linear scan work (direct instance)", () => {
  const { full } = directInstanceSeries();
  assert.ok(full.bytes > LIMIT_BYTES, "the dependency case must sit above the app cap");
  assert.ok(full.work >= full.bytes, `instrumentation saw only ${full.work} units for ${full.bytes} bytes`);
  assert.ok(
    full.work <= MAX_WORK_PER_BYTE * full.bytes,
    `markdown-it ${markdownItVersion}: ${full.work} scan units for ${full.bytes} bytes ` +
      `(${(full.work / full.bytes).toFixed(1)} per byte; limit ${MAX_WORK_PER_BYTE})`,
  );
});

test("bq-6113 dependency: scan work at most doubles when comment openers double (direct instance)", () => {
  const { half, full } = directInstanceSeries();
  const ratio = full.work / half.work;
  assert.ok(
    ratio < MAX_DOUBLING_RATIO,
    `markdown-it ${markdownItVersion}: work grew ${ratio.toFixed(2)}x from ${half.bytes} to ${full.bytes} bytes ` +
      `(limit ${MAX_DOUBLING_RATIO}x)`,
  );
});

test("bq-6113 dependency: the production parser does linear scan work at the cap", () => {
  const source = commentOpeners(Math.floor((LIMIT_BYTES - 2) / 4));
  assert.ok(Buffer.byteLength(source, "utf8") <= LIMIT_BYTES);
  parseAssessment("warmup", "Test Persona", "https://example.com");
  let result: ReturnType<typeof parseAssessment> | undefined;
  const measured = countScanWork(source, (input) => {
    result = parseAssessment(input, "Test Persona", "https://example.com");
  });
  logWork("parseAssessment in-cap comment openers", measured);
  assert.equal(result!.readiness_pct, 0);
  assert.ok((result!.parse_errors?.length ?? 0) > 0);
  assert.ok(
    measured.work <= MAX_WORK_PER_BYTE * measured.bytes,
    `markdown-it ${markdownItVersion}: ${measured.work} scan units for ${measured.bytes} bytes ` +
      `(${(measured.work / measured.bytes).toFixed(1)} per byte; limit ${MAX_WORK_PER_BYTE})`,
  );
});
