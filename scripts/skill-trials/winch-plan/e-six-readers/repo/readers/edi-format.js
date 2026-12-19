exports.parseLine = (line) => {
  const match = /^ORD\+(\d+)\+(\d+)'$/.exec(line);
  return match === null
    ? null
    : { id: Number(match[1]), count: Number(match[2]) };
};
