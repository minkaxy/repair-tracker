const nodemailer = require('nodemailer');
const { getSetting, setSetting } = require('./db');

// ---------- Email (SMTP via nodemailer) ----------
// Settings can be configured in the admin UI (stored in the DB) or via .env —
// DB values win when present, .env is the fallback for Docker/env-based deploys.
function getSmtpConfig() {
  return {
    host: getSetting('smtp_host') || process.env.SMTP_HOST || '',
    port: Number(getSetting('smtp_port') || process.env.SMTP_PORT || 587),
    secure: (getSetting('smtp_secure') || process.env.SMTP_SECURE) === 'true',
    user: getSetting('smtp_user') || process.env.SMTP_USER || '',
    pass: getSetting('smtp_pass') || process.env.SMTP_PASS || '',
    from: getSetting('smtp_from') || process.env.SMTP_FROM || getSetting('smtp_user') || process.env.SMTP_USER || '',
  };
}

// Rebuilt on every send (cheap enough for this app's volume) so changes made in
// the admin settings UI take effect immediately without a server restart.
function getTransporter() {
  const cfg = getSmtpConfig();
  if (!cfg.host || !cfg.user || !cfg.pass) return null;
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure, // true for port 465, false for 587/25
    auth: { user: cfg.user, pass: cfg.pass },
  });
}

// Returns { sent:true } | { dryRun:true } | { error }
async function sendEmail({ to, subject, text, html }) {
  if (!to) return { error: 'no recipient' };
  const t = getTransporter();
  if (!t) {
    console.log(`[EMAIL:DRY-RUN] ยังไม่ได้ตั้งค่า SMTP — จำลองการส่งอีเมล\n  to: ${to}\n  subject: ${subject}\n  body: ${text}`);
    return { dryRun: true };
  }
  try {
    await t.sendMail({
      from: getSmtpConfig().from,
      to,
      subject,
      text,
      html: html || undefined,
    });
    return { sent: true };
  } catch (err) {
    console.error('sendEmail error:', err.message);
    return { error: err.message };
  }
}

// ---------- LINE Messaging API ----------
// Settings can be configured in the admin UI (stored in the DB) or via .env —
// DB values win when present, .env is the fallback for Docker/env-based deploys.
// Old "LINE Notify" service was discontinued by LINE on March 31, 2025 — this uses its
// recommended replacement, the Messaging API push endpoint.
function getLineConfig() {
  return {
    token: getSetting('line_channel_access_token') || process.env.LINE_CHANNEL_ACCESS_TOKEN || '',
    secret: getSetting('line_channel_secret') || process.env.LINE_CHANNEL_SECRET || '',
    adminUserId: getSetting('line_admin_user_id') || process.env.LINE_ADMIN_USER_ID || '',
  };
}

// Where internal "new ticket" / "needs attention" notifications go.
function getAdminContacts() {
  return {
    email: getSetting('admin_email') || process.env.ADMIN_EMAIL || '',
    lineUserId: getLineConfig().adminUserId,
  };
}

// No message bodies, access tokens or reply tokens are stored in diagnostic records.
function recordLine(key, value) {
  try { setSetting(key,JSON.stringify(value)); } catch { console.error('Unable to save LINE diagnostic'); }
}
function lineDiagnostic(key) {
  try { return JSON.parse(getSetting(key) || 'null'); } catch { return null; }
}
async function lineRequest(endpoint, body) {
  const {token}=getLineConfig();
  if(!token) return {error:'ยังไม่ได้ตั้งค่า Channel Access Token',code:'NOT_CONFIGURED'};
  try {
    const response=await fetch('https://api.line.me/v2/bot/'+endpoint,{
      method:body?'POST':'GET',signal:AbortSignal.timeout(10000),
      headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},
      ...(body?{body:JSON.stringify(body)}:{}),
    });
    const requestId=response.headers.get('x-line-request-id');
    if(!response.ok) {
      // Read the response but retain only a safe, actionable summary.
      await response.text();
      const hints={400:'ข้อมูลผู้รับ ข้อความ หรือ reply token ไม่ถูกต้อง/หมดอายุ',401:'Channel Access Token ไม่ถูกต้องหรือหมดอายุ',403:'Channel ไม่มีสิทธิ์เรียก API นี้',429:'เกินโควตาข้อความหรืออัตราการเรียก API'};
      return {error:hints[response.status] || 'LINE API ไม่พร้อมใช้งาน',status:response.status,requestId};
    }
    const data=await response.json().catch(()=>({}));
    return {sent:true,status:response.status,requestId,data};
  } catch(e) {return {error:e.name==='TimeoutError' || e.name==='AbortError' ? 'เชื่อมต่อ LINE เกินเวลา 10 วินาที' : 'เชื่อมต่อ LINE ไม่สำเร็จ ตรวจสอบเครือข่าย/DNS/TLS',code:'NETWORK_ERROR'};}
}
async function sendLinePush(userId, message) {
  let result;
  if(typeof userId!=='string' || !userId.trim()) result={error:'ยังไม่ได้ตั้งค่า LINE User ID ของผู้รับ'};
  else if(typeof message!=='string' || !message.trim() || message.length>5000) result={error:'ข้อความ LINE ต้องยาว 1–5,000 ตัวอักษร'};
  else result=await lineRequest('message/push',{to:userId.trim(),messages:[{type:'text',text:message}]});
  const {data,...summary}=result;recordLine('line_push_last',{at:new Date().toISOString(),...summary});
  return summary;
}
async function sendLineReply(replyToken, message, {userIdMenu=false}={}) {
  const content={type:'text',text:message};
  if(userIdMenu)content.quickReply={items:[{type:'action',action:{type:'postback',label:'ขอ User ID',data:'rt:userid',displayText:'ขอ User ID'}}]};
  const result=typeof replyToken!=='string' || !replyToken ? {error:'ไม่มี reply token'}
    : await lineRequest('message/reply',{replyToken,messages:[content]});
  const {data,...summary}=result;recordLine('line_reply_last',{at:new Date().toISOString(),...summary});
  return summary;
}
async function checkLineConnection() {
  const result=await lineRequest('info');
  return result.error?result:{sent:true,status:result.status,requestId:result.requestId,botName:result.data.displayName,basicId:result.data.basicId};
}
module.exports = { sendEmail, sendLinePush, sendLineReply, getSmtpConfig, getLineConfig, getAdminContacts, recordLine, lineDiagnostic, checkLineConnection };
