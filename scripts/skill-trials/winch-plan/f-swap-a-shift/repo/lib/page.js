const { holder, shifts } = require("./store.js");

exports.page = (rota) =>
  [
    "<table>",
    ...shifts(rota).map(
      (shift) => `<tr><td>${shift}</td><td>${holder(rota, shift)}</td></tr>`,
    ),
    "</table>",
  ].join("\n");
