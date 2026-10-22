const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
test('Walk-in progress emails use the supplied email and public tracking, no account payment links',async()=>{
 const sent=[];const sandbox={module:{exports:{}},require(name){
  if(name==='./db')return {WORK_STATUS_LABELS:{},WORK_RESULT_LABELS:{},TRACKING_STATUS_LABELS:{}};
  if(name==='./notifications')return {sendEmail:async m=>sent.push(m),sendLinePush:async()=>assert.fail('Walk-in must not use employee LINE'),getAdminContacts:()=>({})};
  if(name==='./message_templates')return {getTemplates:()=>({subject:'Progress',email:'body'}),contextFor:()=>({detail_url:'https://shop/repair/1',payment_url:'https://shop/repair/1/payment',track_url:'https://shop/track'}),render:(text,ctx)=>text==='body'?JSON.stringify(ctx):text};
  throw Error(name);
 }};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..','notify.js'),'utf8'),sandbox);
 const notify=sandbox.module.exports;
 await notify.notifyWorkStatusChange({work_status:'in_progress'},{email:'walk@example.invalid',is_walk_in:true});
 assert.equal(sent[0].to,'walk@example.invalid');assert.ok(sent[0].text.includes('https://shop/track'));assert.ok(!sent[0].text.includes('/repair/1'));
 await notify.notifyStatusChange({},null);assert.equal(sent.length,1);
 await notify.notifyWorkStatusChange({work_status:'in_progress'},{email:'member@example.invalid'});assert.ok(sent[1].text.includes('/repair/1'));
});
