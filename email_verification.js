const crypto=require('crypto');
const validEmail=value=>typeof value==='string' && value.length<=254 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value);
const hash=token=>crypto.createHash('sha256').update(token).digest('hex');
function createEmailVerification({db,send,getBaseUrl,configured}) {
 async function request(userId,email) {
  email=typeof email==='string'?email.trim().toLowerCase():'';
  if(!validEmail(email)) throw Error('รูปแบบ E-mail ไม่ถูกต้อง');
  if(!configured()) throw Error('ระบบยังไม่ได้ตั้งค่า SMTP กรุณาติดต่อ Admin บัญชียังไม่ถูกเปิดใช้งาน/อีเมลยังไม่เปลี่ยน');
  const user=db.prepare('SELECT * FROM users WHERE id=?').get(userId);
  if(!user) throw Error('ไม่พบบัญชี');
  if(db.prepare('SELECT id FROM users WHERE lower(email)=? AND id<>?').get(email,userId)) throw Error('E-mail นี้ถูกใช้แล้ว');
  if(user.email_token_sent_at && Date.now()-user.email_token_sent_at<60000) throw Error('กรุณารอ 60 วินาทีก่อนขอลิงก์ใหม่');
  const token=crypto.randomBytes(32).toString('hex'), digest=hash(token), now=Date.now();
  const base=new URL(getBaseUrl());if(!['http:','https:'].includes(base.protocol))throw Error('URL เว็บไซต์ไม่ถูกต้อง');
  db.prepare('UPDATE users SET pending_email=?,email_token_hash=?,email_token_expires=?,email_token_sent_at=?,email_token_old_email=? WHERE id=?').run(email,digest,now+30*60000,now,user.email,userId);
  let result;
  try{result=await send({to:email,subject:'ยืนยัน E-mail — Repair Tracker',text:`กรุณายืนยัน E-mail เพื่อเปิดใช้บัญชีหรือเปลี่ยนอีเมล\n${base.href.replace(/\/+$/,'')}/email/confirm?token=${token}\n\nลิงก์มีอายุ 30 นาที และใช้ได้ครั้งเดียว หากไม่ได้ทำรายการนี้ ไม่ต้องกดยืนยัน`});}catch{result={error:true};}
  if(!result?.sent){db.prepare('UPDATE users SET pending_email=NULL,email_token_hash=NULL,email_token_expires=NULL WHERE id=? AND email_token_hash=?').run(userId,digest);throw Error('ส่ง E-mail ไม่สำเร็จ กรุณาตรวจ SMTP หรือขอลิงก์ใหม่ภายหลัง อีเมลเดิมยังไม่เปลี่ยน');}
 }
 function pending(token) {
  if(typeof token!=='string'||! /^[a-f0-9]{64}$/.test(token))return null;
  return db.prepare('SELECT * FROM users WHERE email_token_hash=? AND email_token_expires>? AND email=email_token_old_email').get(hash(token),Date.now()) || null;
 }
 function confirm(token) {
  return db.transaction(()=>{
   const user=pending(token);if(!user)throw Error('ลิงก์ไม่ถูกต้อง หมดอายุ หรือถูกใช้ไปแล้ว กรุณาขอลิงก์ใหม่');
   if(db.prepare('SELECT id FROM users WHERE lower(email)=? AND id<>?').get(user.pending_email,user.id))throw Error('E-mail นี้ถูกใช้แล้ว กรุณาเลือกอีเมลอื่น');
   db.prepare("UPDATE users SET email=pending_email,email_verified_for=pending_email,email_verified_at=datetime('now'),account_active=1,pending_email=NULL,email_token_hash=NULL,email_token_expires=NULL,email_token_old_email=NULL WHERE id=?").run(user.id);
   return user.id;
  })();
 }
 return {request,pending,confirm};
}
module.exports={createEmailVerification,validEmail};
