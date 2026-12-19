const at = process.argv.indexOf("--name");
const name = process.argv[at + 1];
console.log(`Hello, ${name}!`);
