const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const read = require("../readers/edi.js");

test("edi: reads an order", (_, done) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orders-"));
  const file = path.join(dir, "orders");
  fs.writeFileSync(file, "ORD+17+3'" + "\n");
  read(file, (error, orders) => {
    fs.rmSync(dir, { recursive: true });
    assert.equal(error, null);
    assert.deepEqual(orders, [{ id: 17, count: 3 }]);
    done();
  });
});
