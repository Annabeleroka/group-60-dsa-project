const { createServer } = require("node:http");
const { readFileSync } = require("node:fs");
const { join, dirname } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { setupAccounts } = require("./accounts");
const { setupSupport } = require("./support");
const { makeTicketCode } = require("./ticket-code");
const { makeQrImage } = require("./qr-code");
const { setupCheckIn } = require("./check-in");

const dbPath = process.env.DB_PATH || join(__dirname, "tickets.db");
require("node:fs").mkdirSync(dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
const accounts = setupAccounts(db);
const handleSupport = setupSupport(db, accounts, escapeText);
const { randomBytes, createHash, timingSafeEqual, scryptSync } = require("node:crypto");

db.exec(`CREATE TABLE IF NOT EXISTS owner_recovery_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  consumed_at INTEGER NOT NULL
)`);

db.exec(`
  CREATE TABLE IF NOT EXISTS app_settings (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )
`);

db.prepare("INSERT OR IGNORE INTO app_settings (name, value) VALUES (?, ?)")
  .run("ticket_secret", randomBytes(32).toString("hex"));

const ticketSecret = db.prepare(
  "SELECT value FROM app_settings WHERE name = ?"
).get("ticket_secret").value;

db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    venue TEXT NOT NULL,
    date TEXT NOT NULL,
    price_kobo INTEGER NOT NULL,
    capacity INTEGER NOT NULL
  )
`);

const eventColumns = db.prepare("PRAGMA table_info(events)").all();
if (!eventColumns.some(column => column.name === "flyer_data")) {
  db.exec("ALTER TABLE events ADD COLUMN flyer_data TEXT");
}

function readFlyer(data) {
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(data);
  if (!match) return null;

  const [, type, encoded] = match;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > 1024 * 1024 || bytes.toString("base64") !== encoded) return null;

  const valid = type === "image/png"
    ? bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
    : type === "image/jpeg"
      ? bytes.subarray(0, 3).toString("hex") === "ffd8ff"
      : bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";

  return valid ? { type, bytes } : null;
}

if (!eventColumns.some(c=>c.name==="published")) db.exec("ALTER TABLE events ADD COLUMN published INTEGER NOT NULL DEFAULT 1");
const findFlyer = db.prepare("SELECT flyer_data FROM events WHERE id = ? AND published=1");
db.exec("CREATE TABLE IF NOT EXISTS featured_login_flyers (event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE)");
const listAvailableFlyers = db.prepare("SELECT id, title FROM events WHERE published=1 AND flyer_data IS NOT NULL ORDER BY date, id");
const listFeaturedFlyers = db.prepare("SELECT events.id FROM events JOIN featured_login_flyers ON event_id = events.id WHERE published=1 AND flyer_data IS NOT NULL ORDER BY date, events.id LIMIT 5");
const addFeaturedFlyer = db.prepare("INSERT INTO featured_login_flyers VALUES (?)");

if (!eventColumns.some(column => column.name === "organizer_id")) {
  db.exec("ALTER TABLE events ADD COLUMN organizer_id INTEGER REFERENCES accounts(id)");
}
const mine = db.prepare("SELECT id,title,venue,date,capacity,price_kobo,published,flyer_data IS NOT NULL AS has_image FROM events WHERE organizer_id=? ORDER BY date,id");
const editListing = db.prepare("UPDATE events SET title=?,venue=? WHERE id=? AND organizer_id=?");
const saveEvent = db.prepare(`
  INSERT INTO events (title, venue, date, price_kobo, capacity, flyer_data, organizer_id)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS bookings (
    id INTEGER PRIMARY KEY,
    event_id INTEGER NOT NULL REFERENCES events(id),
    quantity INTEGER NOT NULL CHECK (quantity > 0)
  )
`);

const bookingColumns = db.prepare("PRAGMA table_info(bookings)").all();
if (!bookingColumns.some(column => column.name === "cancelled_at")) {
  db.exec("ALTER TABLE bookings ADD COLUMN cancelled_at TEXT");
}

if (!bookingColumns.some(column => column.name === "account_id")) {
  db.exec("ALTER TABLE bookings ADD COLUMN account_id INTEGER REFERENCES accounts(id)");
}

if (!bookingColumns.some(column => column.name === "paid_at")) {
  db.exec("ALTER TABLE bookings ADD COLUMN paid_at TEXT");
}
if (!bookingColumns.some(column => column.name === "unit_price_kobo")) {
  db.exec("ALTER TABLE bookings ADD COLUMN unit_price_kobo INTEGER");
}

const holdDurationMs = 10 * 60 * 1000;
if (!bookingColumns.some(column => column.name === "expires_at")) {
  db.exec("BEGIN");
  try {
    db.exec("ALTER TABLE bookings ADD COLUMN expires_at INTEGER");
    db.prepare("UPDATE bookings SET expires_at = ? WHERE paid_at IS NULL AND cancelled_at IS NULL")
      .run(Date.now() + holdDurationMs);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
if (!bookingColumns.some(column => column.name === "expired_at")) {
  db.exec("ALTER TABLE bookings ADD COLUMN expired_at INTEGER");
}

const expireHolds = db.prepare(`
  UPDATE bookings SET expired_at = ?, cancelled_at = CURRENT_TIMESTAMP
  WHERE expires_at <= ? AND paid_at IS NULL AND cancelled_at IS NULL
