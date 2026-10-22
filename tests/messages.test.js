const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
test('custom email/LINE text, variables, URL validation and default fallback',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'messages-'));
 fs.mkdirSync(path.join(dir,'data'));
 for(const f of ['db.js','message_templates.js','notify.js','notifications.js'])fs.copyFileSync(path.resolve(__dirname,'..',f),path.join(dir,f));
 fs.symlinkSync(path.resolve(__dirname,'../node_modules'),path.join(dir,'node_modules'),'dir');
 const {db,setSetting}=require(path.join(dir,'db.js'));
 try{
  const m=require(path.join(dir,'message_templates.js'));
  assert.equal(m.normalizeWebsite('https','repair.example.com:8443/app/'),'https://repair.example.com:8443/app');
  assert.equal(m.normalizeWebsite('http','192.168.1.1:3000'),'http://192.168.1.1:3000');
  for(const address of ['javascript:alert(1)','user:pass@example.com','example.com/#x','example.com?x=1','example.com\\evil','bad host'])assert.throws(()=>m.normalizeWebsite('https',address));
  assert.throws(()=>m.normalizeWebsite('ftp','example.com'));
  const original=m.getTemplates('report');
  assert.throws(()=>m.saveTemplates('report',{subject:'Hi',email:'{{unknown}}',line:'Line'}));
  assert.deepEqual(m.getTemplates('report'),original);
  setSetting('notification_website_url','https://repair.example.com:8443/app');
  m.saveTemplates('report',{subject:'Ticket {{ticket_no}}',email:'เรียน {{customer_name}} {{payment_url}}',line:'LINE {{ticket_no}} {{website_url}}'});
  const emails=[],lines=[];
  require.cache[require.resolve(path.join(dir,'notifications.js'))]={id:path.join(dir,'notifications.js'),filename:path.join(dir,'notifications.js'),loaded:true,exports:{sendEmail:async x=>emails.push(x),sendLinePush:async(to,text)=>lines.push({to,text}),getAdminContacts:()=>({email:'admin@example.invalid',lineUserId:'admin-line'})}};
  const notify=require(path.join(dir,'notify.js'));
  const repair={id:7,ticket_no:'TEST',first_name:'สมชาย',last_name:'ตัวอย่าง',repair_fee:100,status:'paid',work_status:'done',work_result:'success'};
  const user={email:'customer@example.invalid',line_user_id:'customer-line'};
  await notify.notifyRepairReport(repair,user);
  assert.equal(emails[0].subject,'Ticket TEST');
  assert.equal(emails[0].text,'เรียน สมชาย ตัวอย่าง https://repair.example.com:8443/app/repair/7/payment');
  assert.equal(lines[0].text,'LINE TEST https://repair.example.com:8443/app');
  assert.equal(m.render('{{issue}}',{issue:'{{payment_url}}'}),'{{payment_url}}');
  for(const event of Object.keys(m.EVENTS))m.validateTemplates(m.getTemplates(event));
  for(const name of ['notifyNewTicket','notifyStatusChange','notifyWorkStatusChange','notifyInboundArrived','notifyAssigned','notifyDiagnosisReady','notifyApprovalDecision','notifyPaymentSubmitted','notifyPaymentConfirmed','notifyCancelledRefund'])await notify[name](repair,user);
  await notify.notifyTrackingException(repair,'inbound');
  assert.ok(emails.length>10); assert.ok(lines.length>10);
  assert.ok(emails.every(x=>!x.text.includes('localhost')));
  m.saveTemplates('report',m.EVENTS.report);assert.deepEqual(m.getTemplates('report'),original);
 }finally{db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
