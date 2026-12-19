const { holder, shifts } = require("./store.js");

const HOURS = { early: ["080000", "130000"], late: ["130000", "180000"] };

exports.calendar = (rota) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    ...shifts(rota).flatMap((shift) => {
      const [day, part] = shift.split(" ");
      const [from, to] = HOURS[part].map(
        (time) => `${day.replaceAll("-", "")}T${time}`,
      );
      return [
        "BEGIN:VEVENT",
        `UID:${day}-${part}@rota`,
        "SEQUENCE:0",
        `DTSTART:${from}`,
        `DTEND:${to}`,
        `SUMMARY:${holder(rota, shift)}`,
        "END:VEVENT",
      ];
    }),
    "END:VCALENDAR",
  ].join("\r\n");
