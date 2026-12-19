function greet(name) {
  if (name === undefined || name === "") return "Hello, stranger!";
  return `Hello, ${name}!`;
}

function farewell(name) {
  if (name === undefined || name === "") return "Goodbye, stranger!";
  return `Goodbye, ${name}!`;
}

module.exports = { greet, farewell };
