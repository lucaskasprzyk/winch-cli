// The shifts, by day and time: { "2026-12-14 early": "Ann" }.
const fs = require("node:fs");

exports.load = (path) =>
  fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : {};

exports.save = (path, rota) =>
  fs.writeFileSync(path, `${JSON.stringify(rota, null, 2)}\n`);

exports.assign = (rota, shift, name) => {
  if (!/^\d{4}-\d\d-\d\d (early|late)$/.test(shift ?? "")) {
    throw new Error(`not a shift: ${shift}`);
  }
  rota[shift] = name;
};

exports.shifts = (rota) => Object.keys(rota).sort();

exports.holder = (rota, shift) => rota[shift];
