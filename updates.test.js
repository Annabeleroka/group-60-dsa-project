const test=require("node:test");
const assert=require("node:assert/strict");
const fixture=require("./fixture-helper");

test("recovery requires the password, rotates codes and revokes all sessions",async t=>{
  const {call,db,a}=await fixture(t);
  await call(3,"/recovery",403,{current:"wrong"});
  const generate=async()=> (await call(3,"/recovery",200,{current:"test-only-123"})).match(/<code>([^<]+)<\/code>/)[1];
  const first=await generate(), code=await generate();
  assert.notEqual(code,first);
  const form={email:"3@test.example",password:"test-changed-123",confirm:"test-changed-123",code};
  await call(3,"/forgot-password",400,{...form,code:first});
  await call(3,"/forgot-password",400,{...form,email:"2@test.example"});
  await call(3,"/forgot-password",400,{...form,confirm:"different"});
  await call(3,"/forgot-password",200,form);
  await call(3,"/forgot-password",400,form);
  await call(3,"/account",303);
  assert.equal(await a.signIn(form.email,"test-only-123"),null);
  assert.equal((await a.signIn(form.email,form.password)).id,4);
  assert.equal(db.prepare("SELECT count(*) n FROM recovery_codes").get().n,0);
});

test("temporary recovery codes expire",async t=>{
  const {db,call}=await fixture(t);
  const code=require("./updates").setupUpdates(db).issue(4,Date.now()-10);
  await call(3,"/forgot-password",400,{email:"3@test.example",password:"test-expired",confirm:"test-expired",code});
  await call(3,"/account",200);
});

test("private alerts cover declined payment, confirmation, partial refund and waitlist acceptance",async t=>{
  const {call,db}=await fixture(t);
  await call(0,"/organizer",303,{title:"Show <A>",venue:"Hall",date:"2038-01-01",price:100,capacity:1});
  await call(3,"/api/bookings",201,{eventId:1,quantity:1});
  const pay=card=>call(3,"/pay",303,{booking:"BOOK-1",card});
  await pay("declined");
  assert.doesNotMatch(await call(3,"/notifications",200),/Payment confirmed/);
  await pay("success");await pay("success");
  const notices=await call(3,"/notifications",200);
  assert.match(notices,/2 unread/);
  assert.match(notices,/Show &lt;A&gt;/);
  assert.doesNotMatch(await call(5,"/notifications",200),/BOOK-1/);
  await call(5,"/notifications",303,{through:99});
  assert.match(await call(3,"/account",200),/Notifications \(2\)/);
  await call(3,"/notifications",303,{through:2});
  assert.match(await call(3,"/notifications",200),/0 unread/);
  await call(5,"/api/waitlist/1",201,{});
  const date=new Date(Date.now()+4*86400000).toISOString().slice(0,10);
  db.prepare("UPDATE events SET date=?").run(date);
  await call(3,"/refund",303,{booking:"BOOK-1",quoted:"5000"});
  assert.match(await call(3,"/notifications",200),/Mock refund: ₦50\.00/);
  assert.match(await call(5,"/notifications",200),/A seat opened up/);
  await call(5,"/waitlist/1/accept",303,{});
  assert.match(await call(5,"/notifications",200),/offer accepted/);
  db.exec("UPDATE bookings SET expires_at=1 WHERE id=2");
  assert.match(await call(5,"/notifications",200),/booking expired/);
  await call(5,"/pay",410,{booking:"BOOK-2",card:"success"});
});

test("waitlist timeouts release the next offer and unpaid cancellations notify once",async t=>{
  const {db,call}=await fixture(t);
  await call(0,"/organizer",303,{title:"Gala",venue:"Hall",date:"2038-01-01",price:100,capacity:1});
  await call(3,"/api/bookings",201,{eventId:1,quantity:1});
  await call(5,"/api/waitlist/1",201,{});
  await call(3,"/api/bookings/BOOK-1/cancel",200,{});
  await call(3,"/api/bookings/BOOK-1/cancel",404,{});
  assert.match(await call(3,"/notifications",200),/Booking cancelled/);
  await call(3,"/api/waitlist/1",201,{});
  db.exec("UPDATE waitlist SET offer_expires_at=1 WHERE id=1");
  assert.match(await call(5,"/notifications",200),/offer expired/);
  assert.match(await call(3,"/notifications",200),/seat opened up/);
});

test("pages include a mobile viewport and responsive styles",async t=>{
  const {call}=await fixture(t);
  for(const [i,path] of [[0,"/"],[0,"/dashboard"],[4,"/owner/dashboard"],[0,"/organizer"],[2,"/staff"],[3,"/tickets"],[3,"/account"],[3,"/support/report"],[3,"/support/chat"],[3,"/login"],[3,"/signup"],[3,"/notifications"],[3,"/forgot-password"],[3,"/recovery"]]){
    const page=await call(i,path,200);
    assert.match(page,/width=device-width/,path);
    assert.match(page,/mobile\.css/,path);
  }
  assert.match(await call(3,"/mobile.css",200),/max-width:420px/);
});


test("attendees land on events and use My account for private actions",async t=>{
  const {call,server}=await require("./fixture-helper")(t);
  const base="http://127.0.0.1:"+server.address().port;
  async function login(email,role){
    const r=await fetch(base+"/login",{method:"POST",redirect:"manual",body:new URLSearchParams({email,password:"test-only-123"})});
    assert.equal(r.status,303);
    assert.equal(r.headers.get("location"),role==="attendee"?"/":"/account");
    return r.headers.get("set-cookie").split(";")[0];
  }
  const attendee=await login("3@test.example","attendee");
  const home=await fetch(base+"/",{headers:{cookie:attendee}}).then(r=>r.text());
  assert.match(home,/<a href="\/account">My account<\/a>/);
  assert.doesNotMatch(home,/href="\/tickets"|href="\/notifications"/);
  const account=await fetch(base+"/account",{headers:{cookie:attendee}}).then(r=>r.text());
  assert.match(account,/My tickets/);
  assert.match(account,/Notifications/);
  assert.match(account,/Report an issue/);
  assert.match(account,/Live chat/);
  await login("0@test.example","organizer");
  await login("2@test.example","staff");
});
