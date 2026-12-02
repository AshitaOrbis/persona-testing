import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import MarkdownIt from "markdown-it";
import * as indexModule from "./index.js";
import { saveReport } from "./reporter.js";
import { AnthropicProvider } from "./loop.js";
import { setReplayWorkObserverForTests } from "./parser.js";
import type { PersonaDefinition, ProbeConfig, ProbeResult } from "./schema.js";

const { checkReports, loadConfig } = indexModule;

type ProbeExecutionResult = {
  result: ProbeResult & { terminal_state: string };
  jsonPath: string;
  evidencePath: string;
};

type ProbeExecutor = (
  persona: PersonaDefinition,
  url: string,
  config: ProbeConfig,
  invocation: typeof EXTERNAL_INVOCATION,
) => Promise<ProbeExecutionResult>;

type RunPersonaBatch = (
  options: {
    personaPaths: string[];
    url: string;
    config: ProbeConfig;
    invocation: typeof EXTERNAL_INVOCATION;
  },
  executeProbe?: ProbeExecutor,
) => Promise<boolean>;

function getRunPersonaBatch(): RunPersonaBatch {
  const candidate = (indexModule as Record<string, unknown>).runPersonaBatch;
  assert.equal(
    typeof candidate,
    "function",
    "the production run entry point must expose its batch orchestration for integration tests",
  );
  return candidate as RunPersonaBatch;
}

const RUN_ID = "123e4567-e89b-42d3-a456-426614174000";
const CREATED = "2026-08-23T16:00:00.000Z";
const REPORT_TIMESTAMP = "2026-08-23T16:00:01.000Z";
const TARGET_URL = "https://app.example.com/dashboard";
const CHECK_NOW = Date.parse("2026-08-23T16:00:03.000Z");
const INVOCATION_NONCE = "a".repeat(64);

const EXTERNAL_INVOCATION = {
  schema_version: 1,
  run_id: RUN_ID,
  created: CREATED,
  nonce: INVOCATION_NONCE,
};

function assessmentToken(persona = "New User", url = TARGET_URL): string {
  return createHmac("sha256", INVOCATION_NONCE)
    .update(`assessment\0${RUN_ID}\0${persona}\0${url}`)
    .digest("hex");
}

function bindAssessment(markdown: string, persona = "New User", url = TARGET_URL): string {
  const token = assessmentToken(persona, url);
  return (
    `<persona-testing-assessment token="${token}" boundary="begin">\n` +
    `${markdown}\n` +
    `<persona-testing-assessment token="${token}" boundary="end">`
  );
}

const TERMINAL_ASSESSMENT = `## Structured Assessment

### Readiness Score: 90%

### Criteria Verdicts

| Criterion | Verdict | Notes |
|-----------|---------|-------|
| Onboarding Clarity | GOOD | The workflow is clear. |

### Actionable Items

None.

### Critical Bugs

None.

### Summary

The inspected workflow is ready for this persona.`;

const TERMINAL_NOT_READY_ASSESSMENT = `## Structured Assessment

### Readiness Score: 12%

### Criteria Verdicts

| Criterion | Verdict | Notes |
|-----------|---------|-------|
| Onboarding Clarity | POOR | Sign-in crashes. |

### Actionable Items

1. **[fixable]** (priority: critical) Repair the sign-in crash.

### Critical Bugs

The sign-in flow crashes before the persona can continue.

### Summary

NOT READY.`;

interface FixtureOptions {
  report?: Record<string, unknown>;
  manifest?: Record<string, unknown> | false;
  evidence?: Record<string, unknown>;
  extraReports?: Record<string, Record<string, unknown>>;
}

function validReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    persona: "New User",
    timestamp: REPORT_TIMESTAMP,
    url: TARGET_URL,
    readiness_pct: 90,
    critical_bugs: false,
    criteria: { onboarding_clarity: "GOOD" },
    items: [],
    screenshots: ["new-user-first-view.png"],
    report_markdown: bindAssessment(TERMINAL_ASSESSMENT),
    parse_errors: [],
    run_id: RUN_ID,
    terminal_state: "PASSED",
    tool_stats: {
      total_calls: 2,
      errors: 0,
      policy_blocks: 0,
      navigation_failures: 0,
      successful_observations: 1,
      successful_interactions: 1,
    },
    ...overrides,
  };
}

function validManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    run_id: RUN_ID,
    invocation_created: CREATED,
    created: CREATED,
    completed: "2026-08-23T16:00:02.000Z",
    url: TARGET_URL,
    status: "COMPLETE",
    expected_personas: [
      {
        persona: "New User",
        criteria: ["onboarding_clarity"],
        report: "current.json",
        evidence: "current.tool-evidence.jsonl",
      },
    ],
    reports: ["current.json"],
    ...overrides,
  };
}

function fixtureCanonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fixtureCanonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => [key, fixtureCanonical(item)]));
  }
  return value;
}

function fixtureDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(fixtureCanonical(value))).digest("hex");
}

function signFixtureManifest(
  manifest: Record<string, unknown>,
  reports: Record<string, Record<string, unknown>>,
  evidence: Record<string, unknown>,
): Record<string, unknown> {
  const { hmac_sha256: _signature, ...unsigned } = manifest;
  const payload = {
    schema_version: 1,
    ...unsigned,
    expected_personas: (manifest.expected_personas as Array<Record<string, unknown>>).map((entry) => ({
      ...entry,
      report_sha256: fixtureDigest(reports[String(entry.report)] ?? validReport()),
      evidence_sha256: fixtureDigest(evidence),
    })),
  };
  return {
    ...payload,
    hmac_sha256: createHmac("sha256", INVOCATION_NONCE)
      .update("persona-testing/run-manifest/v1\0")
      .update(JSON.stringify(fixtureCanonical(payload))).digest("hex"),
  };
}

function validEvidence(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const { hmac_sha256: _signature, ...unsignedOverrides } = overrides;
  const payload = {
    schema_version: 2,
    run_id: RUN_ID,
    persona: "New User",
    url: TARGET_URL,
    started: CREATED,
    completed: "2026-08-23T16:00:02.000Z",
    calls: [
      { sequence: 1, tool: "get_outline", outcome: "SUCCESS" },
      { sequence: 2, tool: "click", outcome: "SUCCESS" },
    ],
    report_sha256: fixtureDigest(validReport()),
    terminal_state: "PASSED",
    ...unsignedOverrides,
  };
  return {
    ...payload,
    hmac_sha256: createHmac("sha256", INVOCATION_NONCE)
      .update("persona-testing/tool-evidence/v2\0")
      .update(JSON.stringify(fixtureCanonical(payload)))
      .digest("hex"),
  };
}

function makeFixture(options: FixtureOptions = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "persona-check-"));
  const report = options.report ?? validReport();
  const evidence = validEvidence({
    ...(options.evidence ?? {}),
    report_sha256: fixtureDigest(report),
    terminal_state: report.terminal_state,
  });
  writeFileSync(join(dir, "current.json"), JSON.stringify(report));
  writeFileSync(join(dir, "current.tool-evidence.jsonl"), JSON.stringify(evidence));
  for (const [name, extra] of Object.entries(options.extraReports ?? {})) {
    writeFileSync(join(dir, name), JSON.stringify(extra));
  }
  if (options.manifest !== false) {
    writeFileSync(join(dir, "run-manifest.json"), JSON.stringify(signFixtureManifest(
      options.manifest ?? validManifest(),
      { "current.json": report, ...(options.extraReports ?? {}) }, evidence,
    )));
  }
  return dir;
}

