const { load } = require("../lib/store.js");
const { page } = require("../lib/page.js");

module.exports = () => console.log(page(load("rota.json")));
