/** The yearly letters, each with the customer it goes to. */
export function yearlyLetters(customers, text) {
  return customers.all().map((customer) => ({
    to: customer,
    text: `Dear ${customer.name},\n\n${text}`,
  }));
}