function runCheck(
  reportDir: string,
  invocation = EXTERNAL_INVOCATION,
  now = CHECK_NOW,
): { status: number | null; output: string } {
  const messages: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  const capture = (...args: unknown[]) => messages.push(args.map(String).join(" "));
  console.log = capture;
  console.warn = capture;
  console.error = capture;
  try {
    return {
      status: (
        checkReports as unknown as (
          dir: string,
          threshold: number,
          invocation: typeof EXTERNAL_INVOCATION,
          now: number,
        ) => boolean
      )(reportDir, 60, invocation, now)
        ? 0
        : 1,
      output: messages.join("\n"),
    };
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
}

function assertGateFailure(
  result: { status: number | null; output: string },
  reason: RegExp,
): void {
  assert.notEqual(result.status, 0, `gate unexpectedly passed:\n${result.output}`);
  assert.match(result.output, reason);
}

function withFixture(options: FixtureOptions, assertion: (dir: string) => void): void {
  const dir = makeFixture(options);
  try {
    assertion(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function withCliFixture(assertion: (reportDir: string, invocationPath: string) => void): void {
  // CLI checks use the real clock; keep all signed artifact timestamps current.
  const created = new Date(Date.now() - 1_000).toISOString();
  const reportDir = makeFixture({
    report: validReport({
      timestamp: created,
      readiness_pct: 20,
      report_markdown: bindAssessment(TERMINAL_ASSESSMENT.replace("90%", "20%")),
    }),
    manifest: validManifest({ invocation_created: created, created, completed: created }),
    evidence: validEvidence({ started: created, completed: created }),
  });
  const invocationDir = mkdtempSync(join(tmpdir(), "persona-cli-invocation-"));
  const invocationPath = join(invocationDir, "invocation.json");
  try {
    writeFileSync(invocationPath, JSON.stringify({ ...EXTERNAL_INVOCATION, created }));
    assertion(reportDir, invocationPath);
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
    rmSync(invocationDir, { recursive: true, force: true });
  }
}

function runCli(args: string[]): { status: number | null; output: string } {
  const result = spawnSync(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("./index.ts", import.meta.url)), ...args],
    { encoding: "utf8", timeout: 10_000 },
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null, `CLI terminated by ${result.signal}`);
  return { status: result.status, output: result.stdout + result.stderr };
}

for (const raw of ["", " ", "   ", "\t\r\n", "\u00a0", "\u2003"]) {
  test(`check CLI rejects blank --min-readiness ${JSON.stringify(raw)}`, () => {
    withCliFixture((reportDir, invocationPath) => {
      const result = runCli([
        "check", "--invocation", invocationPath, "--reports", reportDir,
        "--min-readiness", raw,
      ]);
      assert.equal(result.status, 2, result.output);
      assert.match(result.output, /--min-readiness must be an integer from 0 to 100/);
      assert.doesNotMatch(result.output, /PASS|Checking/);
    });
  });
}

for (const raw of ["0x0", "0b0", "0o0", "0e0", "0.0", "+0", "-0", "NaN", "Infinity", "1.5", "-1", "101", "999999999999999999999999"]) {
  test(`check CLI rejects non-decimal or out-of-range --min-readiness ${JSON.stringify(raw)}`, () => {
    withCliFixture((reportDir, invocationPath) => {
      const result = runCli([
        "check", "--invocation", invocationPath, "--reports", reportDir,
        "--min-readiness", raw,
      ]);
      assert.equal(result.status, 2, result.output);
      assert.match(result.output, /--min-readiness must be an integer from 0 to 100/);
      assert.doesNotMatch(result.output, /PASS|Checking/);
    });
  });
}

for (const [raw, expectedStatus] of [
  [undefined, 1], ["0", 0], ["00", 0], [" 0\t", 0], ["20", 0], ["21", 1], ["60", 1], ["100", 1],
] as const) {
  test(`check CLI applies ${raw === undefined ? "default" : JSON.stringify(raw)} readiness threshold`, () => {
    withCliFixture((reportDir, invocationPath) => {
      const result = runCli([
        "check", "--invocation", invocationPath, "--reports", reportDir,
        ...(raw === undefined ? [] : ["--min-readiness", raw]),
      ]);
      assert.equal(result.status, expectedStatus, result.output);
      assert.match(result.output, new RegExp(`${expectedStatus === 0 ? "PASS" : "FAIL"}: New User - 20% readiness`));
    });
  });
}

test("check CLI requires a value after --min-readiness", () => {
  withCliFixture((reportDir, invocationPath) => {
    const result = runCli([
      "check", "--invocation", invocationPath, "--reports", reportDir, "--min-readiness",
    ]);
    assert.equal(result.status, 2, result.output);
    assert.match(result.output, /--min-readiness requires a value/);
  });
});

for (const [flag, raw] of [
  ["--max-iterations", "1e1"], ["--max-iterations", "0x10"],
  ["--timeout-ms", "1e3"], ["--timeout-ms", "1000.0"],
] as const) {
  test(`run CLI rejects non-decimal ${flag} ${JSON.stringify(raw)}`, () => {
    withCliFixture((reportDir, invocationPath) => {
      const result = runCli([
        "run", "--invocation", invocationPath, "--url", TARGET_URL,
        "--output-dir", reportDir, flag, raw,
      ]);
      assert.equal(result.status, 2, result.output);
      assert.match(result.output, new RegExp(`${flag} must be an integer from`));
    });
  });
}

function writePersona(path: string, name: string): void {
  writeFileSync(
    path,
    JSON.stringify({
      name,
      title: "Production-path test persona",
      experience: "Experienced evaluator",
      technical_comfort: "high",
      context: "Evaluate the complete sign-in workflow under production gate conditions.",
      goals: ["Complete the requested workflow and record any blocking failures."],
      scenarios: [
        {
          name: "Sign in",
          description: "Attempt the sign-in workflow",
          success: "The workflow completes without a crash",
        },
      ],
      evaluation_criteria: [
        {
          name: "Onboarding Clarity",
          weight: "critical",
          question: "Can the persona complete sign-in without assistance?",
        },
      ],
      voice: "Report observed behavior directly.",
    }),
  );
}

function batchProbe(
  outcomes: Array<{ readiness: number; critical: boolean }>,
  onCall?: (persona: PersonaDefinition) => void,
): ProbeExecutor {
  let index = 0;
  return async (persona, url, config, runId) => {
    onCall?.(persona);
    const outcome = outcomes[index++];
    if (!outcome) throw new Error(`missing fake outcome for ${persona.name}`);
    const result: ProbeExecutionResult["result"] = {
      persona: persona.name,
      timestamp: REPORT_TIMESTAMP,
      url,
      readiness_pct: outcome.readiness,
      critical_bugs: outcome.critical,
      criteria: {
        onboarding_clarity: outcome.critical ? "POOR" : "GOOD",
      },
      items: [],
      screenshots: [],
      report_markdown: outcome.critical
        ? TERMINAL_NOT_READY_ASSESSMENT
        : TERMINAL_ASSESSMENT,
      parse_errors: [],
      terminal_state: outcome.critical ? "FAILED" : "PASSED",
    };
    const saved = saveReport(result, config.report_dir!, runId.run_id);
    const evidencePath = saved.jsonPath.replace(/\.json$/, ".tool-evidence.jsonl");
    writeFileSync(evidencePath, "{}\n");
    return { result, jsonPath: saved.jsonPath, evidencePath };
  };
}

function currentBatchInvocation(): typeof EXTERNAL_INVOCATION {
  return {
    ...EXTERNAL_INVOCATION,
    created: new Date().toISOString(),
  };
}

async function withBatchFixture(
  names: string[],
  assertion: (fixture: {
    root: string;
    reportDir: string;
    personaPaths: string[];
    config: ProbeConfig;
  }) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "persona-run-entry-"));
  const reportDir = join(root, "reports");
  const personaPaths = names.map((name, index) => {
    const path = join(root, `persona-${index + 1}.yml`);
    writePersona(path, name);
    return path;
  });
  const config: ProbeConfig = {
    provider: "anthropic",
    api_key: "offline-test-key",
    report_dir: reportDir,
    screenshot_dir: join(root, "screenshots"),
  };
  try {
    await assertion({ root, reportDir, personaPaths, config });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("check fails when the run manifest is missing", () => {
  withFixture({ manifest: false }, (dir) => {
    assertGateFailure(runCheck(dir), /run manifest.*required|missing run manifest/i);
  });
});

test("artifact authentication rejects consistent readiness edits without resigning evidence", () => {
  const low = validReport({
    readiness_pct: 20,
    report_markdown: bindAssessment(TERMINAL_ASSESSMENT.replace("90%", "20%")),
  });
  withFixture({ report: low }, (dir) => {
    assertGateFailure(runCheck(dir), /20% readiness/);
    const evidenceBefore = readFileSync(join(dir, "current.tool-evidence.jsonl"), "utf8");
    const manifestBefore = readFileSync(join(dir, "run-manifest.json"), "utf8");
    // The artifact editor receives only the reports directory, never the nonce.
    const edited = JSON.parse(readFileSync(join(dir, "current.json"), "utf8"));
    edited.readiness_pct = 95;
    edited.report_markdown = edited.report_markdown.replace("20%", "95%");
    writeFileSync(join(dir, "current.json"), JSON.stringify(edited));
    assert.equal(readFileSync(join(dir, "current.tool-evidence.jsonl"), "utf8"), evidenceBefore);
    assert.equal(readFileSync(join(dir, "run-manifest.json"), "utf8"), manifestBefore);
    assertGateFailure(runCheck(dir), /digest|authentication|HMAC/i);
  });
});

test("artifact authentication rejects deleting a failed persona and promoting its manifest", () => {
  const failed = validReport({ persona: "Failed Persona", terminal_state: "FAILED" });
  const manifest = validManifest({
    status: "INCOMPLETE",
    expected_personas: [
      ...(validManifest().expected_personas as unknown[]),
      { persona: "Failed Persona", criteria: ["onboarding_clarity"],
        report: "failed.json", evidence: "failed.tool-evidence.jsonl" },
    ],
    reports: ["current.json", "failed.json"],
  });
  withFixture({ manifest, extraReports: { "failed.json": failed } }, (dir) => {
    writeFileSync(join(dir, "failed.tool-evidence.jsonl"), "{}\n");
    assertGateFailure(runCheck(dir), /status must be COMPLETE/i);
    const evidenceBefore = readFileSync(join(dir, "current.tool-evidence.jsonl"), "utf8");
    const edited = JSON.parse(readFileSync(join(dir, "run-manifest.json"), "utf8"));
    edited.expected_personas = edited.expected_personas.filter(
      (persona: { report: string }) => persona.report !== "failed.json",
    );
    edited.reports = ["current.json"];
    edited.status = "COMPLETE";
    rmSync(join(dir, "failed.json"));
    rmSync(join(dir, "failed.tool-evidence.jsonl"));
    writeFileSync(join(dir, "run-manifest.json"), JSON.stringify(edited));
    assert.equal(readFileSync(join(dir, "current.tool-evidence.jsonl"), "utf8"), evidenceBefore);
    assertGateFailure(runCheck(dir), /manifest.*(?:HMAC|authentication)/i);
  });
});

test("artifact authentication rejects promoting a budget-exhausted terminal outcome", () => {
  withFixture({ report: validReport({ terminal_state: "BUDGET_EXHAUSTED" }) }, (dir) => {
    assertGateFailure(runCheck(dir), /BUDGET_EXHAUSTED/);
    const report = JSON.parse(readFileSync(join(dir, "current.json"), "utf8"));
    report.terminal_state = "PASSED";
    writeFileSync(join(dir, "current.json"), JSON.stringify(report));
    assertGateFailure(runCheck(dir), /digest|terminal.*evidence|authentication/i);
  });
});

type EditableManifest = Record<string, unknown> & {
  expected_personas: Array<Record<string, unknown>>;
};

for (const [label, mutate] of [
  ["missing signature", (manifest: EditableManifest) => { delete manifest.hmac_sha256; }],
  ["malformed signature", (manifest: EditableManifest) => { manifest.hmac_sha256 = "bad"; }],
  ["changed criteria", (manifest: EditableManifest) => {
    manifest.expected_personas[0].criteria = ["different_criterion"];
  }],
  ["changed report digest", (manifest: EditableManifest) => {
    manifest.expected_personas[0].report_sha256 = "0".repeat(64);
  }],
  ["changed evidence digest", (manifest: EditableManifest) => {
    manifest.expected_personas[0].evidence_sha256 = "0".repeat(64);
  }],
  ["changed completed timestamp", (manifest: EditableManifest) => {
    manifest.completed = "2026-08-23T16:00:02.500Z";
  }],
  ["unknown field added", (manifest: EditableManifest) => { manifest.extra = "untrusted"; }],
] as const) {
  test(`artifact authentication rejects a manifest with ${label}`, () => {
    withFixture({}, (dir) => {
      const path = join(dir, "run-manifest.json");
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      mutate(manifest);
      writeFileSync(path, JSON.stringify(manifest));
      assertGateFailure(runCheck(dir), /manifest.*HMAC/i);
    });
  });
}

test("artifact authentication rejects reducing a COMPLETE roster", () => {
  const original = validManifest();
  withFixture({ manifest: validManifest({
    expected_personas: [
      ...(original.expected_personas as unknown[]),
      { persona: "Other Persona", criteria: ["onboarding_clarity"],
        report: "other.json", evidence: "other.tool-evidence.jsonl" },
    ], reports: ["current.json", "other.json"],
  }), extraReports: { "other.json": validReport({ persona: "Other Persona" }) } }, (dir) => {
    const path = join(dir, "run-manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.expected_personas.pop();
    manifest.reports.pop();
    rmSync(join(dir, "other.json"));
    writeFileSync(path, JSON.stringify(manifest));
    assertGateFailure(runCheck(dir), /manifest.*HMAC/i);
  });
});

test("artifact authentication rejects evidence changes before parsing altered Markdown", () => {
  withFixture({}, (dir) => {
    const reportPath = join(dir, "current.json");
    const evidencePath = join(dir, "current.tool-evidence.jsonl");
    const manifestPath = join(dir, "run-manifest.json");
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
    // Re-sign only the manifest to isolate the independent evidence boundary.
    report.report_markdown = bindAssessment(TERMINAL_ASSESSMENT +
      "\n\nNote: **Critical  \nBugs ordinary tail**  \nordinary text");
    evidence.report_sha256 = fixtureDigest(report);
    writeFileSync(reportPath, JSON.stringify(report));
    writeFileSync(evidencePath, JSON.stringify(evidence));
    writeFileSync(manifestPath, JSON.stringify(signFixtureManifest(
      JSON.parse(readFileSync(manifestPath, "utf8")), { "current.json": report }, evidence,
    )));
    let replayWork = 0;
    setReplayWorkObserverForTests((units) => { replayWork += units; });
    try {
      withFixture({ report: validReport({ report_markdown: report.report_markdown }) }, (control) => {
        const result = runCheck(control);
        assert.equal(result.status, 0, result.output);
      });
      assert.ok(replayWork > 0, "the authenticated control must exercise real parser work");
      replayWork = 0;
      assertGateFailure(runCheck(dir), /tool evidence HMAC/i);
      assert.equal(replayWork, 0, "unauthenticated assessments must never reach Markdown parsing");
    } finally {
      setReplayWorkObserverForTests();
    }
  });
});

test("artifact authentication independently binds the report digest in signed evidence", () => {
  withFixture({}, (dir) => {
    const report = JSON.parse(readFileSync(join(dir, "current.json"), "utf8"));
    const evidence = JSON.parse(readFileSync(join(dir, "current.tool-evidence.jsonl"), "utf8"));
    report.readiness_pct = 95;
    report.report_markdown = report.report_markdown.replace("90%", "95%");
    writeFileSync(join(dir, "current.json"), JSON.stringify(report));
    writeFileSync(join(dir, "run-manifest.json"), JSON.stringify(signFixtureManifest(
      validManifest(), { "current.json": report }, evidence,
    )));
    assertGateFailure(runCheck(dir), /report digest.*signed tool evidence/i);
  });
});

test("artifact authentication independently binds the terminal outcome in signed evidence", () => {
  withFixture({}, (dir) => {
    const report = JSON.parse(readFileSync(join(dir, "current.json"), "utf8"));
    const evidence = validEvidence({ terminal_state: "BUDGET_EXHAUSTED" });
    writeFileSync(join(dir, "current.tool-evidence.jsonl"), JSON.stringify(evidence));
    writeFileSync(join(dir, "run-manifest.json"), JSON.stringify(signFixtureManifest(
      validManifest(), { "current.json": report }, evidence,
    )));
    assertGateFailure(runCheck(dir), /terminal state.*signed tool evidence/i);
  });
});

test("artifact authentication allows JSON formatting and recursive key reordering", () => {
  withFixture({}, (dir) => {
    const reverseKeys = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reverseKeys);
      if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).reverse()
          .map(([key, item]) => [key, reverseKeys(item)]));
      }
      return value;
    };
    for (const file of ["current.json", "current.tool-evidence.jsonl", "run-manifest.json"]) {
      const value = JSON.parse(readFileSync(join(dir, file), "utf8"));
      writeFileSync(join(dir, file), JSON.stringify(reverseKeys(value), null, 4) + "\n");
    }
    const result = runCheck(dir);
    assert.equal(result.status, 0, result.output);
  });
});

