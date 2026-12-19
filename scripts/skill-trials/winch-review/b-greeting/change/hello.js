const at = process.argv.indexOf("--name");
const given = at === -1 ? undefined : process.argv[at + 1];
const name = given === undefined || given === "" ? "world" : given;
console.log(`Hello, ${name}!`);
