const {randomBytes,createHash,scrypt}=require("node:crypto");
const derive=require("node:util").promisify(scrypt);
const digest=code=>createHash("sha256").update(code).digest("hex");
function setupUpdates(db,accounts,escape){
  db.exec(`
    CREATE TABLE IF NOT EXISTS recovery_codes(
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id),hash TEXT NOT NULL,expires INTEGER);
    CREATE TABLE IF NOT EXISTS notifications(
      id INTEGER PRIMARY KEY,account_id INTEGER NOT NULL REFERENCES accounts(id),
      body TEXT NOT NULL,created_at TEXT DEFAULT CURRENT_TIMESTAMP,seen INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS notification_user ON notifications(account_id,seen,id);
    CREATE TRIGGER IF NOT EXISTS recovery_invalidate AFTER UPDATE OF password_hash ON accounts BEGIN
      DELETE FROM recovery_codes WHERE account_id=NEW.id;
      DELETE FROM sessions WHERE account_id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS notice_hold AFTER INSERT ON bookings WHEN NEW.account_id IS NOT NULL BEGIN
      INSERT INTO notifications(account_id,body) SELECT NEW.account_id,'BOOK-'||NEW.id||' · '||title||' · '||NEW.category||' reserved. Pay within 10 minutes.' FROM events WHERE id=NEW.event_id;
    END;
    CREATE TRIGGER IF NOT EXISTS notice_payment AFTER UPDATE OF paid_at ON bookings
      WHEN OLD.paid_at IS NULL AND NEW.paid_at IS NOT NULL AND NEW.account_id IS NOT NULL BEGIN
      INSERT INTO notifications(account_id,body) SELECT NEW.account_id,'BOOK-'||NEW.id||' · Payment confirmed for '||title||'. Your ticket is ready.' FROM events WHERE id=NEW.event_id;
    END;
    CREATE TRIGGER IF NOT EXISTS notice_cancel AFTER UPDATE OF cancelled_at ON bookings
      WHEN OLD.cancelled_at IS NULL AND NEW.cancelled_at IS NOT NULL AND NEW.account_id IS NOT NULL BEGIN
      INSERT INTO notifications(account_id,body) SELECT NEW.account_id,'BOOK-'||NEW.id||' · '||title||' · '||
      CASE WHEN NEW.refund_kobo IS NOT NULL THEN 'Cancelled. Mock refund: ₦'||(NEW.refund_kobo/100)||'.'||printf('%02d',NEW.refund_kobo%100)
      WHEN NEW.expired_at IS NOT NULL THEN 'Unpaid booking expired.' ELSE 'Booking cancelled.' END FROM events WHERE id=NEW.event_id;
    END;
    CREATE TRIGGER IF NOT EXISTS notice_join AFTER INSERT ON waitlist BEGIN
      INSERT INTO notifications(account_id,body) SELECT NEW.account_id,'You joined the waitlist for '||title||'.' FROM events WHERE id=NEW.event_id;
    END;
    CREATE TRIGGER IF NOT EXISTS notice_offer AFTER UPDATE OF status ON waitlist WHEN OLD.status<>NEW.status BEGIN
      INSERT INTO notifications(account_id,body) SELECT NEW.account_id,title||' · '||
      CASE NEW.status WHEN 'offered' THEN 'A seat opened up. Accept within 5 minutes in My tickets.'
      WHEN 'expired' THEN 'Your waitlist offer expired.' WHEN 'accepted' THEN 'Waitlist offer accepted.' ELSE 'Waitlist updated.' END FROM events WHERE id=NEW.event_id;
    END;
  `);
  function issue(id,expires=null){
    const code=randomBytes(16).toString("hex").match(/.{4}/g).join("-");
    db.prepare("INSERT OR REPLACE INTO recovery_codes VALUES(?,?,?)").run(id,digest(code),expires);
    return code;
  }
  const unread=id=>db.prepare("SELECT count(*) n FROM notifications WHERE account_id=? AND seen=0").get(id).n;
  async function sendRecoveryEmail(email,code){
    const key=process.env.BREVO_API_KEY;
    const from=process.env.EMAIL_FROM;
    if(!key||!from)return false;
    const response=await fetch("https://api.brevo.com/v3/smtp/email",{
      method:"POST",
      headers:{"api-key":key,"accept":"application/json","Content-Type":"application/json"},
      body:JSON.stringify({
        sender:{name:process.env.EMAIL_FROM_NAME||"Group 60 DSA Project",email:from},
        to:[{email}],
        subject:"Your Group 60 DSA Project password recovery code",
        textContent:"Your password recovery code is "+code+". It expires in 15 minutes. If you did not request this, ignore this email."
      }),
      signal:AbortSignal.timeout(10000)
    });
    if(!response.ok){
      console.error("Recovery email API returned HTTP "+response.status+".");
      return false;
    }
    return true;
  }
  const password='<label>New password<input type="password" name="password" autocomplete="new-password" minlength="8" maxlength="256" required></label><label>Confirm password<input type="password" name="confirm" autocomplete="new-password" required></label>';
  async function handle(req,res,url){
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Referrer-Policy","no-referrer");
    const user=accounts.currentAccount(req.headers.cookie);
    const forgot=url.pathname==="/forgot-password";
    const reset=url.pathname==="/reset-password";
    const post=req.method==="POST";
    function redirect(path){res.writeHead(303,{Location:path});res.end()}
    function page(title,content,status=200){
      res.writeHead(status,{"Content-Type":"text/html; charset=utf-8"});
      res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
      <style>*{box-sizing:border-box}body{margin:0;min-height:100vh;background:radial-gradient(ellipse at top left,#95112d,transparent 68%),#300410;color:#ffda86;font:16px/1.5 system-ui}
      main{max-width:650px;margin:auto;padding:clamp(20px,6vw,52px);overflow-wrap:anywhere}h1{font:italic clamp(36px,7vw,60px)/1.1 Georgia}a{color:inherit;font-weight:bold}nav{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}
      form,label{display:grid;gap:8px;min-width:0}form{gap:18px;margin:24px 0}input,button,code{display:block;width:100%;min-width:0;background:#380616;border:1px solid #dfa953;border-radius:10px;padding:13px;color:#ffe3a4;font:inherit}
      button{background:#ffd278;color:#410416;font-weight:bold;cursor:pointer}code{font:18px monospace;user-select:all}article{padding:18px 0;border-top:1px solid #b77c45}article p{margin:6px 0}small{color:#efba77}b{margin-right:10px}</style><link rel="stylesheet" href="/mobile.css"></head>
      <body><main><nav>${forgot||reset?'<a href="/login">← Sign in</a>':'<a href="/account">← Account</a>'}${!forgot&&!reset&&user?.role==="attendee"?'<a href="/tickets">My tickets →</a>':""}</nav>
      <h1>${title}</h1>${content}</main><script src="/password-visibility.js" defer></script></body></html>`);
    }
    if(!forgot&&!reset&&!user)return redirect("/login");
    if(!post&&req.method!=="GET")return page("Method unavailable","",405);
    let fields=new URLSearchParams();
    if(post){
      if(!forgot&&!reset){
      const forwardedHost=(req.headers["x-forwarded-host"]||"").split(",")[0].trim().toLowerCase();
      const requestHost=(forwardedHost||req.headers.host||"").toLowerCase();
      let originHost="";
      try{originHost=new URL(req.headers.origin||"").host.toLowerCase()}catch{}
      if(req.headers.origin&&originHost!==requestHost)return page("Request blocked","",403);
      }
      let body="";req.setEncoding("utf8");
      for await(const chunk of req){body+=chunk;if(body.length>8192)return page("Form too large","",413)}
      fields=new URLSearchParams(body);
    }
    if(url.pathname==="/notifications"){
      if(post){
        const through=Number(fields.get("through"));
        if(Number.isSafeInteger(through))db.prepare("UPDATE notifications SET seen=1 WHERE account_id=? AND id<=?").run(user.id,through);
        return redirect("/notifications");
      }
      const rows=db.prepare("SELECT * FROM notifications WHERE account_id=? ORDER BY id DESC LIMIT 100").all(user.id);
      const n=unread(user.id);
      return page("Notifications",`<p>${n} unread · <a href="/notifications">Refresh</a></p>
        ${n?'<form method="post"><input type="hidden" name="through" value="'+rows[0].id+'"><button>Mark all as read</button></form>':""}
        ${rows.map(r=>'<article><small>'+(r.seen?'':'<b>New</b>')+r.created_at+' UTC</small><p>'+escape(r.body)+'</p></article>').join("")||'<p>No updates yet. Your booking and waitlist updates will appear here.</p>'}
        ${rows.length===100?'<p>Showing the latest 100 updates.</p>':""}`);
    }
    if(forgot){
      if(post){
        const email=(fields.get("email")||"").trim().toLowerCase();
        if(!process.env.BREVO_API_KEY||!process.env.EMAIL_FROM){
          return page("Email not set up yet",'<p>Password recovery email is not configured yet. The app owner needs to add BREVO_API_KEY and EMAIL_FROM in the hosting settings.</p>',503);
        }
        const account=db.prepare("SELECT id FROM accounts WHERE lower(trim(email))=?").get(email);
        if(account){
          const code=issue(account.id,Date.now()+15*60*1000);
          let sent=false;
          try{
            sent=await sendRecoveryEmail(email,code);
          }catch(error){console.error("Password recovery email could not be sent:",error.message);}
          if(!sent)db.prepare("DELETE FROM recovery_codes WHERE account_id=? AND hash=?").run(account.id,digest(code));
        }
        return page("Check your email",'<p>If an account matches that email address, we tried to send a recovery code. Check your inbox and spam folder. The code expires in 15 minutes.</p><p><a href="/reset-password">Enter recovery code →</a></p>');
      }
      return page("Forgot password?",'<p>Enter the email address on your account. If it matches an account, we will email you a recovery code.</p><form method="post"><label>Email<input name="email" type="email" autocomplete="email" required></label><button>Send recovery code</button></form>');
    }
    if(!reset){
      if(post){
        const verified=await accounts.signIn(user.email,fields.get("current")||"");
        if(!verified||accounts.currentAccount(req.headers.cookie)?.id!==user.id)return page("Check your password",'<a href="/recovery">Try again</a>',403);
        return page("Save your recovery code",'<p>Keep this code in a password manager. It works once and replaces your old code. You won’t see it again.</p><code>'+issue(user.id)+'</code>');
      }
      return page("Recovery code",'<p>Save a one-time code now so you can reset a forgotten password later. Creating a new code replaces your last one.</p><form method="post"><label>Current password<input type="password" autocomplete="current-password" name="current" required></label><button>Create recovery code</button></form>');
    }
    let error="";
    if(post){
      const value=fields.get("password")||"";
      const code=(fields.get("code")||"").trim().toLowerCase();
      const row=db.prepare("SELECT r.* FROM recovery_codes r JOIN accounts a ON a.id=r.account_id WHERE lower(trim(a.email))=? AND hash=? AND (expires IS NULL OR expires>?)").get((fields.get("email")||"").trim().toLowerCase(),digest(code),Date.now());
      if(value.length<8||value.length>256||value!==fields.get("confirm"))error="Enter matching passwords of 8 to 256 characters.";
      else if(row){
        const salt=randomBytes(16).toString("hex");
        const hash=(await derive(value,salt,64)).toString("hex");
        const changed=db.prepare("UPDATE accounts SET password_salt=?,password_hash=? WHERE id=? AND EXISTS(SELECT 1 FROM recovery_codes WHERE account_id=accounts.id AND hash=? AND (expires IS NULL OR expires>?))").run(salt,hash,row.account_id,row.hash,Date.now());
        if(changed.changes)return page("Password changed",'<p>Your old sessions have ended. Sign in again and save a new recovery code.</p><a href="/login">Sign in →</a>');
      }
      error||="The email or recovery code is incorrect, expired or already used.";
    }
    return page("Reset password",`<p>Enter the code sent to your email, or a recovery code you saved earlier. Emailed codes expire after 15 minutes.</p>
      ${error?'<p role="alert">'+error+'</p>':""}<form method="post"><label>Email<input name="email" type="email" autocomplete="username" required></label>
      <label>Recovery code<input type="password" name="code" autocomplete="off" required></label>${password}<button>Reset password</button></form>`,error?400:200);
  }
  return {handle,unread,issue};
}
module.exports={setupUpdates};
if(require.main===module){
  const db=new (require("node:sqlite").DatabaseSync)(require("node:path").join(__dirname,"tickets.db"));
  const account=db.prepare("SELECT id FROM accounts WHERE lower(trim(email))=?").get((process.argv[2]||"").trim().toLowerCase());
  if(!account){console.error("Use node updates.js followed by an existing account email.");process.exitCode=1;}
  else console.log("Private recovery code, valid for 15 minutes:",setupUpdates(db).issue(account.id,Date.now()+900000));
  db.close();
}