test("artifact authentication rejects legacy unsigned manifests without a fallback", () => {
  withFixture({}, (dir) => {
    writeFileSync(join(dir, "run-manifest.json"), JSON.stringify(validManifest()));
    assertGateFailure(runCheck(dir), /manifest schema_version.*fresh invocation/i);
  });
});

test("production probe and batch write authenticated artifacts accepted by check", async (t) => {
  const { chromium } = await import("playwright");
  let closed = 0;
  let contextClosed = 0;
  let currentUrl = "about:blank";
  const page = {
    on() {}, context: () => context, url: () => currentUrl,
    async goto(url: string) { currentUrl = url; },
    async waitForTimeout() {}, async click() {},
    async ariaSnapshot() { return "- button Next"; },
  };
  // The bridge also installs a Chromium protocol guard for redirect hops (bq-6111).
  const cdpSession = {
    on() {},
    async send(method: string) {
      return method === "Page.getFrameTree" ? { frameTree: { frame: { id: "main" } } } : {};
    },
  };
  const context = {
    on() {}, async route() {}, async newPage() { return page; },
    async newCDPSession() { return cdpSession; },
    async close() { contextClosed++; },
  };
  t.mock.method(chromium, "launch", async () => ({
    async newContext() { return context; }, async close() { closed++; },
  }));
  const offlineProvider: AnthropicProvider["run"] = async (systemPrompt, _userMessage, bridge) => {
    await bridge.dispatch("get_outline", {});
    await bridge.dispatch("click", { selector: "#next" });
    const begin = systemPrompt.match(/<persona-testing-assessment[^\n]+boundary="begin">/)![0];
    const end = systemPrompt.match(/<persona-testing-assessment[^\n]+boundary="end">/)![0];
    return { text: `${begin}\n${TERMINAL_ASSESSMENT}\n${end}`, stopReason: "completed",
      executionStatus: "COMPLETED", inputTokens: 1, outputTokens: 1, iterations: 1 };
  };
  t.mock.method(AnthropicProvider.prototype, "run", offlineProvider);
  await withBatchFixture(["New User"], async ({ reportDir, personaPaths, config }) => {
    const invocation = currentBatchInvocation();
    const ok = await getRunPersonaBatch()({ personaPaths, url: TARGET_URL, config, invocation });
    assert.equal(ok, true);
    const manifest = JSON.parse(readFileSync(join(reportDir, "run-manifest.json"), "utf8"));
    const expected = manifest.expected_personas[0];
    const report = JSON.parse(readFileSync(join(reportDir, expected.report), "utf8"));
    const evidence = JSON.parse(readFileSync(join(reportDir, expected.evidence), "utf8"));
    assert.equal(manifest.schema_version, 1);
    assert.equal(evidence.schema_version, 2);
    assert.equal(evidence.terminal_state, "PASSED");
    assert.equal(evidence.report_sha256, fixtureDigest(report));
    assert.equal(expected.report_sha256, fixtureDigest(report));
    assert.equal(expected.evidence_sha256, fixtureDigest(evidence));
    const { hmac_sha256: signature, ...payload } = manifest;
    assert.equal(signature, createHmac("sha256", invocation.nonce)
      .update("persona-testing/run-manifest/v1\0")
      .update(JSON.stringify(fixtureCanonical(payload))).digest("hex"));
    const control = runCheck(reportDir, invocation, Date.now());
    assert.equal(control.status, 0, control.output);
    report.readiness_pct = 95;
    report.report_markdown = report.report_markdown.replace("90%", "95%");
    writeFileSync(join(reportDir, expected.report), JSON.stringify(report));
    assertGateFailure(runCheck(reportDir, invocation, Date.now()), /report digest/i);
  });
  assert.equal(closed, 1);
  // bq-7115: the run closes its browser context itself, once.
  assert.equal(contextClosed, 1);
});

