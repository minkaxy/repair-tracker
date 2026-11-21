const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {createLineWebhook}=require('../line_webhook');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function harness(reply){
 const logs=[],sentIds=new Set();
 const handle=createLineWebhook({getConfig:()=>({secret:'test-secret'}),reply,
 record:(key,value)=>logs.push(value),menuReply:()=> 'Menu response',hasReceivedId:id=>sentIds.has(id),markReceivedId:id=>sentIds.add(id)});
 function send(events){const body=Buffer.from(JSON.stringify({events}));let status;
 handle({body,headers:{'x-line-signature':crypto.createHmac('sha256','test-secret').update(body).digest('base64')}},{status(c){status=c;return this;},end(){},json(){}});assert.equal(status,200);}
 const event=(id,type='postback')=>({type,webhookEventId:id,replyToken:'token-'+id,source:{type:'user',userId:'private-user'},message:{text:'hello'},postback:{data:'private-menu-data'}});
 return {send,event,logs};
}
test('a stalled reply does not delay the next menu click, duplicates do not send twice',async()=>{
 let release;const called=[];
 const h=harness(async token=>{called.push(token);if(token==='token-first')await new Promise(r=>release=r);return {sent:true,status:200};});
 h.send([h.event('first')]);await tick();h.send([h.event('second')]);await tick();
 assert.deepEqual(called,['token-first','token-second']);
 assert.ok(h.logs.some(x=>x.eventId==='second'&&x.outcome==='sent'));
 h.send([h.event('second')]);await tick();assert.equal(called.length,2);
 release();await tick();
 const serialized=JSON.stringify(h.logs);assert.ok(!serialized.includes('private-user'));assert.ok(!serialized.includes('private-menu-data'));assert.ok(!serialized.includes('token-first'));
});
test('failed replies are recorded with event ID; following clicks still work',async()=>{
 const h=harness(async token=> token==='token-bad'?{status:400,error:'Invalid reply token'}:{sent:true,status:200});
 h.send([h.event('bad'),h.event('good')]);await tick();
 assert.ok(h.logs.some(x=>x.eventId==='bad'&&x.outcome==='failed'&&x.status===400));
 assert.ok(h.logs.some(x=>x.eventId==='good'&&x.outcome==='sent'));
});
test('messages remain serialized so first-contact ID is sent once',async()=>{
 const calls=[];const h=harness(async(t,text)=>{calls.push(text);return {sent:true};});
 h.send([h.event('m1','message'),h.event('m2','message')]);await tick();
 assert.equal(calls.filter(t=>t.includes('LINE User ID ของคุณคือ')).length,1);
});
test('standby and missing reply tokens explain skipped clicks',async()=>{
 let calls=0;const h=harness(async()=>{calls++;return {sent:true};});
 h.send([{...h.event('standby'),mode:'standby'},{...h.event('no-token'),replyToken:undefined}]);await tick();
 assert.equal(calls,0);assert.ok(h.logs.some(x=>x.reason==='standby'));assert.ok(h.logs.some(x=>x.reason==='missing_reply_token'));
});
