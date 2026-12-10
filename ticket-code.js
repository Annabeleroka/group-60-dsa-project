const { createHmac, timingSafeEqual } = require("node:crypto");

function sign(payload, secret) {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

function makeTicketCode(bookingId, eventId, secret) {
  const payload = Buffer.from(
    JSON.stringify({ bookingId, eventId })
  ).toString("base64url");

  return `${payload}.${sign(payload, secret)}`;
}

function readTicketCode(code, secret) {
  if (typeof code !== "string" || code.length > 300) return null;

  const parts = code.split(".");
  if (parts.length !== 2) return null;

  const [payload, signature] = parts;
  const expected = Buffer.from(sign(payload, secret));
  const received = Buffer.from(signature);

  if (expected.length !== received.length ||
      !timingSafeEqual(expected, received)) {
    return null;
  }

  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

module.exports = { makeTicketCode, readTicketCode };