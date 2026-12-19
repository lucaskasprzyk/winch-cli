const store = require("../lib/store.js");

module.exports = ([shift, name]) => {
  const rota = store.load("rota.json");
  store.assign(rota, shift, name);
  store.save("rota.json", rota);
};