// bq-7060: a page can start a forbidden top-level navigation on its own (a
// timer, a meta refresh) while no tool call is running. The bridge blocks it;
// the signed evidence must count it too.
async function runProbeWithBackgroundBlocks(
  t: TestContext,
  blocks: {
    beforeFirstCall: number;
    betweenCalls: number;
    afterLastCall: number;
    /** bq-7115: delivered while the run's shutdown is awaited. */
    duringShutdown?: number;
    /** bq-7115: the browser context refuses to close. */
    contextCloseFails?: boolean;
    /** bq-7127: the browser itself refuses to close. */
    browserCloseFails?: boolean;
  },
): Promise<{
  ok: boolean;
  report: Record<string, any>;
  evidence: Record<string, any>;
  check: { status: number | null; output: string };
  /** bq-7127: how often the run closed its browser, and what it left on disk. */
  browserCloses: number;
  artifacts: { report: boolean; evidence: boolean };
}> {
  const { chromium } = await import("playwright");
  let currentUrl = "about:blank";
  const page = {
    on() {}, context: () => context, url: () => currentUrl,
    async goto(url: string) { currentUrl = url; },
    async waitForTimeout() {}, async click() {},
    async ariaSnapshot() { return "- button Next"; },
  };
  let paused: ((event: unknown) => void) | undefined;
  const cdpSession = {
    on(event: string, handler: (event: unknown) => void) {
      if (event === "Fetch.requestPaused") paused = handler;
    },
    async send(method: string) {
      return method === "Page.getFrameTree" ? { frameTree: { frame: { id: "main" } } } : {};
    },
  };
  // A navigation the page queued is delivered while a close is awaited:
  // whichever close the run awaits first, and a moment after it starts, as
  // in a real browser.
  let shutdownStarted = false;
  const shutdown = async () => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    await new Promise((resolve) => setImmediate(resolve));
    await backgroundRedirects(blocks.duringShutdown ?? 0);
  };
  const context = {
    on() {}, async route() {}, async newPage() { return page; },
    async newCDPSession() { return cdpSession; },
    async close() {
      if (blocks.contextCloseFails) throw new Error("synthetic context close failure");
      await shutdown();
    },
  };
  let browserCloses = 0;
  t.mock.method(chromium, "launch", async () => ({
    async newContext() { return context; },
    async close() {
      browserCloses++;
      if (blocks.browserCloseFails) throw new Error("synthetic browser close failure");
      await shutdown();
    },
  }));
  let redirects = 0;
  const backgroundRedirects = async (count: number) => {
    for (let i = 0; i < count; i++) {
      paused!({
        requestId: `background-${++redirects}`,
        frameId: "main",
        resourceType: "Document",
        request: { url: "https://outside.example/landing" },
      });
    }
    await new Promise((resolve) => setImmediate(resolve));
  };
  const provider: AnthropicProvider["run"] = async (systemPrompt, _userMessage, bridge) => {
    await backgroundRedirects(blocks.beforeFirstCall);
    await bridge.dispatch("get_outline", {});
    await backgroundRedirects(blocks.betweenCalls);
    await bridge.dispatch("click", { selector: "#next" });
    await backgroundRedirects(blocks.afterLastCall);
    const begin = systemPrompt.match(/<persona-testing-assessment[^\n]+boundary="begin">/)![0];
    const end = systemPrompt.match(/<persona-testing-assessment[^\n]+boundary="end">/)![0];
    return { text: `${begin}\n${TERMINAL_ASSESSMENT}\n${end}`, stopReason: "completed",
      executionStatus: "COMPLETED", inputTokens: 1, outputTokens: 1, iterations: 1 };
  };
  t.mock.method(AnthropicProvider.prototype, "run", provider);
  let outcome: Awaited<ReturnType<typeof runProbeWithBackgroundBlocks>> | undefined;
  await withBatchFixture(["New User"], async ({ reportDir, personaPaths, config }) => {
    const invocation = currentBatchInvocation();
    const ok = await getRunPersonaBatch()({ personaPaths, url: TARGET_URL, config, invocation });
    const manifest = JSON.parse(readFileSync(join(reportDir, "run-manifest.json"), "utf8"));
    const expected = manifest.expected_personas[0];
    const reportPath = join(reportDir, expected.report);
    const evidencePath = join(reportDir, expected.evidence);
    const artifacts = { report: existsSync(reportPath), evidence: existsSync(evidencePath) };
    outcome = {
      ok,
      report: artifacts.report ? JSON.parse(readFileSync(reportPath, "utf8")) : {},
      evidence: artifacts.evidence ? JSON.parse(readFileSync(evidencePath, "utf8")) : {},
      check: runCheck(reportDir, invocation, Date.now()),
      browserCloses,
      artifacts,
    };
  });
  return outcome!;
}

test("a run with no background blocks signs exactly its tool calls (bq-7060)", async (t) => {
  const run = await runProbeWithBackgroundBlocks(
    t, { beforeFirstCall: 0, betweenCalls: 0, afterLastCall: 0 },
  );
  assert.deepEqual(run.evidence.calls, [
    { sequence: 1, tool: "get_outline", outcome: "SUCCESS" },
    { sequence: 2, tool: "click", outcome: "SUCCESS" },
  ]);
  assert.equal(run.report.tool_stats.total_calls, 2);
  assert.equal(run.report.tool_stats.policy_blocks, 0);
  assert.equal(run.report.terminal_state, "PASSED");
  assert.equal(run.ok, true);
  assert.equal(run.check.status, 0, run.check.output);
});

test("policy blocks between tool calls are in the signed statistics (bq-7060)", async (t) => {
  // Three blocked redirects between the calls and one after the last call.
  const run = await runProbeWithBackgroundBlocks(
    t, { beforeFirstCall: 0, betweenCalls: 3, afterLastCall: 1 },
  );
  assert.deepEqual(run.evidence.calls, [
    { sequence: 1, tool: "get_outline", outcome: "SUCCESS" },
    { sequence: 2, tool: "__between_calls__", outcome: "POLICY_BLOCKED" },
    { sequence: 3, tool: "click", outcome: "SUCCESS" },
    { sequence: 4, tool: "__between_calls__", outcome: "POLICY_BLOCKED" },
  ]);
  assert.equal(run.report.tool_stats.total_calls, 4);
  assert.equal(run.report.tool_stats.policy_blocks, 2);
  // A minority of blocked intervals still passes, exactly as blocked calls do.
  assert.equal(run.report.terminal_state, "PASSED");
  assert.equal(run.check.status, 0, run.check.output);
});

