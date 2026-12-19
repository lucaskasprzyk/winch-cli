const { load } = require("../lib/store.js");
const { calendar } = require("../lib/calendar.js");

module.exports = () => console.log(calendar(load("rota.json")));
