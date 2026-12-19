/**
 * A valid setup: subscription locally, secrets on CI, and a step override for review on CI.
 * `or-review` runs Claude Code through OpenRouter; `cx-review` names `codex`, a provider with a
 * known command and no launch adapter.
 */
export const MAIN_SETUP = `version: 1
profiles:
  opus-sub:  { provider: claude, model: claude-opus-5-5, effort: high, account: subscription }
  opus-api:  { provider: claude, model: claude-opus-5-5, effort: high, account: secret:ANTHROPIC_API_KEY }
  or-review: { provider: openrouter, model: anthropic/claude-haiku-5.5, account: secret:OPENROUTER_API_KEY }
  cx-review: { provider: codex, model: some-model, account: secret:OPENAI_API_KEY }
allowed: { local: [opus-sub], ci: [opus-api, or-review, cx-review] }
default: { local: opus-sub, ci: opus-api }
steps:
  review: { ci: or-review }
`;

/** MAIN_SETUP with `or-review` as the default on CI. */
export const OPENROUTER_ON_CI = MAIN_SETUP.replace(
  "ci: opus-api }",
  "ci: or-review }",
);

/** An `openrouter` profile with a subscription account, the default in both places. */
export const OPENROUTER_SUBSCRIPTION = MAIN_SETUP.replace(
  `allowed: { local: [opus-sub], ci: [opus-api, or-review, cx-review] }
default: { local: opus-sub, ci: opus-api }`,
  `  or-sub:    { provider: openrouter, model: anthropic/claude-haiku-5.5, account: subscription }
allowed: { local: [or-sub], ci: [or-sub, or-review] }
default: { local: or-sub, ci: or-sub }`,
);

/** The setup with `tracker.allowed` listing the names given, written as YAML strings. */
export function allowing(setup: string, names: readonly string[]): string {
  return `${setup}tracker:\n  allowed: [${names.map((name) => JSON.stringify(name)).join(", ")}]\n`;
}
