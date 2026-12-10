const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { setupCheckIn } = require("./check-in");
const { makeTicketCode } = require("./ticket-code");

test("staff can check in a paid ticket only once", () => {
  const db = new DatabaseSync(":memory:");

  try {
    db.exec(`
      CREATE TABLE accounts (id INTEGER PRIMARY KEY);
      CREATE TABLE events (id INTEGER PRIMARY KEY);
      CREATE TABLE bookings (
        id INTEGER PRIMARY KEY,
        event_id INTEGER,
        paid_at TEXT,
        cancelled_at TEXT
      );

      INSERT INTO accounts VALUES (1);
      INSERT INTO events VALUES (1);
      INSERT INTO bookings VALUES (1, 1, CURRENT_TIMESTAMP, NULL);
    `);

    const secret = "test-key-used-only-in-this-test";
    const { checkIn } = setupCheckIn(db, secret);
    db.exec("INSERT INTO staff_assignments VALUES (1, 1)");

    const code = makeTicketCode(1, 1, secret);

    assert.equal(checkIn(1, 1, code), "Check-in successful.");
    assert.equal(checkIn(1, 1, code), "Ticket already used.");
  } finally {
    db.close();
  }
});