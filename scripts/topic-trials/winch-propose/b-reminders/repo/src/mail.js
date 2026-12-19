import { connect } from "node:net";

/** Hands a mail to the mail server on this machine. */
export function sendMail(to, text) {
  return new Promise((resolve, reject) => {
    const socket = connect(2525, "localhost", () => {
      socket.end(`To: ${to}\n\n${text}\n`, resolve);
    });
    socket.on("error", reject);
  });
}
