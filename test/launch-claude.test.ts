import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { accountFailure } from "../src/check.ts";
import { defaultLaunchers } from "../src/launch/adapters.ts";
import {
  ANTHROPIC_ROUTE,
  agentEnv,
  ClaudeLauncher,
  type ClaudeRoute,
  claudeArgs,
  commandRefusal,
  OPENROUTER_BASE_URL,
  OPENROUTER_ROUTE,
  OPENROUTER_SUBSCRIPTION_REFUSAL,
  PASSED_THROUGH,
  PASSED_THROUGH_PREFIXES,
  parseResult,
} from "../src/launch/claude.ts";
import type { LaunchRequest } from "../src/launch/contract.ts";
import type { Account, Profile } from "../src/setup.ts";
import {
  attemptTools,
  STEP_NAMES,
  STEP_RULES,
  STEPS,
  stepRules,
} from "../src/steps.ts";
import { standInAgent } from "./helpers/standin-agent.ts";

const ROUTES = [
  ["claude", ANTHROPIC_ROUTE],
  ["openrouter", OPENROUTER_ROUTE],
] as const;

const scratch = mkdtempSync(join(tmpdir(), "winch-launch-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

describe("Claude Code launch adapter", () => {
  it("reads usage and cost from the JSON result and keeps what is missing null", () => {
    assert.deepEqual(
      parseResult(
        `${JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          total_cost_usd: 0.5,
          usage: {
            input_tokens: 3,
            output_tokens: 4,
            cache_read_input_tokens: 5,
            cache_creation_input_tokens: 6,
          },
        })}\n`,
      ),
      {
        error: null,
        tokens: { input: 3, output: 4, cacheRead: 5, cacheWrite: 6 },
        costUsd: 0.5,
      },
    );
    assert.deepEqual(
      parseResult(
        JSON.stringify({
          is_error: true,
          subtype: "error_max_turns",
          usage: { output_tokens: -1 },
          total_cost_usd: "1",
        }),
      ),
      {
        error: "error_max_turns",
        tokens: {
          input: null,
          output: null,
          cacheRead: null,
          cacheWrite: null,
        },
        costUsd: null,
      },
    );
    assert.deepEqual(parseResult("not json"), {
      error: null,
      tokens: null,
      costUsd: null,
    });
  });

  it("reads an account's variable only as one the environment holds, never an inherited name (review of #19, finding 1)", () => {
    for (const name of [
      "toString",
      "constructor",
      "hasOwnProperty",
      "valueOf",
      "__proto__",
    ]) {
      for (const env of [{}, process.env]) {
        for (const [, route] of ROUTES) {
          assert.throws(
            () => agentEnv(env, { kind: "secret", name }, {}, route),
            new RegExp(
              `the environment variable ${name} is not set or is empty`,
            ),
          );
        }
      }
    }
  });

  it("never hands the agent winch's own GitHub token as an account's secret (#17)", () => {
    const env = { GITHUB_TOKEN: "tracker-token", GH_TOKEN: "tracker-token" };
    for (const name of ["GITHUB_TOKEN", "GH_TOKEN", "gh_token"]) {
      for (const [, route] of ROUTES) {
        assert.throws(
          () => agentEnv(env, { kind: "secret", name }, {}, route),
          new RegExp(`${name} holds winch's own GitHub token`),
        );
      }
      assert.equal(
        accountFailure("claude", { kind: "secret", name }, "ci", env, "linux"),
        `${name} holds winch's own GitHub token; an agent never gets it`,
      );
    }
  });

  it("passes only the allowed variables, and the account's secret under Claude's name", () => {
    const env = {
      PATH: "/bin",
      HOME: "/home/a",
      LC_ALL: "C",
      GITHUB_TOKEN: "t",
      GH_TOKEN: "t",
      SSH_AUTH_SOCK: "/s",
      ANTHROPIC_API_KEY: "subscription-must-not-see-this",
      TEAM_CLAUDE_KEY: "k",
      CLAUDE_CODE_OAUTH_TOKEN: "o",
    };
    const vars = { WINCH_STEP: "plan" };
    assert.deepEqual(
      agentEnv(env, { kind: "subscription" }, vars, ANTHROPIC_ROUTE),
      {
        PATH: "/bin",
        HOME: "/home/a",
        LC_ALL: "C",
        WINCH_STEP: "plan",
      },
    );
    assert.deepEqual(
      agentEnv(
        env,
        { kind: "secret", name: "TEAM_CLAUDE_KEY" },
        vars,
        ANTHROPIC_ROUTE,
      ).ANTHROPIC_API_KEY,
      "k",
    );
    const oauth = agentEnv(
      env,
      { kind: "secret", name: "CLAUDE_CODE_OAUTH_TOKEN" },
      vars,
      ANTHROPIC_ROUTE,
    );
    assert.equal(oauth.CLAUDE_CODE_OAUTH_TOKEN, "o");
    assert.equal(oauth.ANTHROPIC_API_KEY, undefined);
    assert.throws(
      () =>
        agentEnv(
          { PATH: "/bin" },
          { kind: "secret", name: "MISSING_KEY" },
          vars,
          ANTHROPIC_ROUTE,
        ),
      /MISSING_KEY is not set or is empty/,
    );
  });
});

/** What Claude Code reads to choose where requests go and which credential they carry. */
const ROUTING_VARIABLES = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_BETAS",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  "CLAUDE_CODE_API_KEY_HELPER_TTL_MS",
  "CLAUDE_CODE_CLIENT_CERT",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_PROFILE",
  "AWS_REGION",
  "CLOUD_ML_REGION",
  "GOOGLE_APPLICATION_CREDENTIALS",
];
const ROUTING = /^(ANTHROPIC_|CLAUDE_CODE_|AWS_|CLOUD_ML_|GOOGLE_)/;

describe("Claude Code through OpenRouter (#22)", () => {
  const env = {
    PATH: "/bin",
    HOME: "/home/a",
    LANG: "C.UTF-8",
    ANTHROPIC_BASE_URL: "https://elsewhere.invalid",
    ANTHROPIC_AUTH_TOKEN: "winch-auth-token",
    ANTHROPIC_API_KEY: "winch-api-key",
    CLAUDE_CODE_OAUTH_TOKEN: "winch-oauth-token",
    OPENROUTER_API_KEY: "openrouter-key",
    TEAM_KEY: "team-key",
  };

  it("hands the secret as ANTHROPIC_AUTH_TOKEN, an empty ANTHROPIC_API_KEY and the fixed base URL, whatever the account's variable is called", () => {
    assert.equal(OPENROUTER_BASE_URL, "https://openrouter.ai/api");
    for (const name of [
      "OPENROUTER_API_KEY",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "TEAM_KEY",
    ] as const) {
      assert.deepEqual(
        agentEnv(
          env,
          { kind: "secret", name },
          { WINCH_STEP: "plan" },
          OPENROUTER_ROUTE,
        ),
        {
          PATH: "/bin",
          HOME: "/home/a",
          LANG: "C.UTF-8",
          WINCH_STEP: "plan",
          ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
          ANTHROPIC_AUTH_TOKEN: env[name],
          ANTHROPIC_API_KEY: "",
        },
        name,
      );
    }
  });

  it("refuses a subscription, and the adapter starts no agent for one", async () => {
    const { openrouter, claude } = defaultLaunchers();
    assert.ok(openrouter !== undefined && claude !== undefined);
    const subscription: Account = { kind: "subscription" };
    assert.equal(
      openrouter.accountRefusal(subscription),
      OPENROUTER_SUBSCRIPTION_REFUSAL,
    );
    assert.equal(
      openrouter.accountRefusal({ kind: "secret", name: "OPENROUTER_API_KEY" }),
      null,
    );
    assert.equal(claude.accountRefusal(subscription), null);
    assert.throws(() => agentEnv(env, subscription, {}, OPENROUTER_ROUTE), {
      message: OPENROUTER_SUBSCRIPTION_REFUSAL,
    });

    const agent = standInAgent(scratch, { artifact: "write" });
    const result = await openrouter.launch({
      cwd: scratch,
      prompt: "Write the plan.",
      profile: {
        provider: "openrouter",
        model: "anthropic/claude-haiku-5.5",
        effort: null,
        account: subscription,
      },
      tools: ["files"],
      commands: [],
      readDirs: [],
      vars: {},
      env: { ...env, PATH: agent.bin },
    });
    assert.equal(result.launchError, OPENROUTER_SUBSCRIPTION_REFUSAL);
    assert.equal(result.exitCode, null);
    assert.deepEqual(result.envNames, []);
    assert.throws(() => agent.record(), /ENOENT/);
  });

  it("starts no agent when the environment for it cannot be built, whatever the route", async () => {
    const agent = standInAgent(scratch, { artifact: "write" });
    for (const [provider, route] of ROUTES) {
      for (const [account, vars, reason] of [
        [
          { kind: "secret", name: "MISSING_KEY" },
          {},
          "the environment variable MISSING_KEY is not set or is empty",
        ],
        [
          { kind: "secret", name: "TEAM_KEY" },
          { ANTHROPIC_BASE_URL: "https://elsewhere.invalid" },
          "winch hands the agent only WINCH_* variables, not ANTHROPIC_BASE_URL",
        ],
      ] as const) {
        const result = await new ClaudeLauncher({ route }).launch({
          cwd: scratch,
          prompt: "Write the plan.",
          profile: { provider, model: "m", effort: null, account },
          tools: ["files"],
          commands: [],
          readDirs: [],
          vars,
          env: { ...env, PATH: agent.bin },
        });
        assert.equal(result.launchError, reason, provider);
      }
    }
    assert.throws(() => agent.record(), /ENOENT/);
  });

  it("reports a request aborted before the start as interrupted, not refused, and starts nothing (review of #23, finding 3)", async () => {
    const agent = standInAgent(scratch, { artifact: "write" });
    for (const account of [
      { kind: "subscription" },
      { kind: "secret", name: "OPENROUTER_API_KEY" },
    ] as const) {
      const result = await new ClaudeLauncher({
        route: OPENROUTER_ROUTE,
      }).launch({
        cwd: scratch,
        prompt: "Write the plan.",
        profile: {
          provider: "openrouter",
          model: "anthropic/claude-haiku-5.5",
          effort: null,
          account,
        },
        tools: ["files"],
        commands: [],
        readDirs: [],
        vars: {},
        env: { ...env, PATH: agent.bin },
        abort: AbortSignal.abort(),
      });
      assert.equal(result.interrupted, true, account.kind);
      assert.equal(result.launchError, null, account.kind);
      assert.equal(result.exitCode, null, account.kind);
    }
    assert.throws(() => agent.record(), /ENOENT/);
  });

  it("takes winch's variables only under WINCH_ names, so none can replace what the route sets (both routes)", () => {
    for (const [provider, route] of ROUTES) {
      for (const name of [
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "PATH",
        "winch_step",
      ]) {
        assert.throws(
          () =>
            agentEnv(
              env,
              { kind: "secret", name: "TEAM_KEY" },
              { WINCH_STEP: "plan", [name]: "from vars" },
              route,
            ),
          {
            message: `winch hands the agent only WINCH_* variables, not ${name}`,
          },
          `${provider}: ${name}`,
        );
      }
    }
  });

  it("sets the route's variables after the passed-through ones and winch's own", () => {
    // A route whose variables share names with both earlier layers shows which one wins.
    const clashing: ClaudeRoute = {
      accountRefusal: () => null,
      credentials: () => ({
        HOME: "from-the-route",
        WINCH_STEP: "from-the-route",
      }),
    };
    const result = agentEnv(
      env,
      { kind: "subscription" },
      { WINCH_STEP: "plan" },
      clashing,
    );
    assert.equal(result.HOME, "from-the-route");
    assert.equal(result.WINCH_STEP, "from-the-route");
  });

  it("keeps the account's variable out of the passed-through layer, so the secret reaches the agent only in the route's variables (both routes)", () => {
    const withSecrets = {
      ...env,
      HTTPS_PROXY: "secret-in-a-passed-name",
      LC_SECRET: "secret-in-a-passed-prefix",
    };
    for (const [provider, route] of ROUTES) {
      for (const name of ["HTTPS_PROXY", "LC_SECRET"] as const) {
        const result = agentEnv(
          withSecrets,
          { kind: "secret", name },
          {},
          route,
        );
        assert.equal(result[name], undefined, `${provider}: ${name}`);
        assert.ok(
          Object.values(result).includes(withSecrets[name]),
          `${provider}: ${name}`,
        );
      }
    }
  });

  it("lets no routing or credential variable of winch's environment reach the agent beyond the route's own (both routes)", () => {
    const loaded: Record<string, string> = { PATH: "/bin", HOME: "/home/a" };
    for (const name of ROUTING_VARIABLES) loaded[name] = `winch-${name}`;
    const accounts: Account[] = [
      { kind: "subscription" },
      { kind: "secret", name: "ANTHROPIC_API_KEY" },
      { kind: "secret", name: "ANTHROPIC_AUTH_TOKEN" },
      { kind: "secret", name: "CLAUDE_CODE_OAUTH_TOKEN" },
      { kind: "secret", name: "AWS_SECRET_ACCESS_KEY" },
    ];
    const expected: Record<string, Record<string, string[]>> = {
      claude: {
        subscription: [],
        ANTHROPIC_API_KEY: ["ANTHROPIC_API_KEY"],
        ANTHROPIC_AUTH_TOKEN: ["ANTHROPIC_AUTH_TOKEN"],
        CLAUDE_CODE_OAUTH_TOKEN: ["CLAUDE_CODE_OAUTH_TOKEN"],
        AWS_SECRET_ACCESS_KEY: ["ANTHROPIC_API_KEY"],
      },
      openrouter: {
        ANTHROPIC_API_KEY: [
          "ANTHROPIC_API_KEY",
          "ANTHROPIC_AUTH_TOKEN",
          "ANTHROPIC_BASE_URL",
        ],
        ANTHROPIC_AUTH_TOKEN: [
          "ANTHROPIC_API_KEY",
          "ANTHROPIC_AUTH_TOKEN",
          "ANTHROPIC_BASE_URL",
        ],
        CLAUDE_CODE_OAUTH_TOKEN: [
          "ANTHROPIC_API_KEY",
          "ANTHROPIC_AUTH_TOKEN",
          "ANTHROPIC_BASE_URL",
        ],
        AWS_SECRET_ACCESS_KEY: [
          "ANTHROPIC_API_KEY",
          "ANTHROPIC_AUTH_TOKEN",
          "ANTHROPIC_BASE_URL",
        ],
      },
    };
    for (const [provider, route] of ROUTES) {
      for (const account of accounts) {
        const key = account.kind === "secret" ? account.name : "subscription";
        // A subscription has no route through OpenRouter; the test above covers it.
        if (provider === "openrouter" && account.kind === "subscription") {
          continue;
        }
        const result = agentEnv(loaded, account, {}, route);
        assert.deepEqual(
          Object.keys(result)
            .filter((name) => ROUTING.test(name))
            .sort(),
          expected[provider]?.[key],
          `${provider}, ${key}`,
        );
        // No value of winch's own reaches the agent under a routing name.
        for (const [name, value] of Object.entries(result)) {
          if (!ROUTING.test(name)) continue;
          assert.ok(
            value === "" ||
              value === OPENROUTER_BASE_URL ||
              (account.kind === "secret" && value === loaded[account.name]),
            `${provider}, ${key}: ${name}`,
          );
        }
      }
    }
    // The pass-through list holds one variable of the kind, and no prefix reaches one.
    assert.deepEqual(
      PASSED_THROUGH.filter((name) =>
        /^(ANTHROPIC|CLAUDE|AWS|GOOGLE)/.test(name),
      ),
      ["CLAUDE_CONFIG_DIR"],
    );
    for (const prefix of PASSED_THROUGH_PREFIXES) {
      assert.ok(
        !ROUTING_VARIABLES.some((name) => name.startsWith(prefix)),
        prefix,
      );
    }
  });
});

describe("the tools of each step (#42)", () => {
  const CHECKS = ["npm run check", "npm test"];
  const PROFILE: Profile = {
    provider: "claude",
    model: "m",
    effort: null,
    account: { kind: "subscription" },
  };

  /** The request `winch step` makes for an attempt of the step with these checks. */
  function request(step: string, checks: readonly string[]): LaunchRequest {
    const rules = stepRules(step);
    assert.ok(rules !== null, step);
    const tools = attemptTools(rules, checks, commandRefusal);
    return {
      cwd: scratch,
      prompt: "Do the step.",
      profile: PROFILE,
      tools: tools.tools,
      commands: tools.commands,
      readDirs: ["/skill", "/input"],
      vars: {},
      env: {},
    };
  }

  // The lockdown of the launch adapter, the same for every step: nothing of it is widened.
  const LOCKED = [
    "-p",
    "Do the step.",
    "--output-format",
    "json",
    "--model",
    "m",
    "--permission-mode",
    "acceptEdits",
    "--permission-prompts",
    "none",
    "--restricted",
    "--strict-mcp-config",
  ];
  const FILES_ONLY = [
    ...LOCKED,
    "--tools",
    "Read,Glob,Grep,Edit,Write",
    "--add-dir",
    "/skill",
    "/input",
  ];
  const WITH_CHECKS = [
    ...LOCKED,
    "--tools",
    "Read,Glob,Grep,Edit,Write,Bash",
    "--allowedTools",
    "Bash(npm run check)",
    "--allowedTools",
    "Bash(npm test)",
    "--add-dir",
    "/skill",
    "/input",
  ];

  it("gives each step the tools of the issue's table, and every step a row", () => {
    assert.deepEqual(Object.keys(STEP_RULES).sort(), [...STEP_NAMES].sort());
    assert.deepEqual(
      Object.fromEntries(
        STEP_NAMES.map((name) => [name, stepRules(name)?.tools]),
      ),
      {
        plan: ["files"],
        "plan-review": ["files"],
        phase: ["files", "shell"],
        review: ["files", "shell"],
        fix: ["files", "shell"],
      },
    );
  });

  it("allows phase Bash only for the commands of the setup's checks, each in the exact form, and gives plan no Bash", () => {
    const phase = claudeArgs(request("phase", CHECKS));
    assert.deepEqual(phase, WITH_CHECKS);
    // What mentions the shell: the tool list and one exact rule per check, no `:*`, no wildcard.
    assert.deepEqual(
      phase.filter((arg) => arg.includes("Bash")),
      ["Read,Glob,Grep,Edit,Write,Bash", ...CHECKS.map((c) => `Bash(${c})`)],
    );
    const plan = claudeArgs(request("plan", CHECKS));
    assert.deepEqual(plan, FILES_ONLY);
    assert.ok(!plan.some((arg) => /Bash|allowedTools/i.test(arg)));
  });

  it("gives review and fix the arguments of phase, and plan-review those of plan", () => {
    for (const checks of [CHECKS, ["npm run check"], []]) {
      const phase = claudeArgs(request("phase", checks));
      assert.deepEqual(claudeArgs(request("review", checks)), phase);
      assert.deepEqual(claudeArgs(request("fix", checks)), phase);
      assert.deepEqual(
        claudeArgs(request("plan-review", checks)),
        claudeArgs(request("plan", checks)),
      );
    }
  });

  it("gives phase no command it may run, and no shell, when the setup has no checks; review and fix too", () => {
    for (const step of ["phase", "review", "fix"]) {
      const asked = request(step, []);
      assert.deepEqual(asked.commands, [], step);
      assert.deepEqual(asked.tools, ["files"], step);
      assert.deepEqual(claudeArgs(asked), FILES_ONLY, step);
    }
  });

  it("gives no rule to a check whose text a rule cannot carry, and no shell when none is left", () => {
    const uncarried = [
      "node -e 'f()'",
      "echo a,b",
      "node --test test/*.test.ts",
      "npm run lint:*",
      "printf a\\\\nb",
      "npm test\nid -un",
      "npm test\r",
      "npm\ttest",
      `npm test${"\u2028"}id -un`,
      `npm test${"\u0085"}`,
    ];
    for (const command of uncarried) {
      assert.notEqual(commandRefusal(command), null, JSON.stringify(command));
    }
    assert.equal(
      commandRefusal("echo a,b"),
      'it holds ",", which a permission rule of Claude Code reads as syntax',
    );
    assert.equal(
      commandRefusal("npm test\nid -un"),
      "it holds the control character or line break U+000A, which may end a permission rule of Claude Code",
    );
    for (const command of [
      ...CHECKS,
      "npm run check -- --reporter=dot",
      "make test && make lint",
      "npm test | tee out.txt",
      "test -f a.txt; echo \"quoted\" 'and single'",
    ]) {
      assert.equal(commandRefusal(command), null, command);
    }

    const rules = stepRules("phase");
    assert.ok(rules !== null);
    const mixed = attemptTools(
      rules,
      ["npm test", "echo a,b", "npm test", "echo a,b"],
      commandRefusal,
    );
    assert.deepEqual(mixed, {
      tools: ["files", "shell"],
      commands: ["npm test"],
      withheld: [
        {
          command: "echo a,b",
          why: 'it holds ",", which a permission rule of Claude Code reads as syntax',
        },
      ],
    });
    for (const step of ["phase", "review", "fix"]) {
      const none = request(step, uncarried);
      assert.deepEqual(claudeArgs(none), FILES_ONLY, step);
    }
  });

  it("gives plan-review, registered since #40, the file tools and no shell, whatever the checks", () => {
    assert.ok(STEPS["plan-review"] !== undefined);
    for (const checks of [CHECKS, ["npm run check"], []]) {
      assert.deepEqual(claudeArgs(request("plan-review", checks)), FILES_ONLY);
    }
  });

  it("refuses a check for each character that means something in a rule or a list of rules, each alone, with its own reason", () => {
    const syntax = (char: string) =>
      `it holds ${JSON.stringify(char)}, which a permission rule of Claude Code reads as syntax`;
    const control = (code: string) =>
      `it holds the control character or line break U+${code}, which may end a permission rule of Claude Code`;
    const cases: [string, string][] = [
      ["echo (a", syntax("(")],
      ["echo a)", syntax(")")],
      ["echo a,b", syntax(",")],
      ["ls *", syntax("*")],
      ["printf a\\b", syntax("\\")],
      ["npm test\u0000", control("0000")],
      ["npm test\nid -un", control("000A")],
      ["npm test\u001f", control("001F")],
      ["npm test\u007f", control("007F")],
      ["npm test\u0085", control("0085")],
      ["npm test\u009f", control("009F")],
      ["npm test id -un", control("2028")],
      ["npm test id -un", control("2029")],
      ["", "it is empty"],
      [" \t", "it is empty"],
    ];
    for (const [command, reason] of cases) {
      assert.equal(commandRefusal(command), reason, JSON.stringify(command));
    }
    // The neighbours of each refused range are carried.
    for (const command of [
      "npm test  ",
      "echo ~",
      "echo  a",
      "echo ‧",
      "echo ‪",
    ]) {
      assert.equal(commandRefusal(command), null, JSON.stringify(command));
    }
  });

  it('refuses a check ending in ":", one character short of the rule that lets any arguments through (ruling of 7 Dec)', () => {
    const reason =
      'it ends in ":", which a permission rule of Claude Code reads as syntax';
    assert.equal(commandRefusal("npm run lint:"), reason);
    assert.equal(commandRefusal("npm run lint: "), reason);
    // A colon inside the command is text.
    assert.equal(commandRefusal("npm run lint:fix"), null);
    assert.equal(commandRefusal("echo a: b"), null);

    const rules = stepRules("phase");
    assert.ok(rules !== null);
    assert.deepEqual(
      attemptTools(rules, ["npm test", "npm run lint:"], commandRefusal),
      {
        tools: ["files", "shell"],
        commands: ["npm test"],
        withheld: [{ command: "npm run lint:", why: reason }],
      },
    );
    assert.throws(
      () =>
        claudeArgs({
          ...request("phase", CHECKS),
          commands: ["npm run lint:"],
        }),
      {
        message: `no permission rule can carry the command "npm run lint:": ${reason}`,
      },
    );
  });

  it("gives a command listed twice in a request one rule, without help from attemptTools()", () => {
    const args = claudeArgs({
      ...request("phase", CHECKS),
      commands: ["npm test", "npm run check", "npm test"],
    });
    assert.deepEqual(
      args.filter((_arg, i) => args[i - 1] === "--allowedTools"),
      ["Bash(npm test)", "Bash(npm run check)"],
    );
  });

  it("gives a request with an empty tool list the flag --tools with an empty value, which Claude Code reads as no tool", () => {
    const args = claudeArgs({
      ...request("plan", CHECKS),
      tools: [],
      commands: [],
    });
    assert.deepEqual(args, [
      ...LOCKED,
      "--tools",
      "",
      "--add-dir",
      "/skill",
      "/input",
    ]);
  });

  it("starts no agent for a shell without a command, a command without a shell, or a command no rule can carry", async () => {
    const agent = standInAgent(scratch, { artifact: "none" });
    for (const [tools, commands, reason] of [
      [
        ["files", "shell"],
        [],
        "a shell is given only with a command the agent may run: without one it would run only what needs no approval",
      ],
      [
        ["files"],
        ["npm test"],
        "commands the agent may run need the tool shell",
      ],
      [
        ["files", "shell"],
        ["npm test", "npm run lint:*"],
        `no permission rule can carry the command "npm run lint:*": it holds "*", which a permission rule of Claude Code reads as syntax`,
      ],
    ] as const) {
      for (const [, route] of ROUTES) {
        const result = await new ClaudeLauncher({ route }).launch({
          ...request("phase", CHECKS),
          tools,
          commands,
          profile: { ...PROFILE, account: { kind: "secret", name: "KEY" } },
          vars: { WINCH_ITEM_DIR: scratch },
          env: { PATH: agent.bin, KEY: "k" },
        });
        assert.equal(result.launchError, reason);
        assert.deepEqual(result.args, []);
        assert.equal(result.exitCode, null);
      }
    }
    assert.throws(() => agent.record(), /ENOENT/);
  });

  it("starts the agent with the same arguments for both providers, for every step", async () => {
    // What the stand-in reads before it records what it saw.
    const item = mkdtempSync(join(scratch, "item-"));
    writeFileSync(join(item, "requirements.md"), "# Requirements\n");
    writeFileSync(join(item, "SKILL.md"), "# Skill\n");
    const vars = {
      WINCH_ITEM_DIR: item,
      WINCH_SKILL_FILE: join(item, "SKILL.md"),
    };
    for (const step of STEP_NAMES) {
      const seen: string[][] = [];
      for (const [provider, route] of ROUTES) {
        const agent = standInAgent(scratch, { artifact: "none" });
        const asked = request(step, CHECKS);
        const result = await new ClaudeLauncher({ route }).launch({
          ...asked,
          profile: {
            ...PROFILE,
            provider,
            account: { kind: "secret", name: "KEY" },
          },
          vars,
          env: { PATH: agent.bin, KEY: "k" },
        });
        assert.equal(result.launchError, null, `${step} ${provider}`);
        assert.deepEqual(agent.record().args, claudeArgs(asked));
        seen.push(agent.record().args);
      }
      assert.deepEqual(seen[0], seen[1], step);
    }
  });
});
