/** A customer has a name, a mail address, a phone number and a street; each of them may be empty. */
export class Customers {
  #all = [];

  all() {
    return [...this.#all];
  }

  add(customer) {
    this.#all.push(customer);
  }
}
