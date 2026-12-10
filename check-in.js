const { readTicketCode } = require("./ticket-code");

function setupCheckIn(db, ticketSecret) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS staff_assignments (
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      event_id INTEGER NOT NULL REFERENCES events(id),
      PRIMARY KEY (account_id, event_id)
    )
  `);

  const columns = db.prepare("PRAGMA table_info(bookings)").all();
  if (!columns.some(column => column.name === "checked_in_at")) {
    db.exec("ALTER TABLE bookings ADD COLUMN checked_in_at TEXT");
  }

  const isAssigned = db.prepare(`
    SELECT 1 FROM staff_assignments
    WHERE account_id = ? AND event_id = ?
  `);

  const markUsed = db.prepare(`
    UPDATE bookings
    SET checked_in_at = CURRENT_TIMESTAMP
    WHERE id = ? AND event_id = ?
      AND paid_at IS NOT NULL
      AND cancelled_at IS NULL
      AND checked_in_at IS NULL
  `);

  const findBooking = db.prepare(`
    SELECT checked_in_at FROM bookings WHERE id = ? AND event_id = ?
  `);

  function checkIn(staffId, eventId, code) {
    if (!isAssigned.get(staffId, eventId)) {
      return "You are not assigned to this event.";
    }

    const ticket = readTicketCode(code, ticketSecret);
    if (!ticket || !Number.isSafeInteger(ticket.bookingId)) {
      return "Invalid ticket code.";
    }

    if (ticket.eventId !== eventId) {
      return "This ticket is for a different event.";
    }

    if (markUsed.run(ticket.bookingId, eventId).changes === 1) {
      return "Check-in successful.";
    }

    const booking = findBooking.get(ticket.bookingId, eventId);
    return booking?.checked_in_at
      ? "Ticket already used."
      : "This ticket is not valid for check-in.";
  }

  return { checkIn };
}

module.exports = { setupCheckIn };