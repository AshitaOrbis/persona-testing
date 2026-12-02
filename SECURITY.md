# Security Model

persona-testing drives an AI agent with browser tools against a target web
application. That architecture has an irreducible property you should
understand before running it: **everything the agent reads on the tested page
becomes input to the model that controls the browser.** This document
describes what the tool enforces in code, what it merely mitigates, and what
remains inherent to the design.

## Enforced in code (not just in the prompt)

| Control | Where | What it does |
|---------|-------|--------------|
| Origin-restricted navigation | `src/policy.ts`, `src/tools.ts` | Model-requested navigation is only allowed to the target URL's origin (plus origins explicitly allowlisted via `--allow-origin` / `allowed_origins`). `file:`, `data:`, `javascript:`, `ftp:`, and all cross-origin URLs are refused. |
| HTTP redirect-hop checks | `src/tools.ts` | Playwright context routing sees only the first request of a navigation, so the Chromium bridge also pauses every main-frame document request through a DevTools protocol session (`Fetch.requestPaused`), including each intermediate HTTP redirect hop, and checks its destination before Chromium may send it; a forbidden hop is failed and counted as a policy block. If that guard cannot be installed, the bridge never navigates. If an allow/block answer is rejected because Chromium had already dropped the request (`Invalid InterceptionId`, e.g. a newer navigation superseded it), that is benign: the request is gone and cannot reach any destination, so the page stays open (an already-gone forbidden hop is still counted as a block). Any other rejection, such as a closed or detached protocol session, is treated as lost interception: the violation is recorded, the page is closed, and later tool calls are refused. Subresource requests and iframe documents keep their existing scope. Run `npm run test:browser` for the real Chromium two-origin regression suite in addition to `npm test`. |
| Cross-origin escape recovery | `src/tools.ts` | The page origin is re-checked before **every** tool call (covering clicks, key presses, redirects, and page-initiated escapes like `<meta refresh>` or timed `location` changes). If the page left the allowed origins, the bridge navigates back, reports the violation to the model, and counts it in run stats — read-only tools never observe a foreign page. Redirects never widen the allowlist: the initial navigation may land only on the target's own origin, an origin given with `--allow-origin` / `allowed_origins`, or — for a public `http://` target on the default port — the same host over `https://`. Any other landing (an apex→www redirect, for example) fails the run as a navigation failure; allow that origin explicitly if it is intended. |
| Private-origin allowlist refusal | `src/policy.ts` | `--allow-origin` refuses localhost/loopback/RFC1918/link-local/metadata addresses (the target URL itself may be localhost for local testing). |
| URL redaction | `src/policy.ts` | Credentials, query strings, and fragments are stripped from every URL that enters the model prompt, tool results, reports, or logs. The full URL is used only for the programmatic initial navigation. **URL paths are NOT redacted** — do not point the tool at path-embedded secrets (magic links, `/reset/<token>` URLs). |
| No credential echo | `src/tools.ts` | Successful `type` calls report the character count instead of the supplied text. Failed calls return only a structured action and allowlisted error class; raw Playwright messages and call logs are discarded so they cannot echo the typed value into the transcript or reports. |
| Tool input validation | `src/tools.ts` | Required string inputs are checked. Selector waits default to 15 s; supplied timeouts must be positive safe integers and are capped at 30 s and the remaining run deadline. Zero, negative, fractional, non-finite, null, and non-numeric values are rejected. |
| Tool result size cap | `src/tools.ts` | Every tool result is truncated to 20,000 characters before reaching the model (defeats accessibility-tree token bombs). |
| Run budgets | `src/loop.ts`, `src/tools.ts` | Before every model request, verifies the remaining AI-loop deadline and conservative input/output allowance, caps `max_tokens`, and aborts at `min(request_timeout, remaining_deadline)`. Browser dispatch shares the absolute run deadline, including boundary setup and recovery. Expiry closes the run's page to cancel pending browser work; later calls on that bridge are refused. Deadline, token, or iteration exhaustion makes the run terminal and issues no wrap-up request. The deadline begins immediately before the first provider request; browser launch/initial navigation are outside this particular timer. |
| Runtime schema validation | `src/validate.ts` | Persona and config YAML reject unknown keys, wrong types, empty required nested strings, and unsupported browser selection before any model request. Gate-capable personas require substantive instructions, a scenario, and an evaluation criterion. |
| Bounded CI gates | `src/parser.ts`, `src/index.ts` | Readiness scores outside 0–100 are rejected; only a `PASSED` terminal state can satisfy `check`. `BUDGET_EXHAUSTED`, `INCOMPLETE`, policy-blocked, and navigation-failed runs fail regardless of model score. `--min-readiness` must be an integer 0–100; unknown commands/flags are hard errors. |
| Assessment input size | `src/limits.ts`, `src/parser.ts`, `src/index.ts` | Assessment inputs above 65,536 UTF-8 bytes return a fatal parse error before Markdown tokenization. Run and `check` apply this limit to the complete `report_markdown`, including narrative and boundary markers, before extraction or trimming; in `check` it runs after the artifact digests are verified. Oversized inputs fail the gate; they are never truncated into passing reports. The cap is derived from the 16,384-token response ceiling at 4 bytes per token, so the two move together; 4 bytes per token is a sizing average, not a bound, and a completed response that fills the token ceiling more densely (code, long dash or space runs, CJK text) is refused. This bounds parser input, not JSON file loading or total process memory. |
| Run artifacts | `src/index.ts` | HMAC-authenticated manifests bind the invocation, complete expected-persona roster, criteria, completion status, and canonical JSON digests of gate reports and evidence. Version-2 evidence binds its report digest and terminal outcome as well as tool calls. `check` verifies these before reparsing assessment Markdown; unsigned legacy artifacts fail closed. Keep the external invocation nonce protected from artifact editors. Human-readable Markdown files and screenshot bytes are outside these bindings. |
| Tool-health gating | `src/index.ts` | A run where most tool calls failed is reported INCONCLUSIVE by `check` and fails the gate, regardless of the model's prose. |

