// node rota.js <command> [...]: every file under commands/ is a command.
const { existsSync } = require("node:fs");
const { join } = require("node:path");

const [name, ...args] = process.argv.slice(2);
const file = join(__dirname, "commands", `${name}.js`);
if (!/^[a-z]+$/.test(name ?? "") || !existsSync(file)) {
  console.error(`unknown command: ${name}`);
  process.exit(1);
}
try {
  require(file)(args);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
