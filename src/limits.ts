/**
 * Size limits that must move together (bq-6113). Kept in a dependency-free
 * module so `src/parser.ts` can share them without importing the provider
 * SDKs through `src/loop.ts`.
 *
 * A gate report's `report_markdown` is the text of ONE completed model
 * response (`src/loop.ts`), and each normal response is capped at
 * NORMAL_RESPONSE_MAX_TOKENS output tokens. The assessment byte cap is derived
 * from that ceiling, so raising the token ceiling raises the cap with it
 * instead of leaving legitimate longer reports to fail closed.
 *
 * ASSESSMENT_BYTES_PER_TOKEN is a sizing average for English Markdown, NOT an
 * upper bound: one token can encode far more than 4 UTF-8 bytes (long runs of
 * spaces or dashes, CJK text). A completed response that uses the whole token
 * ceiling at more than 4 bytes per token is refused by the cap. See
 * SECURITY.md, "Assessment input size".
 */

/** Output-token ceiling of one normal model response (used by src/loop.ts). */
export const NORMAL_RESPONSE_MAX_TOKENS = 16_384;

/** Sizing ratio between the token ceiling and the byte cap; never lower it. */
export const ASSESSMENT_BYTES_PER_TOKEN = 4;

/**
 * Largest assessment, in UTF-8 bytes, handed to the Markdown parser
 * (16,384 tokens x 4 bytes = 65,536 bytes). Larger input is refused before
 * tokenization, never truncated.
 */
export const MAX_ASSESSMENT_BYTES = NORMAL_RESPONSE_MAX_TOKENS * ASSESSMENT_BYTES_PER_TOKEN;
