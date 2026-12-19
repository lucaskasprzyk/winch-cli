// Bundles the CLI into one dependency-free JavaScript file.
// Usage: node scripts/build.ts [outfile]   (default: dist/winch.mjs)
import { readdirSync, readFileSync } from "node:fs";
import { build } from "esbuild";

const outfile = process.argv[2] ?? "dist/winch.mjs";
const skillsDir = new URL("../skills/", import.meta.url);

// The package ships only the bundle, so the step skills travel inside it (src/steps.ts).
const skills: Record<string, string> = {};
for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  skills[entry.name] = readFileSync(
    new URL(`${entry.name}/SKILL.md`, skillsDir),
    "utf8",
  );
}

await build({
  entryPoints: ["src/cli.ts"],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  logLevel: "warning",
  define: { __WINCH_SKILLS__: JSON.stringify(skills) },
  // Bundled CommonJS dependencies (the yaml parser) call require() for Node built-ins,
  // which an ES module does not have.
  banner: {
    js: 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);',
  },
});
