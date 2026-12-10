const event = {
  title: "Group 60 DSA Project",
  city: "Lagos",
  ticketsLeft: 3
};

const bookings = [];

function bookTickets(quantity) {
  if (!Number.isInteger(quantity) || quantity < 1) {
    console.log("Enter a whole number of tickets, at least 1.");
    return;
  }

  if (quantity > event.ticketsLeft) {
    console.log(`Booking refused. Tickets left: ${event.ticketsLeft}.`);
    return;
  }

  event.ticketsLeft -= quantity;

  const booking = {
    reference: `BOOK-${bookings.length + 1}`,
    quantity: quantity
  };

  bookings.push(booking);
  console.log(`Booked ${quantity} tickets. Reference: ${booking.reference}`);
}

bookTickets(2);
bookTickets(2);
const foundBooking = bookings.find(booking => booking.reference === "BOOK-1");
console.log(foundBooking);
function cancelBooking(reference) {
  const booking = bookings.find(item => item.reference === reference);

  if (!booking || booking.cancelled) {
    console.log("This booking cannot be cancelled.");
    return;
  }

  booking.cancelled = true;
  event.ticketsLeft += booking.quantity;
  console.log(`${reference} cancelled. Tickets available: ${event.ticketsLeft}.`);
}

cancelBooking("BOOK-1");
cancelBooking("BOOK-1");