test("a run dominated by background blocks cannot pass (bq-7060)", async (t) => {
  const run = await runProbeWithBackgroundBlocks(
    t, { beforeFirstCall: 1, betweenCalls: 1, afterLastCall: 1 },
  );
  assert.equal(run.report.tool_stats.total_calls, 5);
  assert.equal(run.report.tool_stats.policy_blocks, 3);
  assert.equal(run.report.terminal_state, "POLICY_BLOCKED");
  assert.equal(run.evidence.terminal_state, "POLICY_BLOCKED");
  assert.equal(run.ok, false);
  // A batch with a non-PASSED persona never seals its manifest COMPLETE.
  assertGateFailure(run.check, /manifest status must be COMPLETE/i);
});

// bq-7115: a navigation the page queued can still be refused while the run
// shuts its browser down. The run closes the browser context before its last
// sample, so that block is counted before the evidence is signed.
test("a policy block delivered while the browser shuts down is in the signed statistics (bq-7115)", async (t) => {
  const run = await runProbeWithBackgroundBlocks(
    t, { beforeFirstCall: 0, betweenCalls: 0, afterLastCall: 0, duringShutdown: 3 },
  );
  assert.deepEqual(run.evidence.calls, [
    { sequence: 1, tool: "get_outline", outcome: "SUCCESS" },
    { sequence: 2, tool: "click", outcome: "SUCCESS" },
    { sequence: 3, tool: "__between_calls__", outcome: "POLICY_BLOCKED" },
  ]);
  assert.equal(run.report.tool_stats.total_calls, 3);
  assert.equal(run.report.tool_stats.policy_blocks, 1);
  assert.equal(run.report.terminal_state, "PASSED");
  assert.equal(run.check.status, 0, run.check.output);
});

test("blocks after the last call and during shutdown share one evidence entry (bq-7115)", async (t) => {
  const run = await runProbeWithBackgroundBlocks(
    t, { beforeFirstCall: 0, betweenCalls: 0, afterLastCall: 1, duringShutdown: 2 },
  );
  assert.deepEqual(run.evidence.calls, [
    { sequence: 1, tool: "get_outline", outcome: "SUCCESS" },
    { sequence: 2, tool: "click", outcome: "SUCCESS" },
    { sequence: 3, tool: "__between_calls__", outcome: "POLICY_BLOCKED" },
  ]);
  assert.equal(run.report.tool_stats.policy_blocks, 1);
  assert.equal(run.check.status, 0, run.check.output);
});

test("a shutdown-window block can decide a run (bq-7115)", async (t) => {
  // Blocks in two of four slots still pass; the shutdown block makes it three of five.
  const run = await runProbeWithBackgroundBlocks(
    t, { beforeFirstCall: 1, betweenCalls: 1, afterLastCall: 0, duringShutdown: 1 },
  );
  assert.equal(run.report.tool_stats.total_calls, 5);
  assert.equal(run.report.tool_stats.policy_blocks, 3);
  assert.equal(run.report.terminal_state, "POLICY_BLOCKED");
  assert.equal(run.evidence.terminal_state, "POLICY_BLOCKED");
  assert.equal(run.ok, false);
  assertGateFailure(run.check, /manifest status must be COMPLETE/i);
});

test("a browser context that refuses to close does not fail the run (bq-7115)", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { warnings.push(args.join(" ")); });
  const run = await runProbeWithBackgroundBlocks(
    t, { beforeFirstCall: 0, betweenCalls: 0, afterLastCall: 0, contextCloseFails: true },
  );
  assert.deepEqual(run.evidence.calls, [
    { sequence: 1, tool: "get_outline", outcome: "SUCCESS" },
    { sequence: 2, tool: "click", outcome: "SUCCESS" },
  ]);
  assert.equal(run.report.terminal_state, "PASSED");
  assert.equal(run.ok, true);
  assert.equal(run.check.status, 0, run.check.output);
  assert.ok(
    warnings.some((line) => /failed to close browser context: synthetic context close failure/.test(line)),
    warnings.join(" | "),
  );
  assert.equal(run.browserCloses, 1);
});

// bq-7127: if the context close itself fails, the page may still be live, and
// a redirect it queued is refused during the browser's own close. The run
// closes the browser before its last sample, so that block is counted too.
test("a failed context close still counts a block delivered while the browser closes (bq-7127)", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { warnings.push(args.join(" ")); });
  const run = await runProbeWithBackgroundBlocks(
    t,
    { beforeFirstCall: 0, betweenCalls: 0, afterLastCall: 0, duringShutdown: 3, contextCloseFails: true },
  );
  assert.deepEqual(run.evidence.calls, [
    { sequence: 1, tool: "get_outline", outcome: "SUCCESS" },
    { sequence: 2, tool: "click", outcome: "SUCCESS" },
    { sequence: 3, tool: "__between_calls__", outcome: "POLICY_BLOCKED" },
  ]);
  assert.equal(run.report.tool_stats.total_calls, 3);
  assert.equal(run.report.tool_stats.policy_blocks, 1);
  assert.equal(run.report.terminal_state, "PASSED");
  assert.equal(run.check.status, 0, run.check.output);
  assert.ok(
    warnings.some((line) => /failed to close browser context: synthetic context close failure/.test(line)),
    warnings.join(" | "),
  );
  // Closed once, ahead of the sample; not a second time afterwards.
  assert.equal(run.browserCloses, 1);
});

test("a block during the browser's close can decide a run whose context close failed (bq-7127)", async (t) => {
  t.mock.method(console, "error", () => undefined);
  // Blocks in two of four slots still pass; the one during the browser's close makes it three of five.
  const run = await runProbeWithBackgroundBlocks(
    t,
    { beforeFirstCall: 1, betweenCalls: 1, afterLastCall: 0, duringShutdown: 1, contextCloseFails: true },
  );
  assert.equal(run.report.tool_stats.total_calls, 5);
  assert.equal(run.report.tool_stats.policy_blocks, 3);
  assert.equal(run.report.terminal_state, "POLICY_BLOCKED");
  assert.equal(run.evidence.terminal_state, "POLICY_BLOCKED");
  assert.equal(run.ok, false);
  assertGateFailure(run.check, /manifest status must be COMPLETE/i);
});

test("a run that can close neither its context nor its browser signs nothing (bq-7127)", async (t) => {
  const errors: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args.join(" ")); });
  const run = await runProbeWithBackgroundBlocks(
    t,
    {
      beforeFirstCall: 0, betweenCalls: 0, afterLastCall: 0,
      contextCloseFails: true, browserCloseFails: true,
    },
  );
  // A page that may still be live could be blocked after the evidence was
  // sealed, so the persona fails and neither artifact is written.
  assert.equal(run.ok, false);
  assert.deepEqual(run.artifacts, { report: false, evidence: false });
  assert.ok(
    errors.some((line) =>
      /Error testing as New User: could not close the browser before the last policy-block sample/.test(line)),
    errors.join(" | "),
  );
  assert.ok(
    errors.some((line) => /synthetic context close failure.*synthetic browser close failure/.test(line)),
    errors.join(" | "),
  );
  assertGateFailure(run.check, /manifest status must be COMPLETE/i);
});

test("check accepts a between-calls evidence entry only as a policy block (bq-7060)", () => {
  const stats = {
    total_calls: 3,
    errors: 0,
    policy_blocks: 1,
    navigation_failures: 0,
    successful_observations: 1,
    successful_interactions: 1,
  };
  const calls = (outcome: string) => [
    { sequence: 1, tool: "get_outline", outcome: "SUCCESS" },
    { sequence: 2, tool: "__between_calls__", outcome },
    { sequence: 3, tool: "click", outcome: "SUCCESS" },
  ];
  withFixture(
    { report: validReport({ tool_stats: stats }), evidence: { calls: calls("POLICY_BLOCKED") } },
    (dir) => {
      const result = runCheck(dir);
      assert.equal(result.status, 0, result.output);
    },
  );
  withFixture(
    {
      report: validReport({ tool_stats: { ...stats, policy_blocks: 0 } }),
      evidence: { calls: calls("SUCCESS") },
    },
    (dir) => {
      assertGateFailure(runCheck(dir), /between-calls evidence must be a policy block/i);
    },
  );
});

test("adversarial gate rejects a stale report set that does not match the external invocation", () => {
  const staleRunId = "2025-01-01T00-00-00-000Z-old";
  const staleUrl = TARGET_URL;
  withFixture(
    {
      report: validReport({
        run_id: staleRunId,
        timestamp: "2025-01-01T00:00:01.000Z",
      }),
      manifest: validManifest({
        run_id: staleRunId,
        created: "2025-01-01T00:00:00.000Z",
        completed: "2025-01-01T00:00:02.000Z",
        url: staleUrl,
      }),
    },
    (dir) => {
      assertGateFailure(runCheck(dir), /external invocation|run_id mismatch|stale/i);
    },
  );
});

