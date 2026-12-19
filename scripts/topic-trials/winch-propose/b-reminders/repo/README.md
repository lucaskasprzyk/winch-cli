# Invoices

Sends a reminder by mail for every invoice that is overdue. A timer starts `src/reminders.js` every evening.

- `src/invoices.js` reads the invoices from `data/invoices.json`.
- `src/reminders.js` sends the reminders.
- `src/mail.js` hands a mail to the mail server.