## Mitigated, but not eliminated

**Prompt injection from the tested page.** Page text cannot make the agent
leave the target origin, read local files, or blow the budget — those are
enforced in code. But page text CAN still influence what the model *writes*:
a hostile page can try to talk the agent into a rosier (or harsher)
assessment, fabricated findings, or a malformed report. The out-of-range
score rejection and structured parsing reduce the blast radius, yet the
report content itself is model output influenced by page content. **Treat
reports from untrusted or compromised targets as untrusted.** Do not use
this tool as a security gate against adversarial sites; it is a UX evaluation
tool for sites you trust.

**Same-origin exfiltration.** The agent can type into forms and click buttons
on the target origin. A compromised target page could, in principle, get data
the agent has observed (page content from the same site) submitted back to
itself. Since everything the agent knows about the app came from the app,
the exposure is limited — but persona context (which you author) is also in
the model's context and could be coaxed into a form field. Don't put secrets
in persona files.

**Subresource requests.** The origin policy governs page navigation, not the
target page's own network activity (its scripts, images, XHR). A tested page
can always phone home to third parties — that is the tested app's behavior,
not the agent's.

## Trust assumptions

| Input | Trust level | Notes |
|-------|------------|-------|
| `--url` target | Trusted | The operator chooses what to test. Test only sites you trust or control. |
| Persona YAML | Trusted | Persona text is wrapped in data delimiters and schema-validated, but it is still prompt text. **In CI, load personas only from trusted branches/pinned paths** — a malicious persona file can skew results and waste budget (it cannot widen navigation or read local files). |
| Page content | Untrusted | Enforced controls above apply. Report content is still influenced by it. |
| Model output | Untrusted | Parsed with bounds checks; never executed; tool calls validated and policy-checked. |

## Secrets

- Prefer `PERSONA_TESTING_API_KEY` (or the provider-specific environment
  variable). It takes precedence over a file value. The active local config
  files, `.persona-testing.yml` and `.persona-testing.yaml`, can technically
  contain `api_key`. This repository ignores both active names plus
  dotted/undotted equivalents and `.local` variants. npm consumers must add
  the same protections to their own repositories. Never commit
  credential-bearing config.
- API keys are never written to reports or sent anywhere except the chosen AI
  provider.
- URLs containing credentials/tokens (`https://user:pass@…`, `?token=…`) are
  redacted everywhere except the actual browser navigation.
- Anything visible **on pages** the agent visits (including secrets the app
  itself displays) can end up in model context, screenshots, and reports.
  Point this tool at staging environments with non-production data.

## CI/CD usage

- Run `persona-testing run` and `persona-testing check` in a job **without**
  publishing credentials or cloud OIDC privileges.
- Pin the personas directory to a trusted ref; do not run persona files from
  untrusted pull requests.
- The npm publish workflow separates an unprivileged build job from the
  OIDC-privileged publish job. The privileged job uses an exact Node release
  with its bundled npm, verifies both versions locally, and then publishes the
  prebuilt tarball; it does not install registry tooling or dependencies.

## Reporting a vulnerability

Open a GitHub issue (or a private security advisory on the repository) at
https://github.com/AshitaOrbis/persona-testing.