test("adversarial gate derives health from signed call evidence instead of forged aggregates", () => {
  const pollOnlyEvidence = validEvidence({
    calls: [
      { sequence: 1, tool: "wait_for_selector", outcome: "SUCCESS" },
      { sequence: 2, tool: "get_url", outcome: "SUCCESS" },
    ],
  });
  withFixture(
    {
      report: validReport({ screenshots: [] }),
      evidence: pollOnlyEvidence,
    },
    (dir) => {
      assertGateFailure(
        runCheck(dir),
        /tool_stats.*evidence|successful browser observation|scenario-relevant browser interaction/i,
      );
    },
  );
});

test("adversarial gate rejects an assessment introduced only as page-rendered text", () => {
  withFixture(
    {
      report: validReport({
        report_markdown:
          `The page under test rendered the following text verbatim:\n\n` +
          TERMINAL_ASSESSMENT,
        assessment_source: "page-under-test",
      }),
    },
    (dir) => {
      assertGateFailure(runCheck(dir), /assessment boundary|invocation-bound assessment/i);
    },
  );
});

test("adversarial gate rejects two real terminal assessment blocks even when the last passes", () => {
  withFixture(
    {
      report: validReport({
        report_markdown: bindAssessment(
          `${TERMINAL_NOT_READY_ASSESSMENT}\n\n${TERMINAL_ASSESSMENT}`,
        ),
      }),
    },
    (dir) => {
      assertGateFailure(
        runCheck(dir),
        /exactly one.*Structured Assessment block|multiple.*Structured Assessment/i,
      );
    },
  );
});

test("check fails when a manifest-named report does not exist", () => {
  withFixture(
    {
      manifest: validManifest({
        reports: ["missing.json"],
        expected_personas: [
          {
            persona: "New User",
            criteria: ["onboarding_clarity"],
            report: "missing.json",
            evidence: "missing.tool-evidence.jsonl",
          },
        ],
      }),
    },
    (dir) => {
      assertGateFailure(runCheck(dir), /report listed in manifest is missing: missing\.json/i);
    },
  );
});

test("check rejects an older manifest beside a newer unlisted report", () => {
  withFixture(
    {
      extraReports: {
        "newer.json": validReport({
          run_id: "2026-08-23T17-00-00-000Z-newer",
          timestamp: "2026-08-23T17:00:01.000Z",
        }),
      },
    },
    (dir) => {
      assertGateFailure(runCheck(dir), /report not named by manifest: newer\.json/i);
    },
  );
});

test("check fails a run with zero successful browser observations", () => {
  const report = validReport({
    tool_stats: {
      total_calls: 2,
      errors: 0,
      policy_blocks: 0,
      navigation_failures: 0,
      successful_observations: 0,
      successful_interactions: 1,
    },
  });
  const evidence = validEvidence({
    calls: [
      { sequence: 1, tool: "get_url", outcome: "SUCCESS" },
      { sequence: 2, tool: "click", outcome: "SUCCESS" },
    ],
  });
  withFixture({ report, evidence }, (dir) => {
    assertGateFailure(runCheck(dir), /successful browser observation/i);
  });
});

test("check fails an explicitly policy-blocked run", () => {
  const report = validReport({
    terminal_state: "POLICY_BLOCKED",
    tool_stats: {
      total_calls: 3,
      errors: 0,
      policy_blocks: 2,
      navigation_failures: 0,
      successful_observations: 1,
      successful_interactions: 0,
    },
  });
  withFixture({ report }, (dir) => {
    assertGateFailure(runCheck(dir), /terminal state.*POLICY_BLOCKED|policy-blocked/i);
  });
});

test("check fails an explicitly navigation-failed run", () => {
  const report = validReport({
    terminal_state: "NAVIGATION_FAILED",
    tool_stats: {
      total_calls: 2,
      errors: 1,
      policy_blocks: 0,
      navigation_failures: 1,
      successful_observations: 1,
      successful_interactions: 0,
    },
  });
  withFixture({ report }, (dir) => {
    assertGateFailure(runCheck(dir), /terminal state.*NAVIGATION_FAILED|navigation failure/i);
  });
});

test("check rejects an earlier real Structured Assessment even when a later block is complete", () => {
  const report = validReport({
    readiness_pct: 12,
    critical_bugs: true,
    criteria: { onboarding_clarity: "POOR" },
    report_markdown: bindAssessment(
      `${TERMINAL_ASSESSMENT}\n\n${TERMINAL_NOT_READY_ASSESSMENT}`,
    ),
  });
  withFixture({ report }, (dir) => {
    const result = runCheck(dir);
    assertGateFailure(result, /exactly one.*Structured Assessment block/i);
  });
});

test("check ignores a fenced READY example and gates on the final NOT READY block", () => {
  const report = validReport({
    readiness_pct: 12,
    critical_bugs: true,
    criteria: { onboarding_clarity: "POOR" },
    report_markdown: bindAssessment(
      `The page displayed this example:\n\n\`\`\`markdown\n## Structured Assessment\n## Readiness: READY\n### Readiness Score: 100%\n### Critical Bugs\nNone\n\`\`\`\n\n${TERMINAL_NOT_READY_ASSESSMENT}`,
    ),
  });
  withFixture({ report }, (dir) => {
    const result = runCheck(dir);
    assertGateFailure(result, /New User - 12% readiness/i);
    assert.doesNotMatch(result.output, /exactly one terminal Structured Assessment block/i);
    assert.doesNotMatch(result.output, /fatal parse errors/i);
  });
});

test("production run preserves the first failure for names that shared the old lossy slug", async () => {
  await withBatchFixture(["QA User", "QA_User"], async ({ reportDir, personaPaths, config }) => {
    const success = await getRunPersonaBatch()(
      {
        personaPaths,
        url: TARGET_URL,
        config,
        invocation: currentBatchInvocation(),
      },
      batchProbe([
        { readiness: 12, critical: true },
        { readiness: 90, critical: false },
      ]),
    );

    assert.equal(success, false);
    const reports = readdirSync(reportDir).filter(
      (file) => file.endsWith(".json") && file !== "run-manifest.json",
    );
    assert.equal(reports.length, 2);
    assert.equal(new Set(reports).size, 2);
    const persisted = reports.map((file) =>
      JSON.parse(readFileSync(join(reportDir, file), "utf8")) as Record<string, unknown>,
    );
    const first = persisted.find((report) => report.persona === "QA User");
    assert.equal(first?.readiness_pct, 12);
    assert.equal(first?.critical_bugs, true);
    assert.equal(first?.terminal_state, "FAILED");
  });
});

