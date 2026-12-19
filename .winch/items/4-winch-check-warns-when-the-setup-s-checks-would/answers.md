# Answers

Answers to the questions that stopped a run of this item, taken from comments on it. winch writes this
file and refuses it when anything else changed it.

## Answer 1

- Asked in: plan.md
- SHA-256: d9a612aa0f4a3d1585724573790e73affe424df05cd9658e717b519c0a29579d
- Comment: 7864748793
- Author: lucaskasprzyk
- Written: 2026-12-19T09:36:47Z

Asked:

> - Does the warning cover Biome only (answer A: no warning for Prettier or ESLint) or Biome, Prettier and ESLint (answer B: the root configuration files and the `.prettierignore`/`.eslintignore` rules listed in the item's description)? The item says a person decides this; phase 2 waits for it.

Answered:

> A: Biome only. Two texts of the item promise more than that, so write them like this. The last sentence of the new paragraph in docs/setup.md: "`winch check` warns when a Biome configuration has no such exclusion." The line in CHANGELOG.md: "`winch check` warns when the configuration of Biome does not leave `.winch/` out." In the plan, use no condition that runs git diff: that no existing assertion changed is shown by npm run check:phase and by the agent's statement in the phase file.
