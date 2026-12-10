function setupSupport(db, accounts, escapeText) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS support_threads (
      id INTEGER PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      kind TEXT NOT NULL CHECK (kind IN ('report', 'chat')),
      title TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_chat_per_account
      ON support_threads(account_id) WHERE kind = 'chat';
    CREATE TABLE IF NOT EXISTS support_messages (
      id INTEGER PRIMARY KEY,
      thread_id INTEGER NOT NULL REFERENCES support_threads(id),
      sender TEXT NOT NULL CHECK (sender IN ('customer', 'support')),
      body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS support_thread_messages ON support_messages(thread_id, id);
  `);

  const openThread = db.prepare("INSERT OR IGNORE INTO support_threads(account_id, kind, title) VALUES (?, ?, ?)");
  const addMessage = db.prepare("INSERT INTO support_messages(thread_id, sender, body) VALUES (?, ?, ?)");
  const findChat = db.prepare("SELECT id FROM support_threads WHERE account_id = ? AND kind = 'chat'");
  const findThread = db.prepare("SELECT * FROM support_threads WHERE id = ?");
  const messagesFor = db.prepare("SELECT id, sender, body FROM support_messages WHERE thread_id = ? ORDER BY id DESC LIMIT 100");
  const myReports = db.prepare("SELECT id, title FROM support_threads WHERE account_id = ? AND kind = 'report' ORDER BY id DESC");
  const inbox = db.prepare(`
    SELECT support_threads.id, title, accounts.email, kind FROM support_threads
    JOIN accounts ON accounts.id = support_threads.account_id
    ORDER BY (SELECT MAX(id) FROM support_messages WHERE thread_id = support_threads.id) DESC
  `);

  const threadLink = id => "/support/thread/" + id;
  function createThread(accountId, kind, title, message) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = openThread.run(accountId, kind, title);
      const id = result.changes ? result.lastInsertRowid : findChat.get(accountId).id;
      addMessage.run(id, "customer", message);
      db.exec("COMMIT");
      return id;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function send(response, status, body, type = "text/plain; charset=utf-8") {
    response.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
    response.end(body);
  }

  function redirect(response, location) {
    response.writeHead(303, { Location: location });
    response.end();
  }

  async function readFields(request) {
    let body = "";
    let bytes = 0;
    request.setEncoding("utf8");
    for await (const chunk of request) {
      bytes += Buffer.byteLength(chunk);
      if (bytes <= 16384) body += chunk;
    }
    return bytes <= 16384 ? new URLSearchParams(body) : null;
  }

  function page(response, title, content, status = 200) {
    send(response, status, `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeText(title)} | Group 60 DSA Project</title>
<style>
*{box-sizing:border-box}body{margin:0;padding:26px 18px;min-height:100vh;color:#ffe1a5;background:radial-gradient(ellipse at 20% 0%,#8b1d41,#360815 65%);font:16px/1.55 system-ui,sans-serif}
main{max-width:720px;margin:auto;background:#541029;border:1px solid #f5ce80;border-left:7px solid #e6b465;border-radius:8px 22px 22px 8px;padding:clamp(18px,4vw,35px)}
h1,h2{font-family:Georgia,serif;line-height:1.1;margin-top:0}h1{font-size:clamp(2.15rem,7vw,4rem)}
a{color:#ffe1a5}form{display:grid;gap:10px}input,textarea,button{min-height:44px;width:100%;padding:10px;font:inherit;border:1px solid #e6b465;border-radius:8px}
input,textarea{color:#ffe1a5;background:#350815}button{color:#350815;background:#f5ce80;font-weight:700;cursor:pointer}
nav{margin-bottom:20px}ul{padding-left:22px}li{margin-bottom:8px;overflow-wrap:anywhere}
#conversation{display:grid;gap:10px;list-style:none;padding:0;max-height:380px;overflow:auto;margin:18px 0}
.message{margin:0;max-width:min(95%,540px);padding:12px;border:1px solid #a44258;border-radius:14px;background:#3e0b1e}.message.support{justify-self:end;background:#78203c;border-color:#e6b465}
.message p{margin:4px 0 0;white-space:pre-wrap}.notice{border:1px solid #e6b465;padding:9px;border-radius:8px}.actions{display:flex;flex-wrap:wrap;gap:14px}
</style><link rel="stylesheet" href="/mobile.css"></head><body><main><nav><a href="/account">Your account</a></nav><h1>${escapeText(title)}</h1>${content}</main></body></html>`, "text/html; charset=utf-8");
  }

  function reportPage(response, user, message = "", status = 200) {
    const reports = myReports.all(user.id);
    const history = reports.length ? `<h2>Your reports</h2><ul>${reports.map(report =>
      `<li><a href="${threadLink(report.id)}">${escapeText(report.title)}</a></li>`
    ).join("")}</ul>` : "";
    page(response, "Report an issue", `
      ${message ? `<p class="notice" role="alert">${escapeText(message)}</p>` : ""}
      <form method="post" action="/support/report">
        <label for="subject">What is the issue?</label>
        <input id="subject" name="subject" maxlength="100" required>
        <label for="message">Tell us what happened</label>
        <textarea id="message" name="message" rows="5" maxlength="2000" required></textarea>
        <button type="submit">Send report</button>
      </form>${history}`, status);
  }

  function chatPage(response, message = "", status = 200) {
    page(response, "Live chat", `
      <p>Send a message to customer service. Replies appear here when someone responds.</p>
      ${message ? `<p class="notice" role="alert">${escapeText(message)}</p>` : ""}
      <form method="post" action="/support/chat">
        <label for="message">Message</label>
        <textarea id="message" name="message" rows="4" maxlength="2000" required></textarea>
        <button type="submit">Start chat</button>
      </form>`, status);
  }

  function displayThread(response, thread, isSupport, feedback = "", status = 200) {
    const from = message => message.sender === "support" ? "Customer service" : isSupport ? "Customer" : "You";
    const history = messagesFor.all(thread.id).reverse().map(message =>
      `<li class="message ${message.sender}" data-message-id="${message.id}"><strong>${from(message)}</strong><p>${escapeText(message.body)}</p></li>`
    ).join("");
    const polling = `<script>
      const conversation = document.querySelector("#conversation");
      const stream = conversation.dataset.stream;
      const customerLabel = conversation.dataset.customer;
      async function refreshMessages() {
        try {
          const response = await fetch(stream, { cache: "no-store" });
          if (!response.ok) return;
          const messages = await response.json();
          const last = conversation.lastElementChild?.dataset.messageId;
          if (String(messages.at(-1)?.id) === last) return;
          const items = messages.map(message => {
            const item = document.createElement("li");
            item.className = "message " + message.sender;
            item.dataset.messageId = message.id;
            const label = document.createElement("strong");
            label.textContent = message.sender === "support" ? "Customer service" : customerLabel;
            const body = document.createElement("p");
            body.textContent = message.body;
            item.append(label, body);
            return item;
          });
          conversation.replaceChildren(...items);
          conversation.scrollTop = conversation.scrollHeight;
        } catch {
          // Try again on the next refresh.
        }
      }
      setInterval(refreshMessages, 3000);
    </script>`;
    page(response, thread.title, `
      ${feedback ? `<p class="notice" role="status">${escapeText(feedback)}</p>` : ""}
      <p>${thread.kind === "chat" ? "Customer service chat" : "Issue report #" + thread.id}</p>
      <ul id="conversation" aria-label="Messages" data-stream="${threadLink(thread.id)}/messages" data-customer="${isSupport ? "Customer" : "You"}">${history}</ul>
      <form method="post" action="${threadLink(thread.id)}">
        <label for="message">${isSupport ? "Reply to customer" : "Your message"}</label>
        <textarea id="message" name="message" rows="3" maxlength="2000" required></textarea>
        <button type="submit">Send message</button>
      </form>
      ${isSupport ? '<p><a href="/support/inbox">Back to support inbox</a></p>' : ""}
      ${polling}`, status);
  }

  return async function handleSupport(request, response, url) {
    const user = accounts.currentAccount(request.headers.cookie);
    if (!user) return redirect(response, "/login");
    if (request.method !== "GET" && request.method !== "POST") return send(response, 405, "Method not allowed.");

    if (url.pathname === "/support/inbox") {
      if (!user.is_owner) return send(response, 403, "Only the app owner can open the support inbox.");
      if (request.method !== "GET") return send(response, 405, "Method not allowed.");
      const threads = inbox.all();
      const items = threads.map(thread =>
        `<li><a href="${threadLink(thread.id)}">${escapeText(thread.title)}</a> · ${escapeText(thread.email)}</li>`
      ).join("");
      return page(response, "Support inbox", items ? `<ul>${items}</ul>` : "<p>No reports or chats yet.</p>");
    }

    if (url.pathname === "/support/report" || url.pathname === "/support/chat") {
      const report = url.pathname.endsWith("/report");
      if (request.method === "GET") {
        const existing = !report && findChat.get(user.id);
        if (existing) return redirect(response, threadLink(existing.id));
        return report ? reportPage(response, user) : chatPage(response);
      }
      const fields = await readFields(request);
      const message = fields?.get("message")?.trim() ?? "";
      const subject = report ? fields?.get("subject")?.trim() ?? "" : "Live chat";
      if (!message || message.length > 2000 || !subject || subject.length > 100) {
        const error = "Enter a message up to 2,000 characters and a short subject if asked.";
        return report ? reportPage(response, user, error, 400) : chatPage(response, error, 400);
      }
      const id = createThread(user.id, report ? "report" : "chat", subject, message);
      return redirect(response, threadLink(id) + (report ? "?sent=1" : ""));
    }

    const path = /^\/support\/thread\/([1-9]\d*)(\/messages)?$/.exec(url.pathname);
    const id = path ? Number(path[1]) : NaN;
    const thread = Number.isSafeInteger(id) ? findThread.get(id) : null;
    if (!thread || (!user.is_owner && thread.account_id !== user.id)) {
      return send(response, 404, "Conversation not found.");
    }
    const isSupport = Boolean(user.is_owner && thread.account_id !== user.id);
    if (path[2]) {
      if (request.method !== "GET") return send(response, 405, "Method not allowed.");
      return send(response, 200, JSON.stringify(messagesFor.all(id).reverse()), "application/json; charset=utf-8");
    }
    if (request.method === "POST") {
      const fields = await readFields(request);
      const message = fields?.get("message")?.trim() ?? "";
      if (!message || message.length > 2000) {
        return displayThread(response, thread, isSupport, "Enter a message up to 2,000 characters.", 400);
      }
      addMessage.run(id, isSupport ? "support" : "customer", message);
      return redirect(response, threadLink(id));
    }
    return displayThread(response, thread, isSupport, url.searchParams.has("sent") && thread.kind === "report" ? "Your report was sent." : "");
  };
}

module.exports = { setupSupport };