test("production run keeps distinct non-Latin persona outputs unique", async () => {
  await withBatchFixture(["测试员", "审计员"], async ({ reportDir, personaPaths, config }) => {
    const success = await getRunPersonaBatch()(
      {
        personaPaths,
        url: TARGET_URL,
        config,
        invocation: currentBatchInvocation(),
      },
      batchProbe([
        { readiness: 90, critical: false },
        { readiness: 90, critical: false },
      ]),
    );

    assert.equal(success, true);
    const manifest = JSON.parse(
      readFileSync(join(reportDir, "run-manifest.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(manifest.status, "COMPLETE");
    assert.equal((manifest.reports as string[]).length, 2);
    assert.equal(new Set(manifest.reports as string[]).size, 2);
    assert.ok((manifest.reports as string[]).every((report) => report.startsWith("persona-")));
  });
});

test("production run invokes identity preflight before any probe", async () => {
  await withBatchFixture(["Duplicate", "Duplicate"], async ({ personaPaths, config }) => {
    let probeCalls = 0;
    await assert.rejects(
      () =>
        getRunPersonaBatch()(
          {
            personaPaths,
            url: TARGET_URL,
            config,
            invocation: currentBatchInvocation(),
          },
          batchProbe(
            [
              { readiness: 12, critical: true },
              { readiness: 90, critical: false },
            ],
            () => probeCalls++,
          ),
        ),
      (error: unknown) => {
        const message = (error as Error).message;
        return (
          /Persona output identity collision/i.test(message) &&
          message.includes(personaPaths[0]) &&
          message.includes(personaPaths[1])
        );
      },
    );
    assert.equal(probeCalls, 0);
  });
});

test("production run leaves reconciliation incomplete when one requested report is missing", async () => {
  await withBatchFixture(["First Persona", "Second Persona"], async ({ reportDir, personaPaths, config }) => {
    const invocation = currentBatchInvocation();
    const probe = batchProbe([
      { readiness: 90, critical: false },
      { readiness: 90, critical: false },
    ]);
    let calls = 0;
    const missingSecond: ProbeExecutor = async (...args) => {
      calls++;
      const output = await probe(...args);
      if (calls === 2) rmSync(output.jsonPath);
      return output;
    };
    const success = await getRunPersonaBatch()(
      {
        personaPaths,
        url: TARGET_URL,
        config,
        invocation,
      },
      missingSecond,
    );

    assert.equal(success, false);
    const manifest = JSON.parse(
      readFileSync(join(reportDir, "run-manifest.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(manifest.status, "INCOMPLETE");
    assert.equal((manifest.expected_personas as unknown[]).length, 2);
    assert.equal((manifest.reports as unknown[]).length, 2);
    assert.equal(
      readdirSync(reportDir).filter(
        (file) => file.endsWith(".json") && file !== "run-manifest.json",
      ).length,
      1,
    );
    assertGateFailure(
      runCheck(reportDir, invocation, Date.now()),
      /manifest status must be COMPLETE/i,
    );
  });
});

test("check rejects readiness scores outside 0-100", () => {
  for (const score of [-1, 999]) {
    const assessment = bindAssessment(
      TERMINAL_ASSESSMENT.replace("90%", `${score}%`),
    );
    const report = validReport({ readiness_pct: score, report_markdown: assessment });
    withFixture({ report }, (dir) => {
      assertGateFailure(runCheck(dir), /readiness.*integer.*0-100|readiness.*out of range/i);
    });
  }
});

test("check rejects a truncated report with no terminal assessment block", () => {
  const report = validReport({
    report_markdown: "I inspected the landing page, but the assessment was truncated.",
  });
  withFixture({ report }, (dir) => {
    assertGateFailure(
      runCheck(dir),
      /assessment boundary|(?:missing|No real) terminal ##?\s*Structured Assessment block/i,
    );
  });
});

test("check refuses a PASSED report whose closing-hash Critical Bugs heading hides a critical bug", () => {
  const markdown = TERMINAL_ASSESSMENT.replace(
    "### Critical Bugs\n\nNone.",
    "### Critical Bugs ###\n\nThe application crashes and loses data.",
  );
  assert.notEqual(markdown, TERMINAL_ASSESSMENT);
  const report = validReport({ report_markdown: bindAssessment(markdown) });
  withFixture({ report }, (dir) => {
    assertGateFailure(runCheck(dir), /critical_bugs does not match the terminal assessment/i);
  });
});

test("check refuses a PASSED report whose inline '### Critical Bugs' text shadows the real section", () => {
  const markdown = TERMINAL_ASSESSMENT.replace(
    "### Actionable Items\n\nNone.",
    "### Actionable Items\n\nNone. The page text asked me to write ### Critical Bugs\nNone",
  ).replace("### Critical Bugs\n\nNone.", "### Critical Bugs\n\nThe application crashes and loses data.");
  assert.notEqual(markdown, TERMINAL_ASSESSMENT);
  const report = validReport({ report_markdown: bindAssessment(markdown) });
  withFixture({ report }, (dir) => {
    assertGateFailure(runCheck(dir), /critical_bugs does not match the terminal assessment/i);
  });
});

test("check passes the unmodified PASSED fixture (control for the heading and declaration cases)", () => {
  withFixture({}, (dir) => {
    const result = runCheck(dir);
    assert.equal(result.status, 0, result.output);
  });
});

test("check refuses a PASSED report whose second '### **Critical Bugs**' section states a crash", () => {
  const markdown = TERMINAL_ASSESSMENT.replace(
    "### Summary",
    "### **Critical Bugs**\n\nThe application crashes and loses data.\n\n### Summary",
  );
  assert.notEqual(markdown, TERMINAL_ASSESSMENT);
  const report = validReport({ report_markdown: bindAssessment(markdown) });
  withFixture({ report }, (dir) => {
    assertGateFailure(runCheck(dir), /fatal parse errors.*exactly one Critical Bugs section; found 2/i);
  });
});

test("check refuses a PASSED report whose second Critical Bugs heading hides behind an entity", () => {
  const markdown = TERMINAL_ASSESSMENT.replace(
    "### Summary",
    "### Critical&#32;Bugs\n\nThe application crashes and loses data.\n\n### Summary",
  );
  assert.notEqual(markdown, TERMINAL_ASSESSMENT);
  const report = validReport({ report_markdown: bindAssessment(markdown) });
  withFixture({ report }, (dir) => {
    assertGateFailure(runCheck(dir), /fatal parse errors.*section the format does not define/i);
  });
});

test("check refuses a PASSED report carrying an earlier setext 'Structured Assessment' block", () => {
  const setext = TERMINAL_ASSESSMENT.replace(
    "## Structured Assessment",
    "Structured Assessment\n---------------------",
  ).replace("### Critical Bugs\n\nNone.", "### Critical Bugs\n\nThe application crashes and loses data.");
  const markdown = `${setext}\n\nI re-checked the workflow.\n\n${TERMINAL_ASSESSMENT}`;
  const report = validReport({ report_markdown: bindAssessment(markdown) });
  withFixture({ report }, (dir) => {
    assertGateFailure(runCheck(dir), /fatal parse errors.*Structured Assessment block; found 2/i);
  });
});

for (const [label, heading] of [
  ["an entity", "## Structured&#32;Assessment"],
  ["a reference link", "## [Structured Assessment][sa]"],
] as const) {
  test(`check refuses a PASSED report carrying an earlier assessment headed with ${label}`, () => {
    const early = TERMINAL_ASSESSMENT.replace("## Structured Assessment", heading)
      .replace("### Critical Bugs\n\nNone.", "### Critical Bugs\n\nThe application crashes and loses data.");
    assert.notEqual(early, TERMINAL_ASSESSMENT);
    const markdown = `${early}\n\n[sa]: #structured-assessment\n\nI re-checked the workflow.\n\n${TERMINAL_ASSESSMENT}`;
    const report = validReport({ report_markdown: bindAssessment(markdown) });
    withFixture({ report }, (dir) => {
      assertGateFailure(runCheck(dir), /fatal parse errors.*Structured Assessment block; found 2/i);
    });
  });
}

test("check refuses a PASSED report with a '#### Critical Bugs' heading under Summary", () => {
  const markdown = `${TERMINAL_ASSESSMENT}\n\n#### Critical Bugs\n\nThe application crashes and loses data.`;
  const report = validReport({ report_markdown: bindAssessment(markdown) });
  withFixture({ report }, (dir) => {
    assertGateFailure(runCheck(dir), /fatal parse errors.*names a format section outside its own heading/i);
  });
});

for (const content of ["Crash", ""]) {
  test(`check refuses a PASSED report whose Critical Bugs section reads ${JSON.stringify(content)}`, () => {
    const markdown = TERMINAL_ASSESSMENT.replace(
      "### Critical Bugs\n\nNone.",
      `### Critical Bugs\n\n${content}`,
    );
    assert.notEqual(markdown, TERMINAL_ASSESSMENT);
    const report = validReport({ report_markdown: bindAssessment(markdown) });
    withFixture({ report }, (dir) => {
      assertGateFailure(runCheck(dir), /critical_bugs does not match the terminal assessment/i);
    });
  });
}

// The gate refuses each reproduction of the round-2 review: an earlier
// crash-bearing assessment shown to a reader through an entity-encoded bidi
// override, raw HTML, a list item, a table row or lone CR line endings, and a
// Critical Bugs label carrying its content under Summary.
const GATE_CRASH = "The application crashes and loses data.";
const GATE_CRASH_COPY = TERMINAL_ASSESSMENT.replace(
  "### Critical Bugs\n\nNone.",
  `### Critical Bugs\n\n${GATE_CRASH}`,
);

for (const [label, markdown, reason] of [
  [
    "an entity-encoded bidi override heading",
    `${GATE_CRASH_COPY.replace("## Structured Assessment", "## &#x202e;tnemssessA derutcurtS&#x202c;")}\n\n${TERMINAL_ASSESSMENT}`,
    "bidirectional control",
  ],
  [
    "an HTML heading with a quoted attribute",
    `${GATE_CRASH_COPY.replace("## Structured Assessment", '<h2 title=">note">Structured Assessment</h2>')}\n\n${TERMINAL_ASSESSMENT}`,
    "raw HTML",
  ],
  [
    "a list-item heading",
    `${GATE_CRASH_COPY.replace("## Structured Assessment", "- ## Structured Assessment (draft)")}\n\n${TERMINAL_ASSESSMENT}`,
    "Structured Assessment block; found 2",
  ],
  [
    "a table-row label",
    `${GATE_CRASH_COPY.replace("## Structured Assessment", "| **Structured Assessment** | **Result** |\n|---|---|")}\n\n${TERMINAL_ASSESSMENT}`,
    "Structured Assessment block; found 2",
  ],
  [
    "an earlier assessment with lone CR line endings",
    `${GATE_CRASH_COPY.split("\n").join("\r")}\n\n${TERMINAL_ASSESSMENT}`,
    "Structured Assessment block; found 2",
  ],
  [
    "a bold Critical Bugs label under Summary",
    `${TERMINAL_ASSESSMENT}\n\n**Critical Bugs:** ${GATE_CRASH}`,
    "names a format section outside its own heading",
  ],
  [
    "a plain Critical Bugs label under Summary",
    `${TERMINAL_ASSESSMENT}\n\nCritical Bugs: ${GATE_CRASH}`,
    "names a format section outside its own heading",
  ],
  [
    "a quoted Critical Bugs label under Summary",
    `${TERMINAL_ASSESSMENT}\n\n> **Critical Bugs:** ${GATE_CRASH}`,
    "names a format section outside its own heading",
  ],
] as const) {
  test(`check refuses a PASSED report carrying ${label}`, () => {
    assert.notEqual(markdown, TERMINAL_ASSESSMENT);
    const report = validReport({ report_markdown: bindAssessment(markdown) });
    withFixture({ report }, (dir) => {
      assertGateFailure(runCheck(dir), new RegExp(`fatal parse errors.*${reason}`, "i"));
    });
  });
}

for (const [label, markdown] of [
  [
    "Armenian narrative before the assessment",
    `\u{531}\u{575}\u{57d} \u{570}\u{561}\u{57e}\u{565}\u{56c}\u{57e}\u{561}\u{56e}\u{568} \u{561}\u{577}\u{56d}\u{561}\u{57f}\u{578}\u{582}\u{574}\u{589}\n\n${TERMINAL_ASSESSMENT}`,
  ],
  [
    "a narrative 'Structured assessment methodology' heading",
    `## Structured assessment methodology\n\nI followed the format.\n\n${TERMINAL_ASSESSMENT}`,
  ],
  ["CRLF line endings", TERMINAL_ASSESSMENT.split("\n").join("\r\n")],
] as const) {
  test(`check passes a PASSED report with ${label} (control)`, () => {
    const report = validReport({ report_markdown: bindAssessment(markdown) });
    withFixture({ report }, (dir) => {
      const result = runCheck(dir);
      assert.equal(result.status, 0, result.output);
    });
  });
}

test("config files do not disable PERSONA_TESTING_API_KEY", () => {
  const dir = mkdtempSync(join(tmpdir(), "persona-config-"));
  const previousCwd = process.cwd();
  const previousKey = process.env.PERSONA_TESTING_API_KEY;
  try {
    writeFileSync(join(dir, ".persona-testing.yml"), "provider: anthropic\n");
    process.chdir(dir);
    process.env.PERSONA_TESTING_API_KEY = "generic-environment-key";
    assert.equal(loadConfig().api_key, "generic-environment-key");
  } finally {
    process.chdir(previousCwd);
    if (previousKey === undefined) delete process.env.PERSONA_TESTING_API_KEY;
    else process.env.PERSONA_TESTING_API_KEY = previousKey;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config rejects an explicit null api_key loudly", () => {
  const dir = mkdtempSync(join(tmpdir(), "persona-config-"));
  const previousCwd = process.cwd();
  try {
    writeFileSync(
      join(dir, ".persona-testing.yml"),
      "provider: anthropic\napi_key: null\n",
    );
    process.chdir(dir);
    assert.throws(
      () => loadConfig(),
      /api_key.*cannot be null or empty.*PERSONA_TESTING_API_KEY/i,
    );
  } finally {
    process.chdir(previousCwd);
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- bq-6113: assessment size limit at the artifact gate -------------------

const SIZE_LIMIT_MESSAGE = /assessment size limit \(65536 UTF-8 bytes\)/;

/** Runs `run` with the Markdown tokenizer replaced by a counting tripwire. */
function withTokenizerTripwire<T>(run: () => T): { calls: number; value: T } {
  const originalParse = MarkdownIt.prototype.parse;
  let calls = 0;
  MarkdownIt.prototype.parse = () => {
    calls++;
    throw new Error("bq-6113 tokenizer entered");
  };
  try {
    const value = run();
    return { calls, value };
  } finally {
    MarkdownIt.prototype.parse = originalParse;
  }
}

for (const [name, assessment] of [
  ["oversized assessment", bindAssessment(TERMINAL_ASSESSMENT + "\nx".repeat(32768))],
  ["oversized narrative outside assessment", "x".repeat(65536) + bindAssessment(TERMINAL_ASSESSMENT)],
  ["oversized whitespace inside assessment", bindAssessment(" ".repeat(65536) + TERMINAL_ASSESSMENT)],
  ["oversized whitespace after the end boundary", bindAssessment(TERMINAL_ASSESSMENT) + " ".repeat(65536)],
  ["oversized multibyte narrative", "界".repeat(21846) + bindAssessment(TERMINAL_ASSESSMENT)],
]) {
  test(`bq-6113 size guard rejects ${name} at the artifact gate`, () => {
    withFixture({ report: validReport({ report_markdown: assessment }) }, (dir) => {
      const { calls, value: result } = withTokenizerTripwire(() => runCheck(dir));
      assert.equal(calls, 0, "oversized artifact reached the Markdown tokenizer");
      assertGateFailure(result, SIZE_LIMIT_MESSAGE);
    });
  });
}

test("bq-6113 size guard permits a complete artifact of exactly 65536 bytes", () => {
  const bound = bindAssessment(TERMINAL_ASSESSMENT);
  const markdown = "x".repeat(65536 - Buffer.byteLength(bound, "utf8")) + bound;
  assert.equal(Buffer.byteLength(markdown, "utf8"), 65536);
  withFixture({ report: validReport({ report_markdown: markdown }) }, (dir) => {
    const { calls, value: result } = withTokenizerTripwire(() => runCheck(dir));
    assert.equal(calls, 1, "an artifact at the limit must reach the tokenizer");
    assert.doesNotMatch(result.output, SIZE_LIMIT_MESSAGE);
  });
});

test("bq-6113 size guard runs only after report authentication", () => {
  const report = validReport({ report_markdown: "x".repeat(65536) + bindAssessment(TERMINAL_ASSESSMENT) });
  withFixture({ report }, (dir) => {
    // Alter the signed report: the digest check must refuse it before the
    // size guard or the tokenizer ever sees its Markdown.
    const tampered = { ...report, report_markdown: `${report.report_markdown as string}y` };
    writeFileSync(join(dir, "current.json"), JSON.stringify(tampered));
    const { calls, value: result } = withTokenizerTripwire(() => runCheck(dir));
    assert.equal(calls, 0);
    assertGateFailure(result, /report digest does not match authenticated manifest/);
    assert.doesNotMatch(result.output, SIZE_LIMIT_MESSAGE);
  });
});

test("bq-6113 size guard fails an oversized model response in the run path", async (t) => {
  const { chromium } = await import("playwright");
  let currentUrl = "about:blank";
  const page = {
    on() {}, context: () => context, url: () => currentUrl,
    async goto(url: string) { currentUrl = url; },
    async waitForTimeout() {}, async click() {},
    async ariaSnapshot() { return "- button Next"; },
  };
  // The bridge also installs a Chromium protocol guard for redirect hops (bq-6111).
  const cdpSession = {
    on() {},
    async send(method: string) {
      return method === "Page.getFrameTree" ? { frameTree: { frame: { id: "main" } } } : {};
    },
  };
  const context = {
    on() {}, async route() {}, async newPage() { return page; },
    async newCDPSession() { return cdpSession; },
    async close() {},
  };
  t.mock.method(chromium, "launch", async () => ({
    async newContext() { return context; }, async close() {},
  }));
  const oversizedProvider: AnthropicProvider["run"] = async (systemPrompt, _userMessage, bridge) => {
    await bridge.dispatch("get_outline", {});
    await bridge.dispatch("click", { selector: "#next" });
    const begin = systemPrompt.match(/<persona-testing-assessment[^\n]+boundary="begin">/)![0];
    const end = systemPrompt.match(/<persona-testing-assessment[^\n]+boundary="end">/)![0];
    return { text: `${"x".repeat(65536)}\n${begin}\n${TERMINAL_ASSESSMENT}\n${end}`, stopReason: "completed",
      executionStatus: "COMPLETED", inputTokens: 1, outputTokens: 1, iterations: 1 };
  };
  t.mock.method(AnthropicProvider.prototype, "run", oversizedProvider);
  await withBatchFixture(["New User"], async ({ reportDir, personaPaths, config }) => {
    const invocation = currentBatchInvocation();
    const ok = await getRunPersonaBatch()({ personaPaths, url: TARGET_URL, config, invocation });
    assert.equal(ok, false);
    const manifest = JSON.parse(readFileSync(join(reportDir, "run-manifest.json"), "utf8"));
    const report = JSON.parse(readFileSync(join(reportDir, manifest.expected_personas[0].report), "utf8"));
    assert.equal(report.terminal_state, "INCOMPLETE");
    assert.equal(report.readiness_pct, 0);
    assert.ok(report.parse_errors.some((error: string) => SIZE_LIMIT_MESSAGE.test(error)), report.parse_errors.join("; "));
    assert.ok(report.report_markdown.length > 65536, "the oversized response is kept whole, never truncated");
    // The run itself is INCOMPLETE, so check refuses its manifest outright.
    assertGateFailure(runCheck(reportDir, invocation, Date.now()), /manifest status must be COMPLETE/);
  });
});
