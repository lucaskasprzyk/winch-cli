const fs = require("node:fs");
const path = require("node:path");

const day = new Date().toISOString().slice(0, 10);
fs.mkdirSync("logs", { recursive: true });
fs.appendFileSync(path.join("logs", `${day}.log`), "started\n");
