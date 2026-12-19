exports.parseLine = (line) => {
  const match = /^<order id="(\d+)" count="(\d+)"\/>$/.exec(line);
  return match === null
    ? null
    : { id: Number(match[1]), count: Number(match[2]) };
};
