const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createLineWebhook}=require('../line_webhook');

test('webhook signatures, Verify, malformed payload, duplicate events and private replies',async()=>{
 const sent=[],records=[];
 const handler=createLineWebhook({getConfig:()=>({secret:'test-secret'}),reply:async(token,text)=>{sent.push({token,text});return {sent:true};},record:(key,value)=>records.push({key,value})});
 function call(body,signature) {
  const bytes=Buffer.from(body);
  const res={statusCode:0,status(code){this.statusCode=code;return this;},json(value){this.value=value;return this;},end(){return this;}};
  handler({body:bytes,headers:{'x-line-signature':signature===undefined?crypto.createHmac('sha256','test-secret').update(bytes).digest('base64'):signature}},res);
  return res;
 }
 assert.equal(call('{"events":[]}',null).statusCode,401);
 assert.equal(call('{"events":[]}','bad').statusCode,401);
 assert.equal(call('{"events":[]}').statusCode,200);
 assert.equal(call('{bad').statusCode,400);
 assert.equal(call('{"events":{}}').statusCode,400);
 assert.equal(call('null').statusCode,400);
 const event={webhookEventId:'event-1',type:'message',source:{type:'user',userId:'U-test'},replyToken:'reply-test'};
 assert.equal(call(JSON.stringify({events:[event]})).statusCode,200);
 call(JSON.stringify({events:[event,{...event,webhookEventId:'group',source:{type:'group',userId:'U-test'}},null]}));
 await new Promise(setImmediate);
 assert.equal(sent.length,1);assert.ok(sent[0].text.includes('U-test'));
 call(JSON.stringify({events:[{...event,webhookEventId:'follow',type:'follow',replyToken:'follow-token'}]}));
 await new Promise(setImmediate);assert.equal(sent.length,1);
 const missing=createLineWebhook({getConfig:()=>({}),reply:()=>{throw Error('should not send');}});
 let status;missing({}, {status(code){status=code;return this;},json(){}});assert.equal(status,503);
 assert.ok(records.every(x=>!JSON.stringify(x).includes('reply-test')));
});

test('LINE transport builds correct requests, distinguishes errors, timeout and missing config',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'line-test-'));fs.mkdirSync(path.join(dir,'data'));
 for(const f of ['db.js','notifications.js'])fs.copyFileSync(path.resolve(__dirname,'..',f),path.join(dir,f));
 fs.symlinkSync(path.resolve(__dirname,'../node_modules'),path.join(dir,'node_modules'),'dir');
 const {db,setSetting}=require(path.join(dir,'db.js'));const oldFetch=global.fetch;const oldToken=process.env.LINE_CHANNEL_ACCESS_TOKEN;delete process.env.LINE_CHANNEL_ACCESS_TOKEN;
 try {
  const n=require(path.join(dir,'notifications.js'));
  global.fetch=async()=>{throw Error('network should not be used');};
  assert.equal((await n.sendLinePush('U-test','test')).code,'NOT_CONFIGURED');
  setSetting('line_channel_access_token','test-token');
  const calls=[];
  global.fetch=async(url,opts)=>{calls.push({url,opts});return new Response(JSON.stringify({displayName:'Test OA',basicId:'@test'}),{status:200,headers:{'x-line-request-id':'request-1'}});};
  assert.equal((await n.sendLinePush('U-test','ทดสอบ')).sent,true);
  assert.equal(JSON.parse(calls[0].opts.body).to,'U-test');assert.equal(calls[0].opts.headers.Authorization,'Bearer test-token');assert.ok(calls[0].opts.signal);
  assert.equal((await n.sendLineReply('reply-token','reply',{userIdMenu:true})).sent,true);
  assert.ok(calls[1].url.endsWith('/message/reply'));assert.equal(JSON.parse(calls[1].opts.body).replyToken,'reply-token');
  assert.equal(JSON.parse(calls[1].opts.body).messages[0].quickReply.items[0].action.data,'rt:userid');
  assert.equal((await n.checkLineConnection()).botName,'Test OA');
  for(const status of [400,401,403,429,500]) {
   global.fetch=async()=>new Response('private response content',{status});
   const result=await n.sendLinePush('U-test','test');assert.equal(result.status,status);assert.ok(result.error);assert.ok(!result.sent);
  }
  global.fetch=async()=>{throw new DOMException('timeout','TimeoutError');};
  assert.ok((await n.sendLinePush('U-test','test')).error.includes('10 วินาที'));
  assert.ok(!(await n.sendLinePush('','test')).sent);
  assert.ok((await n.sendLinePush('U-test','a'.repeat(5001))).error);
  assert.ok(!JSON.stringify(n.lineDiagnostic('line_reply_last')).includes('reply-token'));
 }finally{global.fetch=oldFetch;if(oldToken===undefined)delete process.env.LINE_CHANNEL_ACCESS_TOKEN;else process.env.LINE_CHANNEL_ACCESS_TOKEN=oldToken;db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
