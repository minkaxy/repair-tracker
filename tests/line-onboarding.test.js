const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const Database=require('better-sqlite3');
const {createLineWebhook}=require('../line_webhook');
function deliver(handler,events){
 const body=Buffer.from(JSON.stringify({events}));
 const res={status(code){this.code=code;return this;},end(){},json(){}};
 handler({body,headers:{'x-line-signature':crypto.createHmac('sha256','secret').update(body).digest('base64')}},res);
 assert.equal(res.code,200);
}
const tick=()=>new Promise(setImmediate);
function event(n,overrides={}){return {type:'message',message:{type:'text',text:'สวัสดี'},webhookEventId:String(n),replyToken:'reply-'+n,source:{type:'user',userId:'U-customer'},...overrides};}
test('first ID is durable, concurrent messages receive it once, commands and menus work with auto reply off',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'line-onboarding-'));
 const file=path.join(dir,'history.db');let db=new Database(file);
 db.exec('CREATE TABLE line_onboarding(user_id TEXT PRIMARY KEY)');
 let enabled=true;const sent=[];
 const build=()=>createLineWebhook({getConfig:()=>({secret:'secret'}),
  hasReceivedId:id=>!!db.prepare('SELECT 1 FROM line_onboarding WHERE user_id=?').get(id),
  markReceivedId:id=>db.prepare('INSERT OR IGNORE INTO line_onboarding VALUES (?)').run(id),
  getAutoReply:()=>({enabled,text:'รับข้อความแล้ว'}),
  menuReply:e=>e.postback?.data==='menu-id'?{action:'user_id'}:e.postback?.data==='menu-contact'?'ติดต่อร้าน':null,
  reply:async(token,text,options)=>{sent.push({token,text,options});await tick();return {sent:true};}});
 try{
  let handler=build();deliver(handler,[event(0,{type:'follow'})]);await tick();assert.equal(sent.length,0);
  deliver(handler,[event(1),event(2)]);await tick();await tick();await tick();
  assert.equal(sent.length,2);assert.match(sent[0].text,/U-customer/);assert.match(sent[0].text,/รับข้อความแล้ว/);assert.equal(sent[1].text,'รับข้อความแล้ว');
  deliver(handler,[event(1)]);await tick();assert.equal(sent.length,2);
  db.close();db=new Database(file);handler=build();
  deliver(handler,[event(3)]);await tick();await tick();assert.equal(sent[2].text,'รับข้อความแล้ว');
  enabled=false;deliver(handler,[event(4)]);await tick();assert.equal(sent.length,3);
  deliver(handler,[event(5,{type:'postback',postback:{data:'rt:userid'}}),event(6,{message:{type:'text',text:'ขอ User ID'}}),event(7,{type:'postback',postback:{data:'menu-id'}})]);
  for(let i=0;i<5;i++)await tick();
  assert.equal(sent.length,6);for(const r of sent.slice(3)){assert.match(r.text,/U-customer/);assert.equal(r.options.userIdMenu,true);}
  deliver(handler,[event(8,{type:'postback',postback:{data:'menu-contact'}})]);await tick();await tick();assert.equal(sent[6].text,'ติดต่อร้าน');
  deliver(handler,[event(9,{source:{type:'group',userId:'U-customer'},type:'postback',postback:{data:'rt:userid'}}),event(10,{mode:'standby'}),event(11,{type:'postback',postback:{data:'unknown'}})]);
  await tick();assert.equal(sent.length,7);
 }finally{db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('failed ID delivery is retryable and never marked delivered',async()=>{
 let success=false;const seen=new Set(),sent=[];
 const handler=createLineWebhook({getConfig:()=>({secret:'secret'}),hasReceivedId:id=>seen.has(id),markReceivedId:id=>seen.add(id),reply:async(token,text)=>{sent.push(text);return {sent:success};}});
 deliver(handler,[event(1)]);await tick();assert.equal(seen.size,0);
 success=true;deliver(handler,[event(1)]);await tick();assert.equal(seen.size,1);assert.equal(sent.length,2);
 deliver(handler,[event(2)]);await tick();assert.equal(sent.length,2);
});
