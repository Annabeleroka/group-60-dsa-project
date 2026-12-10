const assert=require("node:assert/strict");
const fs=require("node:fs"), path=require("node:path");
const {DatabaseSync}=require("node:sqlite");
module.exports=async function fixture(t){
  const tmp=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"runway-test-"));
  // Load an isolated server with an empty database and an ephemeral port.
  const src=fs.readFileSync(path.join(__dirname,"server.js"),"utf8")
    .replace("createServer(async","module.exports = createServer(async")
    .replace('}).listen(Number(process.env.PORT) || 3000, process.env.HOST || (process.env.NODE_ENV === "production" ? "0.0.0.0" : "localhost")', '}).listen(0, "127.0.0.1"')
    .replace('console.log("Open http://localhost:3000/organizer");','')
    .replace('setInterval(releaseExpired, 30_000).unref();','');
  assert.ok(src.includes(".listen(0,")&&src.includes("module.exports = createServer"));
  for(const f of fs.readdirSync(__dirname).filter(n=>n.endsWith(".html")||n.endsWith(".css"))) fs.copyFileSync(path.join(__dirname,f),path.join(tmp,f));
  const mod={};
  new Function("require","module","__dirname",src+"\nmodule.exports.closeDb=()=>db.close();")(require,mod,tmp);
  const server=mod.exports;
  await new Promise(resolve=>server.once("listening",resolve));
  const db=new DatabaseSync(path.join(tmp,"tickets.db"));
  t.after(()=>{server.close();server.closeAllConnections();db.close();server.closeDb();for(const file of fs.readdirSync(tmp))fs.unlinkSync(path.join(tmp,file));fs.rmdirSync(tmp);});
  const a=require("./accounts").setupAccounts(db);
  const cookies=["organizer","organizer","staff","attendee","organizer","attendee"].map((role,i)=>{
    a.createAccount(i+"@test.example","test-only-123",role);
    return a.startSession(i+1).split(";")[0];
  });
  db.exec("INSERT INTO app_owner VALUES(1,5)");
  async function call(i,url,status,body){
    const r=await fetch("http://127.0.0.1:"+server.address().port+url,{method:body?"POST":"GET",headers:{cookie:cookies[i]},body:body&&new URLSearchParams(body),redirect:"manual"});
    const html=await r.text();
    assert.equal(r.status,status,url+" "+html.slice(0,100));
    return html;
  }
  return {db,call,a,server,cookies};
};
