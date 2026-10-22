const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createEmailVerification}=require('../email_verification');
test('email activation, expiry, reuse, resend, conflicts and failed SMTP',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'email-test-'));fs.mkdirSync(path.join(dir,'data'));fs.copyFileSync(path.resolve(__dirname,'../db.js'),path.join(dir,'db.js'));fs.symlinkSync(path.resolve(__dirname,'../node_modules'),path.join(dir,'node_modules'),'dir');
 const {db}=require(path.join(dir,'db.js'));
 try{
  db.prepare("INSERT INTO users(email,password_hash,first_name,last_name,phone,account_active) VALUES ('old@example.com','hash','A','B','0',0)").run();
  let mail;let fail=false;
  const service=createEmailVerification({db,send:async m=>{mail=m;return fail?{error:'failed'}:{sent:true};},getBaseUrl:()=> 'https://repair.example.com',configured:()=>true});
  const user=()=>db.prepare('SELECT * FROM users WHERE id=1').get();
  const token=()=>mail.text.match(/token=([a-f0-9]{64})/)[1];
  await service.request(1,'old@example.com');const first=token();assert.equal(user().account_active,0);assert.notEqual(user().email_token_hash,first);
  assert.equal(service.pending(first).id,1);assert.equal(user().account_active,0);
  service.confirm(first);assert.equal(user().account_active,1);assert.equal(user().email_verified_for,'old@example.com');assert.throws(()=>service.confirm(first));
  db.prepare('UPDATE users SET email_token_sent_at=0').run();
  await service.request(1,'new@example.com');const change=token();assert.equal(user().email,'old@example.com');
  assert.throws(()=>service.confirm('invalid'));
  db.prepare('UPDATE users SET email_token_expires=0').run();assert.throws(()=>service.confirm(change));
  db.prepare('UPDATE users SET email_token_sent_at=0').run();await service.request(1,'new@example.com');const resent=token();assert.throws(()=>service.confirm(change));
  service.confirm(resent);assert.equal(user().email,'new@example.com');
  await assert.rejects(service.request(1,'another@example.com'),/60/);
  db.prepare("INSERT INTO users(email,password_hash,first_name,last_name,phone) VALUES ('taken@example.com','hash','C','D','1')").run();
  await assert.rejects(service.request(1,'taken@example.com'),/ถูกใช้/);
  db.prepare('UPDATE users SET email_token_sent_at=0').run();fail=true;await assert.rejects(service.request(1,'fail@example.com'));assert.equal(user().email,'new@example.com');assert.equal(user().email_token_hash,null);
  const noSmtp=createEmailVerification({db,configured:()=>false});await assert.rejects(noSmtp.request(1,'new@example.com'),/SMTP/);
 }finally{db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
