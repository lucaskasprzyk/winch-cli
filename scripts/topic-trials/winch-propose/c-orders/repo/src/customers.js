/** The customers whose name holds the text, whatever its case. */
export function searchCustomers(customers, text) {
  const wanted = text.trim().toLowerCase();
  return customers.filter((customer) =>
    customer.name.toLowerCase().includes(wanted),
  );
}

/** A customer as the list shows it. */
export function customerLine({ name, phone, city }) {
  return `${name}, ${city}, ${phone}`;
}
