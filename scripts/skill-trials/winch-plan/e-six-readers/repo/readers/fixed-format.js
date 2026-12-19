exports.parseLine = (line) => {
  const match = /^(\d{8}) {2}(\d{4})$/.exec(line);
  return match === null
    ? null
    : { id: Number(match[1]), count: Number(match[2]) };
};
