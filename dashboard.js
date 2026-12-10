// Shared event capacity. Each booking keeps its own category and price.
function setupDashboard(db, accounts, escape, money) {
  if (!db.prepare("PRAGMA table_info(bookings)").all().some(c => c.name === "category"))
    db.exec("ALTER TABLE bookings ADD COLUMN category TEXT NOT NULL DEFAULT 'Regular'");
  db.exec(`CREATE TABLE IF NOT EXISTS ticket_categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT, event_id INTEGER NOT NULL REFERENCES events(id),
    name TEXT NOT NULL COLLATE NOCASE, price INTEGER NOT NULL CHECK(price>=0),
    UNIQUE(event_id,name));
    CREATE INDEX IF NOT EXISTS event_owner ON events(organizer_id);
    CREATE INDEX IF NOT EXISTS booking_event ON bookings(event_id);`);
  const all = (sql,...args)=>db.prepare(sql).all(...args);
  const one = (sql,...args)=>db.prepare(sql).get(...args);
  const run = (sql,...args)=>db.prepare(sql).run(...args);
  const categories = id => all("SELECT id,name,price FROM ticket_categories WHERE event_id=? ORDER BY price,id",id);
  const form = (id,action,fields,label) => `<form method="post" action="/dashboard">
    <input type="hidden" name="event" value="${id}"><input type="hidden" name="action" value="${action}">
    ${fields}<button>${label}</button></form>`;
  function controls(e) {
    const staff = all("SELECT a.id,a.email FROM accounts a JOIN staff_assignments s ON a.id=s.account_id WHERE s.event_id=?",e.id);
    return `<details><summary>Manage event</summary>
      <p>Hiding an event stops new sales. Existing tickets and paid bookings stay valid.</p>
      ${form(e.id,e.published?"hide":"show","",e.published?"Unpublish":"Republish")}
      <h3>Ticket categories</h3>
      <p>All categories share ${e.capacity} seats. Waitlist offers use Regular.</p>
      <p>Regular · ${money(BigInt(e.price_kobo))}</p>
      ${categories(e.id).map(t=>form(e.id,"remove-tier",`<input type="hidden" name="tier" value="${t.id}"><span>${escape(t.name)} · ${money(BigInt(t.price))}</span>`,"Remove")).join("")}
      ${form(e.id,"add-tier",'<label>Category<input name="name" placeholder="VIP" maxlength="40" required></label><label>Price (₦)<input name="price" type="number" step="0.01" min="0" max="1000000000" required></label>',"Add category")}
      <h3>Check-in staff</h3>
      ${staff.map(a=>form(e.id,"remove-staff",`<input type="hidden" name="staff" value="${a.id}"><span>${escape(a.email)}</span>`,"Remove")).join("") || "<p>No staff assigned.</p>"}
      ${form(e.id,"assign",'<label>Existing staff email<input name="email" type="email" maxlength="254" required></label>',"Assign staff")}
      </details>`;
  }
  function stats(e) {
    let sold=0,checked=0,held=0,net=0n,refunds=0n;
    for(const b of all("SELECT quantity,paid_at,cancelled_at,checked_in_at,unit_price_kobo,CAST(refund_kobo AS TEXT) refund FROM bookings WHERE event_id=?",e.id)){
      if(b.paid_at){
        const refund=BigInt(b.refund||0);
        refunds+=refund;
        net+=BigInt(b.quantity)*BigInt(b.unit_price_kobo??e.price_kobo)-refund;
        if(!b.cancelled_at) sold+=b.quantity;
        if(b.checked_in_at) checked+=b.quantity;
      } else if(!b.cancelled_at) held+=b.quantity;
    }
    return {sold,checked,held,net,refunds};
  }
  function metrics(s){
    return '<dl>'+[["Paid tickets",s.sold],["Net revenue",money(s.net)],["Checked in",s.checked],["Unpaid holds",s.held],["Refunded",money(s.refunds)]].map(([k,v])=>`<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")+'</dl>';
  }
  function support(){
    const threads=all(`SELECT t.*,a.email,(SELECT sender FROM support_messages WHERE thread_id=t.id ORDER BY id DESC LIMIT 1) last_sender
      FROM support_threads t JOIN accounts a ON a.id=t.account_id WHERE EXISTS(SELECT 1 FROM support_messages WHERE thread_id=t.id)
      ORDER BY (SELECT MAX(id) FROM support_messages WHERE thread_id=t.id) DESC`);
    return `<h2>Customer service</h2><p>${one("SELECT COUNT(*) n FROM accounts").n} accounts · ${threads.filter(t=>t.last_sender==="customer").length} conversations awaiting a reply</p>
      <nav><a href="/support/inbox">Full inbox →</a><a href="/owner/login-graphics">Login graphics →</a></nav>
      ${["report","chat"].map(kind=>`<details open><summary>${kind==="chat"?"Live chats":"Issue reports"}</summary>
      ${threads.filter(t=>t.kind===kind).map(t=>`<p><a href="/support/thread/${t.id}">${escape(t.title)} · ${escape(t.email)} →</a> · ${t.last_sender==="support"?"Replied":"Needs reply"}</p>`).join("")||"<p>No messages yet.</p>"}</details>`).join("")}`;
  }
  async function handle(req,res,url){
    const owner=url.pathname==="/owner/dashboard";
    const user=accounts.currentAccount(req.headers.cookie);
    const fail=(code,msg)=>{res.writeHead(code,{"Content-Type":"text/plain; charset=utf-8"});res.end(msg)};
    res.setHeader("Cache-Control","private, no-store");
    if(!user || (owner?!user.is_owner:user.role!=="organizer")) return fail(403,"This dashboard is restricted.");
    if(req.method==="POST"&&!owner){
      if(req.headers["sec-fetch-site"]==="cross-site" || (req.headers.origin && !["http://"+req.headers.host,"https://"+req.headers.host].includes(req.headers.origin))) return fail(403,"Invalid request.");
      let body="";req.setEncoding("utf8");
      for await(const chunk of req){body+=chunk;if(body.length>4096)return fail(413,"Form too large.");}
      const f=new URLSearchParams(body),id=f.get("event");
      if(!/^[1-9]\d*$/.test(id)||!one("SELECT id FROM events WHERE id=? AND organizer_id=?",id,user.id))return fail(404,"Event unavailable.");
      let result;
      switch(f.get("action")){
        case "show":case "hide":
          result=run("UPDATE events SET published=? WHERE id=?",Number(f.get("action")==="show"),id);break;
        case "assign":
          result=run("INSERT OR IGNORE INTO staff_assignments(account_id,event_id) SELECT id,? FROM accounts WHERE email=? AND role='staff'",id,(f.get("email")||"").trim().toLowerCase());break;
        case "remove-staff":
          result=run("DELETE FROM staff_assignments WHERE event_id=? AND account_id=?",id,f.get("staff"));break;
        case "add-tier":{
          const name=(f.get("name")||"").trim(),price=f.get("price")||"";
          if(!name||name.length>40||/^regular$/i.test(name)||!/^\d+(\.\d{1,2})?$/.test(price)||Number(price)>1e9)return fail(400,"Choose a different category name and a valid price.");
          result=run("INSERT OR IGNORE INTO ticket_categories(event_id,name,price) VALUES(?,?,?)",id,name,Math.round(Number(price)*100));break;
        }
        case "remove-tier":
          result=run("DELETE FROM ticket_categories WHERE event_id=? AND id=?",id,f.get("tier"));break;
        default:return fail(400,"Unknown action.");
      }
      if(!result.changes)return fail(409,"No change. Check the staff email or look for a duplicate entry. Go back to try again.");
      res.writeHead(303,{Location:"/dashboard?saved="+id+"#event-"+id});return res.end();
    }
    if(req.method!=="GET")return fail(405,"Method unavailable.");
    const events=all("SELECT id,title,date,venue,price_kobo,capacity,published FROM events "+(owner?"":"WHERE organizer_id=? ")+"ORDER BY date DESC,id DESC",...(owner?[]:[user.id]));
    const total={sold:0,checked:0,held:0,net:0n,refunds:0n};
    const rows=events.map(e=>{
      const s=stats(e);
      for(const key in total)total[key]+=s[key];
      return `<article id="event-${e.id}"><small>${e.published?"Published":"Unpublished"} · ${escape(e.date)}</small>
        <h2>${escape(e.title)}</h2><p>${escape(e.venue)} · ${s.sold} of ${e.capacity} tickets sold</p>
        <progress max="${e.capacity}" value="${s.sold}" aria-label="Tickets sold"></progress>${metrics(s)}
        ${url.searchParams.get("saved")===String(e.id)?'<p role="status">Changes saved.</p>':""}
        ${owner?"":controls(e)}</article>`;
    });
    const title=owner?"Owner dashboard":"Event dashboard";
    res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});
    res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
    <style>
    *{box-sizing:border-box} body{margin:auto;max-width:1100px;padding:clamp(18px,5vw,58px);background:radial-gradient(ellipse at top left,#960f29,transparent 60%) fixed,#2a030e;color:#ffd584;font:16px/1.5 system-ui;overflow-wrap:anywhere}
    nav,form{display:flex;align-items:center;gap:16px;flex-wrap:wrap}nav{justify-content:space-between}a,summary{color:#ffda83;font-weight:650;cursor:pointer}h1,h2{font:italic clamp(38px,6vw,72px)/1 Georgia;margin:28px 0 12px}h2{font-size:34px}
    dl{display:flex;flex-wrap:wrap;gap:20px;padding:20px 0}dl div{flex:1 1 135px}dt,small{text-transform:uppercase;font-size:12px;letter-spacing:.09em}dd{font:26px Georgia;margin:6px 0}
    article,details{border-top:1px solid #edae5577;padding:22px 0}progress{width:100%;height:9px;accent-color:#ffbe4a}
    form{margin:14px 0;align-items:end}label{max-width:100%}input,button{font:inherit;background:#40071a;color:#ffd584;border:1px solid #e5aa58;padding:10px;border-radius:8px;display:block;width:100%}
    button{cursor:pointer;background:#ffd077;color:#420719;width:auto;font-weight:bold}button:hover{background:#ffac37}summary{font-size:20px}p[role=status]{border-left:4px solid;padding:9px}
    </style><link rel="stylesheet" href="/mobile.css"><nav><a href="/account">← Account</a>${owner?'':'<a href="/organizer">+ Create an event</a><a href="/organizer#mine">Edit listings</a>'}</nav>
    <h1>${title}</h1><p>${events.length} events · ${events.filter(e=>e.published).length} published</p>${metrics(total)}
    <p>Net revenue includes mock payments less refunds. Paid tickets exclude cancellations.</p>
    ${owner?support()+"<h2>Platform events</h2>":""}${rows.join("")||"<p>New events you publish will appear here.</p>"}</html>`);
  }
  return {handle,categories};
}
module.exports={setupDashboard};

