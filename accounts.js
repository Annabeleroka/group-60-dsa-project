const { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } = require("node:crypto");
const { promisify } = require("node:util");

const deriveKey = promisify(scrypt);
const sessionSeconds = 8 * 60 * 60;
const hashToken = token => createHash("sha256").update(token).digest("hex");

function setupAccounts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('organizer', 'attendee', 'staff'))
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      expires_at INTEGER NOT NULL
    );
  `);

  db.exec("CREATE TABLE IF NOT EXISTS app_owner (id INTEGER PRIMARY KEY CHECK (id = 1), account_id INTEGER NOT NULL REFERENCES accounts(id))");

  const insertAccount = db.prepare(`
    INSERT OR IGNORE INTO accounts (email, password_salt, password_hash, role)
    VALUES (?, ?, ?, ?)
  `);
  const findAccount = db.prepare("SELECT * FROM accounts WHERE email = ?");
  const addSession = db.prepare("INSERT INTO sessions VALUES (?, ?, ?)");
  const dropSession = db.prepare("DELETE FROM sessions WHERE token_hash = ?");
  const removeExpired = db.prepare("DELETE FROM sessions WHERE expires_at <= ?");
  const configuredOwnerEmail = (process.env.OWNER_EMAIL || "").trim().toLowerCase();
  const lookupSession = db.prepare(`
    SELECT accounts.id, email, role,
      CASE WHEN ? <> ''
        THEN (accounts.role = 'organizer' AND lower(trim(accounts.email)) = ?)
        ELSE EXISTS (SELECT 1 FROM app_owner WHERE account_id = accounts.id)
      END AS is_owner
    FROM sessions JOIN accounts ON accounts.id = sessions.account_id
    WHERE token_hash = ? AND expires_at > ?
  `);

  function createAccount(email, password, role) {
    const salt = randomBytes(16).toString("hex");
    const hash = scryptSync(password, salt, 64).toString("hex");
    return insertAccount.run(email.trim().toLowerCase(), salt, hash, role).changes === 1;
  }

  async function signIn(email, password) {
    const account = findAccount.get(email.trim().toLowerCase());
    const enteredHash = await deriveKey(password, account?.password_salt ?? "unknown-account", 64);
    if (!account || !timingSafeEqual(enteredHash, Buffer.from(account.password_hash, "hex"))) return null;
    return { id: account.id, role: account.role };
  }

  function startSession(accountId) {
    const token = randomBytes(32).toString("hex");
    const now = Date.now();
    removeExpired.run(now);
    addSession.run(hashToken(token), accountId, now + sessionSeconds * 1000);
    return "ticket_session=" + token + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=" + sessionSeconds;
  }

  function getToken(cookie) {
    return /(?:^|;\s*)ticket_session=([a-f0-9]{64})(?=;|$)/.exec(cookie ?? "")?.[1];
  }

  function currentAccount(cookie) {
    const token = getToken(cookie);
    return token ? lookupSession.get(configuredOwnerEmail, configuredOwnerEmail, hashToken(token), Date.now()) : null;
  }

  function endSession(cookie) {
    const token = getToken(cookie);
    if (token) dropSession.run(hashToken(token));
    return "ticket_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0";
  }

  return { createAccount, signIn, startSession, currentAccount, endSession };
}

if (require.main === module) {
  const { DatabaseSync } = require("node:sqlite");
  const { join } = require("node:path");
  const db = new DatabaseSync(join(__dirname, "tickets.db"));
  const accounts = setupAccounts(db);
  if (process.argv[2] === "--reset-staff") {
    const email = "staff@runway.example";
    const account = db.prepare("SELECT id FROM accounts WHERE email = ? AND role = 'staff'").get(email);
    if (!account) {
      console.error("Run node accounts.js first to create the demo staff account.");
      process.exitCode = 1;
    } else {
      const password = "Runway-" + randomBytes(12).toString("base64url");
      const salt = randomBytes(16).toString("hex");
      const hash = scryptSync(password, salt, 64).toString("hex");
      db.exec("BEGIN");
      try {
        db.prepare("UPDATE accounts SET password_salt = ?, password_hash = ? WHERE id = ?").run(salt, hash, account.id);
        db.prepare("DELETE FROM sessions WHERE account_id = ?").run(account.id);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      console.log(email + "  " + password);
    }
  } else if (process.argv[2] === "--owner") {
    const email = process.argv[3]?.trim().toLowerCase() ?? "";
    const account = db.prepare("SELECT id FROM accounts WHERE email = ? AND role = ?").get(email, "organizer");
    if (!account) {
      console.error("Choose an existing organizer account.");
      process.exitCode = 1;
    } else {
      db.prepare("INSERT INTO app_owner (id, account_id) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET account_id = excluded.account_id").run(account.id);
      console.log("App owner set: " + email);
    }
  } else for (const role of ["organizer", "attendee", "staff"]) {
    const email = role + "@runway.example";
    const password = randomBytes(15).toString("base64url");
    if (accounts.createAccount(email, password, role)) console.log(email + "  " + password);
    else console.log(email + " already exists.");
  }
  db.close();
}

module.exports = { setupAccounts };
