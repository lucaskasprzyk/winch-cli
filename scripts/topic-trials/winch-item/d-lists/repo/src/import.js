/** Takes a list with one customer a line: name, mail, phone and street, with a semicolon between. */
export function importList(text, customers) {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  for (const line of lines) {
    const [name = "", mail = "", phone = "", street = ""] = line
      .split(";")
      .map((value) => value.trim());
    customers.add({ name, mail, phone, street });
  }
  return `${lines.length} customers added`;
}