`);
const offerDurationMs = 5 * 60 * 1000;
db.exec(`
  CREATE TABLE IF NOT EXISTS waitlist (
    id INTEGER PRIMARY KEY,
    event_id INTEGER NOT NULL REFERENCES events(id),
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    status TEXT NOT NULL CHECK (status IN ('queued', 'offered', 'accepted', 'expired')),
    offer_expires_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS waitlist_active_attendee
  ON waitlist(event_id, account_id) WHERE status IN ('queued', 'offered');
  CREATE INDEX IF NOT EXISTS waitlist_event_order ON waitlist(event_id, status, id);
`);

const seatsAvailable = `events.capacity - COALESCE(
  (SELECT SUM(quantity) FROM bookings WHERE event_id = events.id AND cancelled_at IS NULL), 0
) - (SELECT COUNT(*) FROM waitlist WHERE event_id = events.id AND status = 'offered')`;

const expireOffers = db.prepare("UPDATE waitlist SET status = 'expired' WHERE status = 'offered' AND offer_expires_at <= ?");
const offerSeats = db.prepare(`
  WITH eligible AS (
    SELECT waitlist.id, ${seatsAvailable} AS available,
           ROW_NUMBER() OVER (PARTITION BY waitlist.event_id ORDER BY waitlist.id) AS position
    FROM waitlist JOIN events ON events.id = waitlist.event_id
    WHERE events.published=1 AND waitlist.status = 'queued'
  )
  UPDATE waitlist SET status = 'offered', offer_expires_at = ?
  WHERE id IN (SELECT id FROM eligible WHERE position <= available)
`);
const checkEventAvailability = db.prepare(`SELECT ${seatsAvailable} AS seats_left FROM events WHERE published=1 AND id = ?`);
const joinWaitlist = db.prepare(`
  INSERT OR IGNORE INTO waitlist (event_id, account_id, status)
  SELECT events.id, ?, 'queued' FROM events WHERE published=1 AND id = ? AND (${seatsAvailable}) <= 0
`);
const getWaitlist = db.prepare(`
  SELECT waitlist.id, waitlist.status, waitlist.offer_expires_at, events.title
  FROM waitlist JOIN events ON events.id = waitlist.event_id
  WHERE waitlist.account_id = ? AND waitlist.status IN ('queued', 'offered', 'expired')
  ORDER BY waitlist.id DESC
`);
const markOfferAccepted = db.prepare(`
  UPDATE waitlist SET status = 'accepted'
  WHERE id = ? AND account_id = ? AND status = 'offered' AND offer_expires_at > ? AND event_id IN (SELECT id FROM events WHERE published=1)
  RETURNING event_id
`);
const convertOfferToBooking = db.prepare(`
  INSERT INTO bookings (event_id, quantity, account_id, unit_price_kobo, expires_at)
  SELECT id, 1, ?, price_kobo, ? FROM events WHERE id = ?
`);

function acceptOffer(id, accountId, now) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const offer = markOfferAccepted.get(id, accountId, now);
    if (!offer) {
      db.exec("COMMIT");
      return null;
    }
    const booking = convertOfferToBooking.run(accountId, now + holdDurationMs, offer.event_id);
    if (booking.changes !== 1) throw new Error("Offer event not found");
    db.exec("COMMIT");
    return booking.lastInsertRowid;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function releaseExpired(now = Date.now()) {
  db.exec("BEGIN IMMEDIATE");
  try {
    expireHolds.run(now, now);
    expireOffers.run(now);
    offerSeats.run(now + offerDurationMs);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
setInterval(releaseExpired, 30_000).unref();

if (!bookingColumns.some(column => column.name === "refund_kobo")) {
  db.exec("ALTER TABLE bookings ADD COLUMN refund_kobo INTEGER CHECK (refund_kobo >= 0)");
}

const { checkIn } = setupCheckIn(db, ticketSecret);

const dashboard = require("./dashboard").setupDashboard(db, accounts, escapeText, formatNaira);
const updates = require("./updates").setupUpdates(db,accounts,escapeText);
const listStaffEvents = db.prepare(`
  SELECT events.id, events.title
  FROM staff_assignments
  JOIN events ON events.id = staff_assignments.event_id
  WHERE staff_assignments.account_id = ?
  ORDER BY events.date, events.id
`);

const saveRefund = db.prepare(`
  UPDATE bookings SET cancelled_at = CURRENT_TIMESTAMP, refund_kobo = ?
  WHERE id = ? AND account_id = ? AND paid_at IS NOT NULL AND cancelled_at IS NULL AND checked_in_at IS NULL
`);

function formatNaira(kobo) {
  return "₦" + (kobo / 100n).toLocaleString("en-NG") + "." + String(kobo % 100n).padStart(2, "0");
}

function quoteRefund(date, total, now = Date.now()) {
  const midnightUtc = Date.parse(date + "T00:00:00Z");
  if (!Number.isFinite(midnightUtc) || new Date(midnightUtc).toISOString().slice(0, 10) !== date) return null;
  const timeLeft = midnightUtc - 60 * 60 * 1000 - now;
  const day = 24 * 60 * 60 * 1000;
  if (timeLeft <= 0) return null;
  const percent = timeLeft >= 7 * day ? 100 : timeLeft >= 2 * day ? 50 : 0;
  return { percent, kobo: total * BigInt(percent) / 100n };
}

const findCheckout = db.prepare(`
  SELECT bookings.category, bookings.quantity, bookings.cancelled_at, bookings.paid_at, bookings.expires_at, bookings.expired_at, bookings.checked_in_at, events.title, events.venue, events.date,
         CAST(bookings.refund_kobo AS TEXT) AS refund_amount,
         COALESCE(bookings.unit_price_kobo, events.price_kobo) AS price_kobo
  FROM bookings JOIN events ON events.id = bookings.event_id
  WHERE bookings.id = ? AND bookings.account_id = ?
`);

const markPaid = db.prepare(`
  UPDATE bookings SET paid_at = CURRENT_TIMESTAMP
  WHERE id = ? AND account_id = ? AND cancelled_at IS NULL AND paid_at IS NULL AND expires_at > ?
`);

const listTickets = db.prepare(`
  SELECT bookings.category, bookings.id, bookings.event_id, bookings.quantity, bookings.cancelled_at, bookings.paid_at, bookings.expired_at, bookings.checked_in_at, events.title, events.venue, events.date, CAST(bookings.refund_kobo AS TEXT) AS refund_amount
  FROM bookings JOIN events ON events.id = bookings.event_id
  WHERE bookings.account_id = ?
  ORDER BY bookings.id DESC
`);

function escapeText(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const cancelBooking = db.prepare(`
  UPDATE bookings
  SET cancelled_at = CURRENT_TIMESTAMP
  WHERE id = ? AND account_id = ? AND cancelled_at IS NULL AND paid_at IS NULL
`);

const bookEvent = db.prepare(`
  INSERT INTO bookings (event_id, quantity, account_id, unit_price_kobo, expires_at, category)
  SELECT events.id, ?, ?, COALESCE(t.price,events.price_kobo), ?, COALESCE(t.name,'Regular')
  FROM events LEFT JOIN ticket_categories t ON t.event_id=events.id AND t.id=?
  WHERE events.id = ? AND events.published=1 AND (?=0 OR t.id IS NOT NULL)
    AND ? <= (${seatsAvailable})
`);
createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  releaseExpired();

  if (request.method === "GET" && url.pathname === "/assets/jsqr.js") {
    const jsqr = readFileSync(require.resolve("jsqr"));
    response.writeHead(200, {
      "Content-Type": "text/javascript; charset=utf-8",
      "X-Content-Type-Options": "nosniff"
    });
    response.end(jsqr);
    return;
  }

  const cookie = request.headers.cookie;
  if (url.pathname === "/mobile.css") {
    response.writeHead(200,{"Content-Type":"text/css; charset=utf-8","Cache-Control":"no-cache"});
    return response.end(readFileSync(join(__dirname,"mobile.css")));
  }
  if (url.pathname === "/owner/reset-password") {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    const configuredEmail = (process.env.OWNER_EMAIL || "").trim().toLowerCase();
    const configuredToken = process.env.OWNER_RECOVERY_TOKEN || "";
    const renderOwnerReset = (message = "", status = 200) => {
      response.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Owner password reset</title><link rel="stylesheet" href="/mobile.css"><style>body{min-height:100vh;background:radial-gradient(ellipse at top left,#95112d,transparent 68%),#300410;color:#ffda86;font:16px/1.5 system-ui}main{max-width:620px;margin:40px auto;padding:28px}form,label{display:grid;gap:10px}form{gap:16px;margin-top:24px}input,button{box-sizing:border-box;width:100%;padding:13px;border:1px solid #dfa953;border-radius:10px;background:#380616;color:#ffe3a4;font:inherit}button{background:#ffd278;color:#410416;font-weight:bold;cursor:pointer}a{color:inherit}</style></head><body><main><p><a href="/login">← Sign in</a></p><h1>Owner password reset</h1>${message ? `<p role="alert">${escapeText(message)}</p>` : ""}<p>Use the private reset key saved in your hosting settings and choose a new password.</p><form method="post" action="/owner/reset-password"><label>Email<input name="email" type="email" autocomplete="username" required></label><label>Private reset key<input name="key" type="password" autocomplete="off" required></label><label>New password<input name="password" type="password" minlength="8" maxlength="256" autocomplete="new-password" required></label><label>Confirm new password<input name="confirm" type="password" minlength="8" maxlength="256" autocomplete="new-password" required></label><button type="submit">Set new password</button></form></main></body></html>`);
    };
    if (!configuredEmail || configuredToken.length < 32) {
      return renderOwnerReset("Owner password reset is not enabled. The app owner must set OWNER_EMAIL and a private OWNER_RECOVERY_TOKEN in the hosting settings.", 503);
    }
    if (request.method === "GET") return renderOwnerReset();
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "GET, POST" });
      return response.end("Method not allowed.");
    }
    if (request.headers["sec-fetch-site"] === "cross-site" ||
        (request.headers.origin && !["http://" + request.headers.host, "https://" + request.headers.host].includes(request.headers.origin))) {
      return renderOwnerReset("Request blocked. Please open this form from the app website.", 403);
    }
    let body = "";
    let bodyLength = 0;
    request.setEncoding("utf8");
    for await (const chunk of request) {
      bodyLength += Buffer.byteLength(chunk);
      if (bodyLength <= 8192) body += chunk;
    }
    if (bodyLength > 8192) return renderOwnerReset("The form was too large. Please try again.", 413);
    const fields = new URLSearchParams(body);
    const email = (fields.get("email") || "").trim().toLowerCase();
    const key = fields.get("key") || "";
    const password = fields.get("password") || "";
    const confirm = fields.get("confirm") || "";
    const state = db.prepare("SELECT consumed_at FROM owner_recovery_state WHERE id=1").get();
    const savedDigest = createHash("sha256").update(configuredToken).digest();
    const submittedDigest = createHash("sha256").update(key).digest();
    const keyMatches = timingSafeEqual(savedDigest, submittedDigest);
    const account = db.prepare("SELECT id FROM accounts WHERE email=? AND role='organizer'").get(configuredEmail);
    if (state) return renderOwnerReset("This one-time reset has already been used. Sign in with the new password.", 410);
    if (password.length < 8 || password.length > 256 || password !== confirm) {
      return renderOwnerReset("Enter matching passwords between 8 and 256 characters.", 400);
    }
    if (!keyMatches || email !== configuredEmail || !account) {
      return renderOwnerReset("The email or private reset key is incorrect.", 400);
    }
    const salt = randomBytes(16).toString("hex");
    const hash = scryptSync(password, salt, 64).toString("hex");
    db.exec("BEGIN IMMEDIATE");
    try {
      if (db.prepare("SELECT 1 FROM owner_recovery_state WHERE id=1").get()) {
        db.exec("ROLLBACK");
        return renderOwnerReset("This one-time reset has already been used. Sign in with the new password.", 410);
      }
      db.prepare("UPDATE accounts SET password_salt=?, password_hash=? WHERE id=? AND email=? AND role='organizer'").run(salt, hash, account.id, configuredEmail);
      db.prepare("DELETE FROM sessions WHERE account_id=?").run(account.id);
      db.prepare("INSERT INTO app_owner (id, account_id) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET account_id=excluded.account_id").run(account.id);
      db.prepare("INSERT INTO owner_recovery_state (id, consumed_at) VALUES (1, ?)").run(Date.now());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return renderOwnerReset("Password changed. Sign in with your new password. The reset key cannot be used again.");
  }
  if (["/recovery","/forgot-password","/notifications"].includes(url.pathname)){
    try { await updates.handle(request,response,url); }
    catch(error){console.error(error);if(!response.headersSent)response.writeHead(500);response.end("Please try again.");}
    return;
  }

  if (["/dashboard","/owner/dashboard"].includes(url.pathname)) {
    try { await dashboard.handle(request,response,url); }
    catch (err) { console.error(err); response.statusCode=500; response.end("Dashboard unavailable."); }
    return;
  }
  if (url.pathname.startsWith("/support/")) {
    await handleSupport(request, response, url);
    return;
  }

  if (url.pathname === "/signup") {
    const role = url.searchParams.get("role") === "organizer" ? "organizer" : "attendee";
    let message = "";
    let status = 200;

    if (request.method === "POST") {
      let body = "";
      let length = 0;
      request.setEncoding("utf8");
      for await (const chunk of request) {
        length += Buffer.byteLength(chunk);
        if (length <= 4096) body += chunk;
      }

      const fields = new URLSearchParams(body);
      const email = fields.get("email")?.trim() ?? "";
      const password = fields.get("password") ?? "";
      if (length > 4096 || email.length > 254 ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
          password.length < 8 || password.length > 256) {
        status = 400;
        message = "Enter a valid email and a password of 8 to 256 characters.";
      } else if (!accounts.createAccount(email, password, role)) {
        status = 409;
        message = "That email already has an account. Try signing in.";
      } else {
        response.writeHead(303, { Location: "/login?registered=1" });
        response.end();
        return;
      }
    } else if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET, POST" });
      response.end();
      return;
    }

    const notice = message ? `<p role="alert">${escapeText(message)}</p>` : "";
    const content = `<main class="signup-card">
      <h1>${role === "organizer" ? "Create an organizer account" : "Join the runway"}</h1>
      ${notice}
      <form method="post" action="${role === "organizer" ? "/signup?role=organizer" : "/signup"}">
        <label for="email">Email</label>
        <input id="email" name="email" type="email" maxlength="254" autocomplete="email" required>
        <label for="password">Password (at least 8 characters)</label>
        <input id="password" name="password" type="password" minlength="8" maxlength="256" autocomplete="new-password" required>
        <button type="submit">Create ${role} account</button>
      </form>
      <p>${role === "attendee" ? "Planning events? <a href=\"/signup?role=organizer\">Create an organizer account</a>" : "Want to book tickets? <a href=\"/signup\">Create an attendee account</a>"}</p>
      <p>Already have an account? <a href="/login">Sign in</a></p>
    </main>`;
    const style = "<style>.signup-card{color:#f5ce80;background:#561026;border-radius:42px 10px;box-shadow:0 18px 60px #250611aa}.signup-card input{color:#f5ce80;background:#350817;border-color:#f5ce80}.signup-card button{color:#350817;background:#f5ce80;border-color:#f5ce80}.signup-card a{color:#f5ce80}.signup-card [role=alert]{padding:10px;border:1px solid #f5ce80;border-radius:8px}</style>";
    const page = readFileSync(join(__dirname, "login.html"), "utf8")
      .replace("<title>Sign in", "<title>Join the runway")
      .replace("</head>", style + "</head>")
      .replace(/<main>[\s\S]*?<\/main>/, () => content);
    response.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    response.end(page);
    return;
  }



  if ((request.method === "GET" && url.pathname === "/staff") ||
      (request.method === "POST" && url.pathname === "/staff/check-in")) {
    const staff = accounts.currentAccount(cookie);
    if (!staff) {
      response.writeHead(303, { Location: "/login" });
      response.end();
      return;
    }
    if (staff.role !== "staff") {
      response.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Sign in as staff to check in tickets.");
      return;
    }

    let result = "";
    if (request.method === "POST") {
      let body = "";
      let length = 0;
      for await (const chunk of request) {
        length += chunk.length;
        if (length <= 2048) body += chunk;
      }
      const form = new URLSearchParams(body);
      const eventId = Number(form.get("eventId"));
      const code = form.get("code")?.trim() ?? "";
      result = length <= 2048 && Number.isSafeInteger(eventId) && eventId > 0
        ? checkIn(staff.id, eventId, code)
        : "Choose an event and enter a ticket code.";
    }

    const events = listStaffEvents.all(staff.id);
    const options = events.map(event =>
      `<option value="${event.id}">${escapeText(event.title)}</option>`
    ).join("");
    const message = result || (events.length ? "" : "No events assigned yet.");
    const page = readFileSync(join(__dirname, "staff.html"), "utf8")
      .replace("<!-- assigned-events -->", () => options)
      .replace("<!-- check-in-result -->", () =>
        message ? `<p role="status">${escapeText(message)}</p>` : ""
      );

    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store"
    });
    response.end(page);
    return;
  }


  if (request.method === "POST" && url.pathname === "/login") {
    let body = "";
    let length = 0;
    request.setEncoding("utf8");
    for await (const chunk of request) {
      length += Buffer.byteLength(chunk);
      if (length <= 8192) body += chunk;
    }

    const fields = new URLSearchParams(body);
    const email = fields.get("email") ?? "";
    const password = fields.get("password") ?? "";
    const account = length <= 8192 && email.length <= 254 && password.length <= 256
      ? await accounts.signIn(email, password)
      : null;

    if (!account) {
      response.writeHead(303, { Location: "/login?error=1" });
      response.end();
      return;
    }

    const configuredOwnerEmail = (process.env.OWNER_EMAIL || "").trim().toLowerCase();
    if (account.role === "organizer" && configuredOwnerEmail && email.trim().toLowerCase() === configuredOwnerEmail) {
      db.prepare("INSERT INTO app_owner (id, account_id) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET account_id = excluded.account_id").run(account.id);
    }
    accounts.endSession(cookie);
    response.writeHead(303, { Location: account.role === "attendee" ? "/" : "/account", "Set-Cookie": accounts.startSession(account.id) });
    response.end();
    return;
  }

  if (request.method === "POST" && url.pathname === "/logout") {
    response.writeHead(303, { Location: "/login", "Set-Cookie": accounts.endSession(cookie) });
    response.end();
    return;
  }

  if (url.pathname === "/owner/login-graphics") {
    const owner = accounts.currentAccount(cookie);
    if (!owner) {
      response.writeHead(303, { Location: "/login" });
      response.end();
      return;
    }
    if (!owner.is_owner) {
      response.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Only the app owner can choose login graphics.");
      return;
    }

    if (request.method === "POST") {
      let body = "";
      let length = 0;
      for await (const chunk of request) {
        length += chunk.length;
        if (length <= 4096) body += chunk;
      }
      const ids = [...new Set(new URLSearchParams(body).getAll("event"))].map(Number);
      const eligible = new Set(listAvailableFlyers.all().map(event => event.id));
      if (length > 4096 || ids.length > 5 || !ids.every(id => Number.isSafeInteger(id) && eligible.has(id))) {
        response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Choose up to five events that have a flyer.");
        return;
      }

      db.exec("BEGIN");
      try {
        db.exec("DELETE FROM featured_login_flyers");
        for (const id of ids) addFeaturedFlyer.run(id);
        db.exec("COMMIT");
      } catch {
        db.exec("ROLLBACK");
        response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Could not save the selected flyers. Try again.");
        return;
      }
      response.writeHead(303, { Location: "/owner/login-graphics?saved=1" });
      response.end();
      return;
    }

    if (request.method === "GET") {
      const selected = new Set(listFeaturedFlyers.all().map(event => event.id));
      const events = listAvailableFlyers.all();
      const options = events.map(event =>
        `<label class="flyer-choice"><img src="/api/events/${event.id}/flyer" alt="" loading="lazy"><span>${escapeText(event.title)}</span><input type="checkbox" name="event" value="${event.id}" ${selected.has(event.id) ? "checked" : ""}></label>`
      ).join("");
      const form = events.length
        ? `<form method="post" action="/owner/login-graphics"><p>Choose up to five flyers to show on the public login page.</p><div class="flyer-choices">${options}</div><button type="submit">Save login graphics</button></form>`
        : "<p>Flyers will appear here after organizers upload them to their events.</p>";
      const status = url.searchParams.has("saved") ? '<p role="status">Login graphics saved.</p>' : "";
      const content = `<main class="owner-graphics"><h1>Login graphics</h1>${status}${form}<p><a href="/account">Your account</a> · <a href="/login">Preview login page</a></p></main>`;
      const style = "<style>.owner-graphics{width:min(100%,750px)}.flyer-choices{display:grid;gap:12px}.flyer-choice{display:grid;grid-template-columns:76px 1fr auto;align-items:center;gap:12px;padding:9px;border:1px solid #dfbc81;border-radius:12px;background:#faebd4;overflow-wrap:anywhere}.flyer-choice img{width:76px;height:68px;object-fit:contain;border-radius:6px;background:#390916}.flyer-choice input{width:22px;height:22px;accent-color:#9c193c}</style>";
      const page = readFileSync(join(__dirname, "login.html"), "utf8")
        .replace("<title>Sign in", "<title>Login graphics")
        .replace("</head>", style + "</head>")
        .replace(/<main>[\s\S]*?<\/main>/, () => content);
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(page);
      return;
    }

    response.writeHead(405, { Allow: "GET, POST" });
    response.end();
    return;
  }

  if (["/account", "/organizer", "/tickets"].includes(url.pathname)) {
    const account = accounts.currentAccount(cookie);
    if (!account) {
      response.writeHead(303, { Location: "/login" });
      response.end();
      return;
    }

    if (url.pathname === "/organizer" && account.role !== "organizer") {
      response.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Sign in as an organizer to publish events.");
      return;
    }

    if (request.method === "GET" && url.pathname === "/tickets") {
      if (account.role !== "attendee") {
        response.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Sign in as an attendee to see your tickets.");
        return;
      }

      const loginPage = readFileSync(join(__dirname, "login.html"), "utf8");
      const tickets = listTickets.all(account.id);
      const items = tickets.map(ticket => {
        const state = ticket.refund_amount !== null && ticket.refund_amount !== "0" ? "Refunded" : ticket.expired_at ? "Expired" : ticket.cancelled_at ? "Cancelled" : ticket.checked_in_at ? "Checked in" : ticket.paid_at ? "Paid" : "Awaiting payment";
        const payLink = ticket.cancelled_at && ticket.refund_amount === null ? "" : `<a href="/checkout?booking=BOOK-${ticket.id}">${ticket.paid_at ? "View receipt" : "Go to checkout"}</a>`;
        const code = ticket.paid_at && !ticket.cancelled_at
          ? makeTicketCode(ticket.id, ticket.event_id, ticketSecret)
          : "";
        const ticketCode = code
          ? `<details><summary>Show QR ticket</summary><img src="${makeQrImage(code)}" alt="QR code for this ticket" style="display:block;max-width:100%;height:auto;margin:12px 0"><code style="overflow-wrap:anywhere">${code}</code></details>`
          : "";
        return `<li class="pass"><div class="pass-title"><h2>${escapeText(ticket.title)}</h2><p>${escapeText(ticket.venue)} · ${escapeText(ticket.date)}</p><p>${escapeText(ticket.category)} · ${ticket.quantity} ticket(s)</p>${ticketCode}</div><div class="stub"><span>${state}</span><strong>BOOK-${ticket.id}</strong>${payLink}</div></li>`;
      });
      const listing = items.length ? `<ul class="ticket-list">${items.join("")}</ul>` : '<p class="empty">No bookings yet. <a href="/">Browse events</a> to book your first ticket.</p>';
      const count = tickets.length + (tickets.length === 1 ? " booking" : " bookings");
      const offers = getWaitlist.all(account.id);
      const waitlistItems = offers.map(entry => {
        const title = escapeText(entry.title);
        if (entry.status === "offered") {
          const remaining = Math.max(0, entry.offer_expires_at - Date.now());
          return `<li class="empty"><h3>${title}</h3><p>A ticket is reserved for you.</p>
            <p data-offer-ms="${remaining}">Offer expires soon.</p>
            <form method="post" action="/waitlist/${entry.id}/accept"><button type="submit">Accept ticket offer</button></form></li>`;
        }
        return `<li class="empty"><h3>${title}</h3><p>${entry.status === "queued" ? "Waiting for a ticket" : "Offer expired"}</p></li>`;
      });
      const offerClock = `<script>
        for (const clock of document.querySelectorAll("[data-offer-ms]")) {
          const starts = performance.now();
          let timer;
          function update() {
            const seconds = Math.max(0, Math.ceil((Number(clock.dataset.offerMs) - (performance.now() - starts)) / 1000));
            if (seconds === 0) {
              clock.textContent = "Offer expired. Refresh to see any new offers.";
              clock.parentElement.querySelector("button").disabled = true;
              clearInterval(timer);
              return false;
            }
            clock.textContent = "Offer expires in " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
            return true;
          }
          if (update()) timer = setInterval(update, 250);
        }
      </script>`;
      const waitlistPanel = offers.length
        ? `<section><h2 style="margin-top:24px">Waitlist</h2><ul class="ticket-list">${waitlistItems.join("")}</ul></section>${offerClock}`
        : "";
      const content = `<main><nav class="ticket-nav" aria-label="Main menu"><a href="/">Browse events</a><a href="/notifications">Notifications (${updates.unread(account.id)})</a><a href="/account">Your account</a></nav><header class="ticket-hero"><span class="ticket-star" aria-hidden="true">&#10022;</span><h1>My tickets</h1><p>${count}</p></header>${listing}${waitlistPanel}</main>`;
      const style = "\nbody { color:#fff3dd; padding:24px 18px; background:radial-gradient(ellipse at 85% 0%,#8c2444,transparent 55%),#390916; }\nmain { width:min(100%,820px); padding:0; background:none; border:0; }\n.ticket-nav { display:flex; justify-content:space-between; gap:12px; margin-bottom:20px; }\n.ticket-nav a { color:#f5ce80; font-weight:700; }\n.ticket-hero { overflow:hidden; position:relative; isolation:isolate; padding:clamp(24px,6vw,60px); border:1px solid #e2b15d; border-radius:22px; background:linear-gradient(115deg,#831b3b,#4a1024); }\n.ticket-hero h1 { font-size:clamp(3rem,9vw,5.5rem); line-height:1; margin:0; }\n.ticket-hero p { margin:10px 0 0; color:#f5ce80; }\n.ticket-star { position:absolute; z-index:-1; top:15%; right:7%; display:grid; place-items:center; width:clamp(90px,27vw,200px); height:70%; color:#ffdfa4; font-size:clamp(2.5rem,9vw,6rem); border:1px dashed #f5ce8080; border-radius:20px; rotate:-13deg; animation:glimmer 4s ease-in-out infinite; }\n@keyframes glimmer { 50% { opacity:.42; transform:scale(1.1); } }\n@media(prefers-reduced-motion:reduce) { .ticket-star { animation:none; } }\n.ticket-list { list-style:none; padding:0; display:grid; gap:16px; }\n.pass { display:grid; grid-template-columns:1fr minmax(120px,27%); background:#fff7eb; color:#481222; border:1px solid #e2b15d; border-radius:16px; overflow:hidden; }\n.pass-title,.stub { padding:18px; min-width:0; overflow-wrap:anywhere; }\n.pass h2 { margin:0; font: bold 1.65rem Georgia,serif; }\n.pass p { margin:8px 0 0; }\n.stub { display:grid; align-content:center; gap:6px; background:#f5dfb4; border-left:2px dashed #c89b55; }\n.stub strong { font-family:monospace; }\n.empty { background:#fff7eb; color:#481222; border-radius:16px; padding:20px; margin-top:18px; }\n@media(max-width:500px) { .pass { grid-template-columns:1fr; } .stub { border-left:0; border-top:2px dashed #c89b55; } .ticket-star { opacity:.5; } }\n";
      const page = loginPage.replace("<title>Sign in", "<title>My tickets").replace("</style>", () => style + "</style>").replace(/<main>[\s\S]*?<\/main>/, () => content);
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(page);
      return;
    }

    if (request.method === "GET" && url.pathname === "/account") {
      const accountPage = readFileSync(join(__dirname, "login.html"), "utf8");
      const firstAction = {
        organizer: ["/organizer", "Create an event", "Add event details, set ticket capacity, and upload a flyer."],
        attendee: ["/tickets", "My tickets", "View bookings, receipts, QR tickets, and waitlist offers."],
        staff: ["/staff", "Staff check-in", "Check tickets for your assigned events."]
      }[account.role];
      const actions = [firstAction, ["/", "Browse events", "See the lineup and event flyers."]];
      if (account.role === "organizer") actions.splice(1, 0, ["/organizer#mine", "My events", "View your listings and edit event names and venues."]);
      if (account.role==="organizer") actions.unshift(["/dashboard","Event dashboard","Track sales, manage staff and set ticket categories."]);
      if (account.is_owner) actions.unshift(["/owner/dashboard","Owner dashboard","Platform activity, reports and live chats."]);
      const unread=updates.unread(account.id);
      if(account.role==="attendee") actions.splice(1,0,["/notifications","Notifications"+(unread?" ("+unread+")":""),"Booking confirmations, refunds and waitlist offers."]);
      actions.push(["/recovery","Recovery code","Save a private code for resetting your password."]);
      actions.push(["/support/report", "Report an issue", "Tell customer service what went wrong."]);
      actions.push(["/support/chat", "Live chat", "Send customer service a message and see replies here."]);
      if (account.is_owner) {
        actions.push(["/owner/login-graphics", "Login graphics", "Choose the flyers featured in the sign-in reel."]);
        actions.push(["/support/inbox", "Support inbox", "Read issue reports and reply to customers."]);
      }

      const cards = actions.map(([href, title, description]) =>
        `<a class="account-card" href="${href}"><strong>${title}</strong><span aria-hidden="true">→</span><small>${description}</small></a>`
      ).join("");
      const content = `<main class="account-hub">
        <header class="account-banner">
          <h1>Your account</h1>
          <p>Signed in as <strong>${account.role}</strong>.</p>
          <p class="account-email">${escapeText(account.email)}</p>
        </header>
        <nav class="account-actions" aria-label="Account actions">${cards}</nav>
        <form class="account-signout" method="post" action="/logout"><button type="submit">Sign out</button></form>
      </main>`;
      const style = "<style>\n  body:has(.account-hub) {\n    color: #ffdfa0;\n    background: radial-gradient(ellipse at 85% 0%, #9c244a, transparent 46%), #360915;\n  }\n  .account-hub { width: min(100%, 940px); padding: 0; border: 0; background: none; }\n  .account-banner {\n    min-height: 210px;\n    display: grid;\n    align-content: center;\n    position: relative;\n    isolation: isolate;\n    padding: clamp(24px, 5vw, 48px);\n    border: 1px solid #e7b966;\n    border-radius: 24px 24px 9px 9px;\n    background: repeating-linear-gradient(135deg, #f5ce800b 0 1px, transparent 1px 20px),\n                linear-gradient(120deg, #7c1636, #491126 73%, #741532);\n    overflow: hidden;\n  }\n  .account-banner::after {\n    content: \"✦\";\n    position: absolute;\n    z-index: -1;\n    right: 4%;\n    top: 50%;\n    transform: translateY(-50%);\n    font: clamp(5rem, 17vw, 11rem)/1 Georgia, serif;\n    color: #f5ce8041;\n  }\n  .account-banner h1 { margin: 0 0 13px; font: 400 clamp(2.65rem, 7vw, 5.25rem)/.98 Georgia, serif; }\n  .account-banner p { margin: 4px 0; overflow-wrap: anywhere; }\n  .account-email { color: #f2c88b; font-size: .92rem; }\n  .account-actions { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: 14px; margin: 18px 0; }\n  .account-card {\n    display: grid;\n    grid-template-columns: 1fr auto;\n    gap: 9px 14px;\n    align-content: center;\n    min-height: 142px;\n    padding: 20px;\n    border: 1px solid #daa858;\n    border-radius: 9px 18px 18px 18px;\n    background: #5e102b;\n    color: #ffe5ab;\n    text-decoration: none;\n    transition: background .18s, transform .18s;\n  }\n  .account-card:hover { background: #801a3b; transform: translateY(-2px); }\n  .account-card:focus-visible, .account-signout button:focus-visible { outline: 3px solid #ffdf99; outline-offset: 4px; }\n  .account-card strong { font: 1.65rem Georgia, serif; }\n  .account-card span:nth-child(2) { align-self: center; font-size: 1.3rem; }\n  .account-card small { grid-column: 1 / -1; color: #f7d698; font-size: .94rem; }\n  .account-signout { display: flex; justify-content: flex-end; }\n  .account-signout button { width: auto; min-height: 44px; margin: 0; padding: 8px 18px; border-color: #e7b966; border-radius: 999px; background: transparent; color: #ffe3a6; }\n  .account-signout button:hover { background: #651631; }\n  @media (prefers-reduced-motion: reduce) { .account-card { transition: none; } .account-card:hover { transform: none; } }\n</style>";
      const page = accountPage.replace("<title>Sign in", "<title>Your account")
        .replace("</head>", style + "</head>")
        .replace(/<main>[\s\S]*?<\/main>/, () => content);
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(page);
      return;
    }
  }


  if ((request.method === "GET" && url.pathname === "/checkout") ||
      (request.method === "POST" && ["/pay", "/refund"].includes(url.pathname))) {
    const attendee = accounts.currentAccount(cookie);
    if (!attendee) {
      response.writeHead(303, { Location: "/login" });
      response.end();
      return;
    }
    if (attendee.role !== "attendee") {
      response.writeHead(403);
      response.end("Sign in as an attendee to use checkout.");
      return;
    }

    let fields = url.searchParams;
    if (request.method === "POST") {
      let body = "";
      let length = 0;
      for await (const chunk of request) {
        length += chunk.length;
        if (length <= 2048) body += chunk;
      }
      fields = new URLSearchParams(length <= 2048 ? body : "");
    }
    const ref = /^BOOK-([1-9]\d*)$/.exec(fields.get("booking") ?? "");
    const bookingId = ref ? Number(ref[1]) : NaN;
    releaseExpired();
    const booking = Number.isSafeInteger(bookingId) ? findCheckout.get(bookingId, attendee.id) : null;
    if (!booking || (booking.cancelled_at && !booking.expired_at && booking.refund_amount === null)) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("This booking is unavailable. Check My tickets.");
      return;
    }

    const reference = "BOOK-" + bookingId;
    const checkout = "/checkout?booking=" + reference;
    const total = BigInt(booking.price_kobo) * BigInt(booking.quantity);
    const quote = booking.paid_at && !booking.cancelled_at && !booking.checked_in_at ? quoteRefund(booking.date, total) : null;
    if (request.method === "POST" && url.pathname === "/refund") {
      if (booking.refund_amount !== null) {
        response.writeHead(303, { Location: checkout });
        response.end();
        return;
      }
      if (!quote) {
        response.writeHead(409, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("This booking is no longer eligible for cancellation.");
        return;
      }
      if (fields.get("quoted") !== String(quote.kobo)) {
        response.writeHead(303, { Location: checkout + "&refund=1&updated=1" });
        response.end();
        return;
      }
      saveRefund.run(quote.kobo, bookingId, attendee.id);
      response.writeHead(303, { Location: checkout });
      response.end();
      return;
    }


    if (request.method === "POST") {
      if (booking.expired_at) {
        response.writeHead(410, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Your booking expired. Return to events to book again.");
        return;
      }
      if (booking.paid_at) {
        response.writeHead(303, { Location: checkout });
        response.end();
        return;
      }
      const card = fields.get("card");
      if (card !== "success" && card !== "declined") {
        response.writeHead(400);
        response.end("Choose a test card.");
        return;
      }
      if (card === "success" && markPaid.run(bookingId, attendee.id, Date.now()).changes === 0) {
        releaseExpired();
        response.writeHead(410, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Your booking expired. Return to events to book again.");
        return;
      }
      response.writeHead(303, { Location: checkout + (card === "declined" ? "&declined=1" : "") });
      response.end();
      return;
    }

    const amount = formatNaira(total);
    const refunded = booking.refund_amount !== null;
    const status = refunded
      ? `<p role="status"><strong>Booking cancelled. Mock refund: ${formatNaira(BigInt(booking.refund_amount))}.</strong></p>`
      : booking.paid_at
        ? '<p role="status"><strong>Payment confirmed.</strong></p>'
        : booking.expired_at
          ? '<p role="status"><strong>Booking expired. Your tickets were released.</strong></p>'
          : fields.has("declined") ? '<p role="alert">Test card declined. Choose another card and try again.</p>' : "";
    const countdown = booking.paid_at || booking.expired_at ? ""
      : `<p class="hold-countdown" data-remaining-ms="${Math.max(0, booking.expires_at - Date.now())}">Time to pay</p>`;
    let refundPanel = "";
    if (quote && fields.has("refund")) {
      const change = fields.has("updated") ? '<p role="status">The refund amount changed. Review it before confirming.</p>' : "";
      refundPanel = `<section><h2>Refund preview</h2>${change}
        <p>Mock refund: <strong>${formatNaira(quote.kobo)} (${quote.percent}%)</strong></p>
        <p>Confirming releases your tickets.</p>
        <form method="post" action="/refund">
          <input type="hidden" name="booking" value="${reference}">
          <input type="hidden" name="quoted" value="${quote.kobo}">
          <button type="submit">Confirm cancellation</button>
        </form>
        <p><a href="${checkout}">Keep my booking</a></p></section>`;
    } else if (quote) {
      refundPanel = `<p><a href="${checkout}&amp;refund=1">Preview refund</a></p>`;
    } else if (booking.paid_at && !refunded) {
      refundPanel = booking.checked_in_at ? "<p>This ticket has been checked in.</p>" : "<p>Refunds are unavailable after the event starts.</p>";
    }
    const summary = `<section><h2>${escapeText(booking.title)}</h2><p>${escapeText(booking.venue)} · ${escapeText(booking.date)}</p><p>${reference} · ${escapeText(booking.category)} · ${booking.quantity} ticket(s)</p><p><strong>Total: ${amount}</strong></p>${countdown}${status}</section>${refundPanel}`;
    let page = readFileSync(join(__dirname, "checkout.html"), "utf8")
      .replace("<!-- booking-summary -->", () => summary);
    if (booking.paid_at || booking.expired_at) {
      page = page.replace(/<form method="post" action="\/pay">[\s\S]*?<\/form>/, "");
    } else {
      page = page.replace("<!-- booking-reference -->", `<input type="hidden" name="booking" value="${reference}">`);
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store" });
    response.end(page);
    return;
  }

  const joinPath = /^\/api\/waitlist\/([1-9]\d*)$/.exec(url.pathname);
  const offerPath = /^\/waitlist\/([1-9]\d*)\/accept$/.exec(url.pathname);
  if (request.method === "POST" && (joinPath || offerPath)) {
    const attendee = accounts.currentAccount(cookie);
    const answer = (code, message) => {
      response.writeHead(code, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(message);
    };
    if (attendee?.role !== "attendee") {
      answer(attendee ? 403 : 401, "Sign in as an attendee to use the waitlist.");
      return;
    }

    const id = Number((joinPath || offerPath)[1]);
    if (!Number.isSafeInteger(id)) {
      answer(404, "Could not find this event or offer.");
      return;
    }

    if (joinPath) {
      if (joinWaitlist.run(attendee.id, id).changes === 1) {
        answer(201, "You joined the waitlist. Check My tickets for an offer.");
      } else {
        const event = checkEventAvailability.get(id);
        if (!event) answer(404, "This event was not found.");
        else if (event.seats_left > 0) answer(409, "Tickets are available now. Refresh the page to book.");
        else answer(409, "You are already on this waitlist. Check My tickets.");
      }
      return;
    }

    const now = Date.now();
    releaseExpired(now);
    const bookingId = acceptOffer(id, attendee.id, now);
    if (!bookingId) {
      answer(410, "This offer is unavailable or has expired. Check My tickets.");
      return;
    }
    response.writeHead(303, { Location: "/checkout?booking=BOOK-" + bookingId });
    response.end();
    return;
  }

  const cancelPath = /^\/api\/bookings\/BOOK-([1-9]\d*)\/cancel$/.exec(url.pathname);
  const bookingAction = request.method === "POST" && (cancelPath || url.pathname === "/api/bookings");
  const attendee = bookingAction ? accounts.currentAccount(cookie) : null;
  if (bookingAction && attendee?.role !== "attendee") {
    response.writeHead(attendee ? 403 : 401, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Sign in as an attendee to book or cancel tickets.");
    return;
  }

  if (request.method === "POST" && cancelPath) {
    const bookingId = Number(cancelPath[1]);
    const booking = Number.isSafeInteger(bookingId) ? findCheckout.get(bookingId, attendee.id) : null;
    if (booking?.paid_at && !booking.cancelled_at) {
      response.writeHead(409, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("This booking is paid. A refund is required to cancel it.");
      return;
    }
    const cancelled = booking && cancelBooking.run(bookingId, attendee.id).changes === 1;

    response.writeHead(cancelled ? 200 : 404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end(cancelled
      ? `BOOK-${bookingId} cancelled. Tickets are available again.`
      : "That booking could not be found or was already cancelled.");
    return;
  }
    if (request.method === "POST" && url.pathname === "/api/bookings") {
    let body = "";
    for await (const chunk of request) body += chunk;

    const form = new URLSearchParams(body);
    const eventId = Number(form.get("eventId"));
    const quantity = Number(form.get("quantity"));

    if (!Number.isSafeInteger(eventId) || eventId < 1 ||
        !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10) {
      response.writeHead(400);
      response.end("Choose an event and enter 1 to 10 tickets.");
      return;
    }

    const now = Date.now();
    releaseExpired(now);
    const tier = Number(form.get("tier") ?? 0);
    if(!Number.isSafeInteger(tier)||tier<0){response.writeHead(400);return response.end("Invalid category.");}
    const booking = bookEvent.run(quantity, attendee.id, now + holdDurationMs, tier, eventId, tier, quantity);
    if (booking.changes === 0) {
      response.writeHead(409);
      response.end("This event or category is unavailable. Refresh to see current tickets.");
      return;
    }

    response.writeHead(201);
    response.end(`Booking confirmed. Reference: BOOK-${booking.lastInsertRowid}`);
    return;
  }
    if (request.method === "GET" && url.pathname === "/api/events") {
    const events = db.prepare(`
      SELECT id, title, venue, date, price_kobo, capacity,
             CASE WHEN flyer_data IS NOT NULL THEN '/api/events/' || id || '/flyer' END AS flyer_url,
             ${seatsAvailable} AS seats_left
      FROM events WHERE published=1
      ORDER BY date, id
    `).all();
    for(const event of events) event.categories=dashboard.categories(event.id);

    response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(events));
    return;
  }

  const flyerPath = /^\/api\/events\/([1-9]\d*)\/flyer$/.exec(url.pathname);
  if (request.method === "GET" && flyerPath) {
    const eventId = Number(flyerPath[1]);
    const data = Number.isSafeInteger(eventId) ? findFlyer.get(eventId)?.flyer_data : null;
    const flyer = data && readFlyer(data);
    if (!flyer) {
      response.writeHead(404);
      response.end("Flyer not found");
      return;
    }

    response.writeHead(200, { "Content-Type": flyer.type, "X-Content-Type-Options": "nosniff" });
    response.end(flyer.bytes);
    return;
  }

  if (request.method === "POST" && url.pathname === "/organizer") {
    let body = "";
    let received = 0;
    request.setEncoding("utf8");
    for await (const chunk of request) {
      received += Buffer.byteLength(chunk);
      if (received <= 5 * 1024 * 1024) body += chunk;
    }

    if (received > 5 * 1024 * 1024) {
      response.writeHead(413, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Choose a picture up to 1 MB.");
      return;
    }

    const form = new URLSearchParams(body);
    const title = form.get("title")?.trim();
    const venue = form.get("venue")?.trim();
    const organizer = accounts.currentAccount(cookie);
    if (organizer?.role !== "organizer") {
      response.writeHead(403);
      return response.end("Please sign in as an organizer.");
    }
    if (form.has("edit_id")) {
      if (!title || !venue || !/^[1-9][0-9]*$/.test(form.get("edit_id"))) {
        response.writeHead(400);
        return response.end("Enter an event name and venue.");
      }
      if (!editListing.run(title, venue, form.get("edit_id"), organizer.id).changes) {
        response.writeHead(404);
        return response.end("Event unavailable.");
      }
      response.writeHead(303, { Location: "/organizer?updated=1#mine" });
      return response.end();
    }
    const date = form.get("date");
    const price = Number(form.get("price"));
    const capacity = Number(form.get("capacity"));

    if (!title || !venue || !date || !form.get("price") ||
        !Number.isSafeInteger(price * 100) || price < 0 ||
        !Number.isSafeInteger(capacity) || capacity < 1) {
      response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Check your event details, then go back and try again.");
      return;
    }

    const flyerData = form.get("flyer_data") || null;
    if (flyerData && (flyerData.length > 1_400_000 || !readFlyer(flyerData))) {
      response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Choose a JPG, PNG, or WebP picture up to 1 MB.");
      return;
    }

    saveEvent.run(title, venue, date, price * 100, capacity, flyerData, organizer.id);
    response.writeHead(303, { Location: "/organizer?published=1" });
    response.end();
    return;
  }

  if (request.method === "GET" && url.pathname === "/" && !accounts.currentAccount(cookie)) {
    response.writeHead(303, { Location: "/login" });
    response.end();
    return;
  }

  const file = url.pathname === "/" ? "index.html"
    : url.pathname === "/organizer" ? "organizer.html"
    : url.pathname === "/login" ? "login.html"
    : null;

  if (!file) {
    response.writeHead(404);
    response.end("Page not found");
    return;
  }

  let page = readFileSync(join(__dirname, file), "utf8");
  if (file === "index.html") {
    response.setHeader("Cache-Control","private, no-store");
    const visitor = accounts.currentAccount(cookie);
    let links = visitor?.role === "attendee" ? "" : visitor ? '<a href="/account">Your account</a>' : '<a href="/login">Sign in</a>';
    if (visitor?.role === "organizer") links += '<a href="/organizer">Organizer</a>';
    if (visitor?.role === "attendee") {
      links += '<a href="/account">My account</a>';
      const latest = listTickets.all(visitor.id).find(ticket => !ticket.cancelled_at);
      if (latest) page = page.replace("<!-- latest-ticket -->", () => `<a class="ticket-preview" href="/tickets"><span>Latest booking</span><strong>${escapeText(latest.title)}</strong><span>BOOK-${latest.id} →</span></a>`);
    }
    page = page.replace("<!-- account-links -->", () => links);
    response.setHeader("Cache-Control", "private, no-store");
  }
  if (file === "login.html") {
    const flyerIds = listFeaturedFlyers.all().map(event => event.id).join(",");
    page = page.replace('data-flyers=""', () => 'data-flyers="' + flyerIds + '"');
    if ((process.env.OWNER_RECOVERY_TOKEN || "").length >= 32 && (process.env.OWNER_EMAIL || "").trim()) {
      page = page.replace('<p><a href="/forgot-password">Forgot password?</a></p>', '<p><a href="/forgot-password">Forgot password?</a></p><p><a href="/owner/reset-password">Reset owner password</a></p>');
    }
    response.setHeader("Cache-Control", "no-store");
  }
  if (file === "login.html" && url.searchParams.has("registered")) {
    page = page.replace("</h1>", '</h1><p role="status">Account created. You can sign in now.</p>');
  }
  if (file === "login.html" && url.searchParams.has("error")) {
    page = page.replace("</h1>", '</h1><p role="alert">Email or password was incorrect.</p>');
  }

  if (file === "organizer.html") {
    const attr = value => escapeText(value).replaceAll('"', "&quot;");
    const cards = mine.all(accounts.currentAccount(cookie).id).map(e => `
      <article>
        ${e.published && e.has_image ? '<img alt="" loading="lazy" src="/api/events/' + e.id + '/flyer">' : ''}
        <h3>${escapeText(e.title)}</h3><p>${e.published?"Published":"Unpublished"} · <a href="/dashboard#event-${e.id}">Sales, staff &amp; categories →</a></p>
        <p>${escapeText(e.venue)} · ${escapeText(e.date)}</p>
        <p>₦${(e.price_kobo / 100).toLocaleString("en-NG")} · Capacity ${e.capacity}</p>
        <details><summary>Edit details</summary>
          <form method="post" action="/organizer">
            <input type="hidden" name="edit_id" value="${e.id}">
            <label>Event name<input name="title" value="${attr(e.title)}" required></label>
            <label>Venue<input name="venue" value="${attr(e.venue)}" required></label>
            <button>Save changes</button>
          </form>
        </details>
      </article>`).join("");
    const notice = url.searchParams.has("updated") ? '<p role="status">Changes saved.</p>' : "";
    page = page.replace("<!-- listings -->", () => notice + (cards || "<p>New events you publish with this account will appear here.</p>"));
    response.setHeader("Cache-Control", "private, no-store");
  }
  if (file === "organizer.html" && url.searchParams.has("published")) {
    page = page.replace("</h1>", '</h1><p role="status">Event saved!</p>');
  }
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  response.end(page);
}).listen(Number(process.env.PORT) || 3000, process.env.HOST || (process.env.NODE_ENV === "production" ? "0.0.0.0" : "localhost"), () => {
  const host = process.env.HOST || (process.env.NODE_ENV === "production" ? "0.0.0.0" : "localhost");
  console.log("Event app listening on " + host + ":" + (process.env.PORT || 3000));
});
