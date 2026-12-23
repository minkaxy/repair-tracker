require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const multer = require('multer');
const cookieParser = require('cookie-parser');

const {
  db, generateTicketNo, CARRIERS, getSetting, setSetting,
  STATUS_LABELS, WORK_STATUS_LABELS, WORK_RESULT_LABELS, APPROVAL_STATUS_LABELS, PAYMENT_STATUS_LABELS,
  TRACKING_STATUS_LABELS, TRACKING_STATUS_BADGE_GROUP,
} = require('./db');
const { sendEmail, sendLineReply, sendLinePush, recordLine, lineDiagnostic, checkLineConnection, getSmtpConfig, getLineConfig, getAdminContacts } = require('./notifications');
const {
  notifyNewTicket, notifyStatusChange, notifyWorkStatusChange, formatWorkStatus,
  notifyAssigned, notifyDiagnosisReady, notifyApprovalDecision,
  notifyRepairReport, notifyPaymentSubmitted, notifyPaymentConfirmed, notifyCancelledRefund,
} = require('./notify');
const { checkRepairTracking, pollAllActiveRepairs } = require('./tracking');

const SOCIAL_CHANNELS = { facebook: 'Facebook', instagram: 'Instagram', tiktok: 'TikTok', line: 'LINE', other: 'อื่นๆ' };
function socialValues(body) {
  const channel = Object.hasOwn(SOCIAL_CHANNELS, body.social_channel) ? body.social_channel : null;
  return [channel, channel === 'other' && typeof body.social_other === 'string' ? body.social_other.trim().slice(0, 200) || null : null,
    channel && typeof body.social_contact_name === 'string' ? body.social_contact_name.trim().slice(0, 200) || null : null];
}
function socialLabel(repair) {
  return (SOCIAL_CHANNELS[repair.social_channel] || 'ไม่ระบุ') +
    (repair.social_channel === 'other' && repair.social_other ? ': ' + repair.social_other : '') +
    (repair.social_contact_name ? ' — ชื่อที่ติดต่อ: ' + repair.social_contact_name : '');
}
function socialSummary(repair) {
  const channel = repair.social_channel === 'other' && repair.social_other
    ? repair.social_other : (SOCIAL_CHANNELS[repair.social_channel] || 'ไม่ระบุ');
  return (repair.social_contact_name || '-') + '/' + channel;
}
const { restoreDatabase } = require('./restore');
const app = express();
// The update supervisor opens traffic only after a successful boot/commit.
let otaServing = process.env.REPAIR_OTA_BOOT !== '1';
process.on('message', message => { if(message && message.type === 'serve') otaServing=true; });
app.use((req,res,next)=>otaServing ? next() : res.status(503).send('กำลังเริ่มระบบหลังอัปเดต กรุณารอสักครู่'));
app.locals.SOCIAL_CHANNELS = SOCIAL_CHANNELS;
app.locals.socialLabel = socialLabel;
app.locals.socialSummary = socialSummary;
const PORT = process.env.PORT || 3000;
const APP_BASE_URL = process.env.APP_BASE_URL || `http://localhost:${PORT}`;

const UPLOAD_DIR = path.join(__dirname, 'data', 'uploads');
const BRANDING_DIR = path.join(__dirname, 'data', 'branding');
const BACKUP_DIR = path.join(__dirname, 'data', 'backups');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(BRANDING_DIR, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// LINE webhook needs the raw request body to verify the signature, so it's
// registered BEFORE the express.json() body parser, and only for that one path.
const {createLineWebhook}=require('./line_webhook');
app.post('/line/webhook', express.raw({type:'*/*',limit:'1mb'}), createLineWebhook({getConfig:getLineConfig,reply:sendLineReply,record:recordLine,menuReply:event=>require('./line_menu_pages').replyForEvent(event)||require('./line_menu').replyForEvent(event),
  hasReceivedId:id=>!!db.prepare('SELECT 1 FROM line_onboarding WHERE user_id=?').get(id) || !!db.prepare('SELECT 1 FROM users WHERE line_user_id=?').get(id),
  markReceivedId:id=>db.prepare('INSERT OR IGNORE INTO line_onboarding(user_id) VALUES (?)').run(id),
  getAutoReply:lineAutoReplyConfig}));

app.use(express.urlencoded({ extended: true }));
app.use('/admin/line-menus',express.json({limit:'16mb'}));
app.use(express.json());
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOAD_DIR));
app.use('/branding', express.static(BRANDING_DIR));

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${crypto.randomUUID()}${ext}`);
    },
  }),
  limits: { fileSize: 8 * 1024 * 1024, files: 5 },
  fileFilter: (req, file, cb) => {
    const imageTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    // Waybill/slip-style fields also accept PDF, since customers often have a PDF receipt.
    const documentFields = ['dropoff_label', 'return_dropoff_label', 'payment_slip'];
    const allowed = documentFields.includes(file.fieldname) ? [...imageTypes, 'application/pdf'] : imageTypes;
    if (!allowed.includes(file.mimetype)) {
      const kinds = documentFields.includes(file.fieldname) ? 'รูปภาพหรือ PDF (jpg, png, webp, gif, pdf)' : 'รูปภาพ (jpg, png, webp, gif)';
      return cb(new Error(`รองรับเฉพาะไฟล์${kinds}`));
    }
    cb(null, true);
  },
});

// Separate uploader for branding assets (logo / favicon): single file, saved with a
// fixed base name so old versions are cleanly replaced.
function brandingUpload(fieldName, baseName) {
  return multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => cb(null, BRANDING_DIR),
      filename: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase() || '.png';
        cb(null, `${baseName}${ext}`);
      },
    }),
    limits: { fileSize: 2 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => {
      const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/x-icon', 'image/vnd.microsoft.icon', 'image/svg+xml'];
      if (!allowed.includes(file.mimetype)) return cb(new Error('รองรับเฉพาะไฟล์รูปภาพ (png, jpg, webp, ico, svg)'));
      cb(null, true);
    },
  }).single(fieldName);
}

app.use(
  session({
    secret: process.env.SESSION_SECRET || 'change-this-secret-in-env',
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 1000 * 60 * 60 * 24 * 7 }, // 7 days
  })
);

// A restore invalidates every existing login, including sessions held by other browsers.
app.use((req, res, next) => {
  const generation = db.restoreGeneration || 0;
  if (req.session.user && (req.session.databaseGeneration || 0) !== generation) {
    return req.session.destroy(() => res.redirect('/login'));
  }
  req.session.databaseGeneration = generation;
  if (!req.session.restoreToken) req.session.restoreToken = crypto.randomBytes(32).toString('hex');
  res.locals.restoreToken = req.session.restoreToken;
  next();
});

// Refresh account identity on every request; pending signups cannot use protected routes.
app.use((req,res,next)=>{
 if(req.session.user){
  const user=db.prepare('SELECT * FROM users WHERE id=?').get(req.session.user.id);
  if(!user || !user.account_active)return req.session.destroy(()=>res.redirect('/login'));
  Object.assign(req.session.user,{email:user.email,first_name:user.first_name,last_name:user.last_name,role:user.role,can_receive_payment:user.can_receive_payment});
 }
 next();
});
// Make current user available in all views
app.use((req, res, next) => {
  res.locals.currentUser = req.session.user || null;
  res.locals.canReceivePayment = repair => canReceivePayment(req.session.user, repair);
  next();
});

// ---------- Theme (light / dark / auto) ----------
// Logged-in users store their preference in the DB (persists across devices);
// guests fall back to a cookie. Either way res.locals.themePreference is what
// gets rendered into the page for the early <head> script to apply.
app.use((req, res, next) => {
  let pref = 'auto';
  if (req.session.user) {
    const row = db.prepare('SELECT theme_preference FROM users WHERE id = ?').get(req.session.user.id);
    pref = (row && row.theme_preference) || 'auto';
  } else if (req.cookies && req.cookies.theme) {
    pref = req.cookies.theme;
  }
  if (!['light', 'dark', 'auto'].includes(pref)) pref = 'auto';
  res.locals.themePreference = pref;
  next();
});

// ---------- Site branding (logo / favicon / shop name / homepage message) ----------
app.use((req, res, next) => {
  res.locals.lineOaId = getSetting('line_oa_id') || '';
  res.locals.lineOaName = getSetting('line_oa_name') || '';
  res.locals.lineOaQr = getSetting('line_oa_qr_filename') || '';
  res.locals.lineOaQrMode = getSetting('line_oa_qr_mode') || 'auto';
  res.locals.lineOaFriendUrl = res.locals.lineOaId ? 'https://line.me/R/ti/p/'+encodeURIComponent(res.locals.lineOaId) : '';
  res.locals.siteLogo = getSetting('logo_filename');
  res.locals.siteFavicon = getSetting('favicon_filename');
  res.locals.shopName = getSetting('shop_name') || '';
  res.locals.shopAddress = getSetting('shop_address') || '';
  res.locals.shopPhone = getSetting('shop_phone') || '';
  res.locals.homepageMessage = getSetting('homepage_message') || '';
  next();
});

// ---------- Helpers ----------
function requireLogin(req, res, next) {
  if (!req.session.user) return res.redirect('/login');
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session.user || req.session.user.role !== 'admin') {
    return res.status(403).send('ไม่มีสิทธิ์เข้าถึงหน้านี้');
  }
  next();
}

// role === 'admin' acts as the supervisor: full access to every ticket and can
// assign work to anyone. role === 'staff' can self-assign and work only on
// tickets assigned to them.
function isTeamMember(user) {
  return !!user && (user.role === 'staff' || user.role === 'admin');
}

function requireTeam(req, res, next) {
  if (!isTeamMember(req.session.user)) return res.status(403).send('ไม่มีสิทธิ์เข้าถึงหน้านี้');
  next();
}

// Whether this user is allowed to work on / manage this specific ticket:
// admins can manage anything, staff only what's assigned to them.
function canManageRepair(user, repair) {
  if (!isTeamMember(user)) return false;
  if (user.role === 'admin') return true;
  return repair.assigned_to === user.id;
}

function canReceivePayment(user, repair) {
  return canManageRepair(user, repair) && (user.role === 'admin' || user.can_receive_payment === 1);
}

function requirePaymentPermission(req, res, next) {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  if (!canReceivePayment(req.session.user, repair)) return res.status(403).send('ไม่มีสิทธิ์รับเงินสำหรับงานนี้');
  if (req.body.settings_token !== req.session.restoreToken) return res.status(403).send('กรุณารีเฟรชหน้าแล้วลองใหม่');
  next();
}

function getRepairCustomer(repair) {
  return repair.is_walk_in ? (repair.walk_in_email ? {email:repair.walk_in_email,is_walk_in:true} : null) : getUserById(repair.user_id);
}

function getRepairOr404(id) {
  return db.prepare('SELECT * FROM repairs WHERE id = ?').get(id);
}

function getUserById(id) {
  if (!id) return null;
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

function getPhotos(repairId, photoType) {
  if (photoType) {
    return db
      .prepare('SELECT * FROM repair_photos WHERE repair_id = ? AND photo_type = ? ORDER BY uploaded_at ASC')
      .all(repairId, photoType);
  }
  return db.prepare('SELECT * FROM repair_photos WHERE repair_id = ? ORDER BY uploaded_at ASC').all(repairId);
}

function savePhotos(repairId, files, photoType = 'product') {
  const stmt = db.prepare(
    'INSERT INTO repair_photos (repair_id, filename, original_name, photo_type) VALUES (?, ?, ?, ?)'
  );
  for (const file of files || []) {
    stmt.run(repairId, file.filename, file.originalname, photoType);
  }
}

// ---------- Theme preference ----------
app.post('/theme', (req, res) => {
  let theme = (req.body.theme || 'auto').trim();
  if (!['light', 'dark', 'auto'].includes(theme)) theme = 'auto';

  // Always set a cookie so the choice applies immediately, incl. for guests
  res.cookie('theme', theme, { maxAge: 1000 * 60 * 60 * 24 * 365, httpOnly: false, sameSite: 'lax' });

  if (req.session.user) {
    db.prepare('UPDATE users SET theme_preference = ? WHERE id = ?').run(theme, req.session.user.id);
  }

  const back = req.get('Referer') || '/';
  res.redirect(back);
});

require('./update-routes').install(app, requireAdmin, {db,getSetting,setSetting});
require('./display_settings').install(app, requireAdmin);
require('./line_menu').install(app, requireAdmin);
require('./line_menu_pages').install(app, requireAdmin);

// ---------- Admin: site settings (logo / favicon / bank / SMTP / LINE / homepage) ----------
function lineAutoReplyConfig() {
  return {enabled:getSetting('line_auto_reply_enabled')==='true',text:getSetting('line_auto_reply_text') || ''};
}
function adminSettingsLocals() {
  const smtp = getSmtpConfig();
  const line = getLineConfig();
  return {
    bankName: getSetting('bank_name'),
    bankAccountName: getSetting('bank_account_name'),
    bankAccountNumber: getSetting('bank_account_number'),
    smtpHost: getSetting('smtp_host') || process.env.SMTP_HOST || '',
    smtpPort: getSetting('smtp_port') || process.env.SMTP_PORT || '587',
    smtpSecure: (getSetting('smtp_secure') || process.env.SMTP_SECURE) === 'true',
    smtpUser: getSetting('smtp_user') || process.env.SMTP_USER || '',
    smtpFrom: getSetting('smtp_from') || process.env.SMTP_FROM || '',
    smtpPassSet: !!smtp.pass,
    adminEmail: getSetting('admin_email') || process.env.ADMIN_EMAIL || '',
    lineResult: null,
    lineAutoReply: lineAutoReplyConfig(),
    lineWebhookUrl: require('./message_templates').getAppBaseUrl()+'/line/webhook',
    lineDiagnostics: ['line_webhook_last','line_reply_last','line_push_last'].map(key=>({key,value:lineDiagnostic(key)})),
    lineTokenSet: !!line.token,
    lineSecretSet: !!line.secret,
    lineAdminUserId: line.adminUserId,
    shopName: getSetting('shop_name') || '',
    shopAddress: getSetting('shop_address') || '',
    shopPhone: getSetting('shop_phone') || '',
    homepageMessage: getSetting('homepage_message') || '',
  };
}

app.post('/admin/settings/smtp', requireAdmin, (req, res) => {
  setSetting('smtp_host', (req.body.smtp_host || '').trim());
  setSetting('smtp_port', (req.body.smtp_port || '').trim() || '587');
  setSetting('smtp_secure', req.body.smtp_secure === 'on' ? 'true' : 'false');
  setSetting('smtp_user', (req.body.smtp_user || '').trim());
  setSetting('smtp_from', (req.body.smtp_from || '').trim());
  setSetting('admin_email', (req.body.admin_email || '').trim());
  // Only overwrite the password if a new one was actually typed — leaving it
  // blank keeps whatever's already saved instead of wiping it out.
  if ((req.body.smtp_pass || '').trim()) {
    setSetting('smtp_pass', req.body.smtp_pass.trim());
  }
  res.render('admin_settings', { error: null, saved: 'smtp', ...adminSettingsLocals() });
});

app.post('/admin/settings/line', requireAdmin, (req, res) => {
  setSetting('line_admin_user_id', (req.body.line_admin_user_id || '').trim());
  if ((req.body.line_channel_access_token || '').trim()) {
    setSetting('line_channel_access_token', req.body.line_channel_access_token.trim());
  }
  if ((req.body.line_channel_secret || '').trim()) {
    setSetting('line_channel_secret', req.body.line_channel_secret.trim());
  }
  res.render('admin_settings', { error: null, saved: 'line', ...adminSettingsLocals() });
});

app.post('/admin/settings/line/auto-reply', requireAdmin, (req,res)=>{
  if(req.body.settings_token!==req.session.restoreToken)return res.status(403).send('กรุณารีเฟรชหน้าแล้วลองใหม่');
  const enabled=req.body.enabled==='on';
  const text=typeof req.body.text==='string'?req.body.text.trim():'';
  if(text.length>4000 || (enabled && !text))return res.status(400).render('admin_settings',{...adminSettingsLocals(),lineAutoReply:{enabled,text},error:'กรอกข้อความตอบกลับ 1–4,000 ตัวอักษรก่อนเปิดใช้งาน',saved:null,lineResult:'ยังไม่ได้บันทึกการตอบกลับอัตโนมัติ'});
  db.transaction(()=>{setSetting('line_auto_reply_enabled',enabled?'true':'false');setSetting('line_auto_reply_text',text);})();
  res.redirect('/admin/settings#line');
});

// ---------- Official Account identity and add-friend QR ----------
const QRCode = require('qrcode');
function normalizeOaId(value) {
  if(typeof value!=='string') throw new Error('กรุณากรอก LINE OA ID');
  const id=value.trim();
  if(!id) return '';
  const normalized=id.startsWith('@')?id:'@'+id;
  if(!/^@[A-Za-z0-9._-]{1,64}$/.test(normalized)) throw new Error('LINE OA ID ต้องเป็น @ID เช่น @728ljudx ไม่ใช่ URL หรือ User ID');
  if(/^@U[0-9a-f]{32}$/.test(normalized)) throw new Error('กรุณาใช้ @ID ของ OA ไม่ใช่ User ID ของผู้รับ');
  return normalized;
}
const oaUpload=multer({
  storage:multer.diskStorage({destination:(req,file,cb)=>cb(null,BRANDING_DIR),filename:(req,file,cb)=>cb(null,'line-oa-'+crypto.randomUUID()+'.'+({'image/png':'png','image/jpeg':'jpg','image/webp':'webp'}[file.mimetype]))}),
  limits:{fileSize:3*1024*1024,files:1,fields:5},
  fileFilter:(req,file,cb)=>['image/png','image/jpeg','image/webp'].includes(file.mimetype)?cb(null,true):cb(new Error('รองรับรูป QR แบบ PNG, JPG หรือ WebP เท่านั้น')),
}).single('line_oa_qr');
app.get('/line/oa-qr.png',async(req,res)=>{
  const id=getSetting('line_oa_id');
  if(!id) return res.status(404).send('ยังไม่ได้ตั้งค่า LINE OA');
  try {
    const image=await QRCode.toBuffer('https://line.me/R/ti/p/'+encodeURIComponent(id),{type:'png',width:320,margin:4,errorCorrectionLevel:'M'});
    res.set('Cache-Control','no-store').type('png').send(image);
  }catch{res.status(500).send('สร้าง QR ไม่สำเร็จ');}
});
app.post('/admin/settings/line/oa',requireAdmin,(req,res)=>{
  oaUpload(req,res,error=>{
    try {
      if(error) throw new Error(error.code==='LIMIT_FILE_SIZE'?'รูปต้องไม่เกิน 3 MB':error.message);
      if(req.body.settings_token!==req.session.restoreToken) throw new Error('กรุณาเปิดหน้าตั้งค่าใหม่');
      const id=normalizeOaId(req.body.line_oa_id);
      const mode=req.body.line_oa_qr_mode;
      if(!['auto','upload'].includes(mode)) throw new Error('กรุณาเลือกวิธีแสดง QR');
      if(!id) throw new Error('กรุณากรอก LINE OA ID ของร้าน');
      const file=req.file?.filename || getSetting('line_oa_qr_filename');
      if(mode==='upload' && (!file || !fs.existsSync(path.join(BRANDING_DIR,path.basename(file))))) throw new Error('กรุณาอัปโหลดรูป QR ก่อนเลือกใช้รูป');
      // Basic signature check rejects files whose content doesn't match the image type.
      if(req.file) {
        const bytes=fs.readFileSync(req.file.path);
        const valid=req.file.mimetype==='image/png'?bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):
          req.file.mimetype==='image/jpeg'?bytes[0]===255&&bytes[1]===216&&bytes[2]===255:
          bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP';
        if(!valid) throw new Error('ไฟล์ที่เลือกไม่ใช่รูปภาพตามชนิดที่ระบุ');
      }
      db.transaction(()=>{
        setSetting('line_oa_id',id);setSetting('line_oa_name',typeof req.body.line_oa_name==='string'?req.body.line_oa_name.trim().slice(0,100):'');
        setSetting('line_oa_qr_mode',mode);if(req.file)setSetting('line_oa_qr_filename',req.file.filename);
      })();
      res.redirect('/admin/settings#line');
    }catch(e){if(req.file)fs.rmSync(req.file.path,{force:true});res.status(400).render('admin_settings',{...adminSettingsLocals(),error:e.message,saved:null,lineResult:'ยังไม่ได้บันทึกข้อมูล OA กรุณาตรวจช่องกรอกด้านบน'});}
  });
});
app.post('/admin/settings/line/oa-import',requireAdmin,async(req,res)=>{
  if(req.body.settings_token!==req.session.restoreToken) return res.status(403).send('กรุณาเปิดหน้าตั้งค่าใหม่');
  const result=await checkLineConnection();
  try {
    if(result.error) throw new Error(result.error);
    const id=normalizeOaId(result.basicId);
    if(!id) throw new Error('LINE ไม่ส่ง Basic ID กลับมา กรุณากรอกเอง');
    db.transaction(()=>{setSetting('line_oa_id',id);setSetting('line_oa_name',result.botName || '');setSetting('line_oa_qr_mode','auto');})();
    res.redirect('/admin/settings#line');
  }catch(e){res.status(400).render('admin_settings',{...adminSettingsLocals(),error:e.message,saved:null,lineResult:'ดึงข้อมูล OA ไม่สำเร็จ'});}
});

app.post('/admin/settings/line/check', requireAdmin, async (req,res)=>{
  if(req.body.settings_token!==req.session.restoreToken) return res.status(403).send('กรุณาเปิดหน้าตั้งค่าใหม่');
  const result=await checkLineConnection();
  res.render('admin_settings',{...adminSettingsLocals(),error:null,saved:null,lineResult:result.error ? result.error : `Token ใช้งานได้ — บัญชี ${result.botName || '-'} (${result.basicId || '-'})`});
});
app.post('/admin/settings/line/test', requireAdmin, async (req,res)=>{
  if(req.body.settings_token!==req.session.restoreToken) return res.status(403).send('กรุณาเปิดหน้าตั้งค่าใหม่');
  const result=await sendLinePush(getLineConfig().adminUserId,'ข้อความทดสอบจาก Repair Tracker: ระบบเชื่อมต่อ LINE Messaging API แล้ว');
  res.render('admin_settings',{...adminSettingsLocals(),error:null,saved:null,lineResult:result.error || 'LINE API รับคำขอแล้ว โปรดตรวจข้อความใน LINE ของ Admin (ยังไม่ใช่การยืนยันว่าผู้รับได้รับแล้ว)'});
});

app.post('/admin/settings/homepage', requireAdmin, (req, res) => {
  setSetting('shop_name', (req.body.shop_name || '').trim());
  setSetting('shop_address', (req.body.shop_address || '').trim());
  setSetting('shop_phone', (req.body.shop_phone || '').trim());
  setSetting('homepage_message', (req.body.homepage_message || '').trim());
  res.render('admin_settings', { error: null, saved: 'homepage', ...adminSettingsLocals() });
});

app.get('/admin/settings', requireAdmin, (req, res) => {
  res.render('admin_settings', { error: null, saved: null, ...adminSettingsLocals() });
});

app.post('/admin/settings/bank', requireAdmin, (req, res) => {
  setSetting('bank_name', (req.body.bank_name || '').trim());
  setSetting('bank_account_name', (req.body.bank_account_name || '').trim());
  setSetting('bank_account_number', (req.body.bank_account_number || '').trim());
  res.render('admin_settings', { error: null, saved: 'bank', ...adminSettingsLocals() });
});

app.post('/admin/settings/logo', requireAdmin, (req, res) => {
  brandingUpload('logo', 'logo')(req, res, (err) => {
    if (err) return res.render('admin_settings', { error: err.message, saved: null, ...adminSettingsLocals() });
    if (!req.file) return res.render('admin_settings', { error: 'กรุณาเลือกไฟล์โลโก้', saved: null, ...adminSettingsLocals() });

    // Remove any previous logo file with a different extension
    const oldFilename = getSetting('logo_filename');
    if (oldFilename && oldFilename !== req.file.filename) {
      fs.unlink(path.join(BRANDING_DIR, oldFilename), () => {});
    }
    setSetting('logo_filename', req.file.filename);
    res.render('admin_settings', { error: null, saved: 'logo', ...adminSettingsLocals() });
  });
});

app.post('/admin/settings/logo/reset', requireAdmin, (req, res) => {
  const oldFilename = getSetting('logo_filename');
  if (oldFilename) fs.unlink(path.join(BRANDING_DIR, oldFilename), () => {});
  setSetting('logo_filename', '');
  res.redirect('/admin/settings');
});

app.post('/admin/settings/favicon', requireAdmin, (req, res) => {
  brandingUpload('favicon', 'favicon')(req, res, (err) => {
    if (err) return res.render('admin_settings', { error: err.message, saved: null, ...adminSettingsLocals() });
    if (!req.file) return res.render('admin_settings', { error: 'กรุณาเลือกไฟล์ favicon', saved: null, ...adminSettingsLocals() });

    const oldFilename = getSetting('favicon_filename');
    if (oldFilename && oldFilename !== req.file.filename) {
      fs.unlink(path.join(BRANDING_DIR, oldFilename), () => {});
    }
    setSetting('favicon_filename', req.file.filename);
    res.render('admin_settings', { error: null, saved: 'favicon', ...adminSettingsLocals() });
  });
});

app.post('/admin/settings/favicon/reset', requireAdmin, (req, res) => {
  const oldFilename = getSetting('favicon_filename');
  if (oldFilename) fs.unlink(path.join(BRANDING_DIR, oldFilename), () => {});
  setSetting('favicon_filename', '');
  res.redirect('/admin/settings');
});

// ---------- Admin: user management (add / delete / set role) ----------
app.get('/admin/users', requireAdmin, (req, res) => {
  const users = db.prepare('SELECT * FROM users ORDER BY role DESC, first_name').all();
  res.render('admin_users', { users, error: null, saved: null, form: {} });
});

app.post('/admin/users', requireAdmin, (req, res) => {
  const { email, password, first_name, last_name, phone, role } = req.body;
  const users = db.prepare('SELECT * FROM users ORDER BY role DESC, first_name').all();
  const validRole = ['customer', 'staff', 'admin'].includes(role) ? role : 'customer';

  if (!email || !password || !first_name || !last_name || !phone) {
    return res.render('admin_users', { users, error: 'กรุณากรอกข้อมูลให้ครบทุกช่อง', saved: null, form: req.body });
  }
  if(!validEmail(email.trim()) || email.trim().toLowerCase()!==(req.body.confirm_email || '').trim().toLowerCase()) return res.render('register',{error:'กรุณากรอก E-mail และ Confirm E-mail ให้ถูกต้องตรงกัน',form:req.body});
  if(typeof password!=='string' || password.length<6)return res.render('register',{error:'รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร',form:req.body});
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email.trim().toLowerCase());
  if (existing) {
    return res.render('admin_users', { users, error: 'อีเมลนี้ถูกใช้งานแล้ว', saved: null, form: req.body });
  }

  const hash = bcrypt.hashSync(password, 10);
  db.prepare(
    `INSERT INTO users (email, password_hash, first_name, last_name, phone, role) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(email.trim().toLowerCase(), hash, first_name.trim(), last_name.trim(), phone.trim(), validRole);

  const updatedUsers = db.prepare('SELECT * FROM users ORDER BY role DESC, first_name').all();
  res.render('admin_users', { users: updatedUsers, error: null, saved: 'created', form: {} });
});

app.post('/admin/users/:id/payment-permission', requireAdmin, (req, res) => {
  if (req.body.settings_token !== req.session.restoreToken) return res.status(403).send('กรุณารีเฟรชหน้าแล้วลองใหม่');
  const target = getUserById(Number(req.params.id));
  if (!target) return res.status(404).send('ไม่พบผู้ใช้นี้');
  if (target.role !== 'staff') return res.status(400).send('กำหนดสิทธิ์นี้ได้เฉพาะพนักงาน');
  db.prepare('UPDATE users SET can_receive_payment=? WHERE id=?').run(req.body.can_receive_payment === '1' ? 1 : 0, target.id);
  res.redirect('/admin/users');
});

app.post('/admin/users/:id/role', requireAdmin, (req, res) => {
  const targetId = Number(req.params.id);
  if (targetId === req.session.user.id) {
    return res.status(400).send('ไม่สามารถเปลี่ยนบทบาทของบัญชีตัวเองได้ที่หน้านี้');
  }
  const target = getUserById(targetId);
  if (!target) return res.status(404).send('ไม่พบผู้ใช้นี้');
  const role = ['customer', 'staff', 'admin'].includes(req.body.role) ? req.body.role : target.role;
  db.prepare('UPDATE users SET role = ?, can_receive_payment = 0 WHERE id = ?').run(role, targetId);
  res.redirect('/admin/users');
});

app.post('/admin/users/:id/delete', requireAdmin, (req, res) => {
  const targetId = Number(req.params.id);
  if (targetId === req.session.user.id) {
    return res.status(400).send('ไม่สามารถลบบัญชีของตัวเองได้');
  }
  const target = getUserById(targetId);
  if (!target) return res.status(404).send('ไม่พบผู้ใช้นี้');

  const ownedRepairs = db.prepare('SELECT COUNT(*) AS n FROM repairs WHERE user_id = ?').get(targetId).n;
  const assignedRepairs = db.prepare('SELECT COUNT(*) AS n FROM repairs WHERE assigned_to = ?').get(targetId).n;
  if (ownedRepairs > 0 || assignedRepairs > 0) {
    const users = db.prepare('SELECT * FROM users ORDER BY role DESC, first_name').all();
    return res.render('admin_users', {
      users, saved: null, form: {},
      error: `ไม่สามารถลบผู้ใช้นี้ได้ เนื่องจากมีรายการแจ้งซ่อมที่เกี่ยวข้องอยู่ (เป็นเจ้าของ ${ownedRepairs} รายการ, รับผิดชอบ ${assignedRepairs} รายการ) กรุณาย้ายงานหรือเปลี่ยนบทบาทแทนการลบ`,
    });
  }

  db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
  res.redirect('/admin/users');
});

// ---------- Admin: notification text and public website links ----------
const messages = require('./message_templates');
function messageLocals(event='report') {
  if (!Object.hasOwn(messages.EVENTS,event)) event='report';
  const base=new URL(messages.getAppBaseUrl());
  return { events:messages.EVENTS, variables:messages.VARIABLES, event,
    templates:messages.getTemplates(event), protocol:base.protocol.replace(':',''),
    websiteAddress:base.host+base.pathname.replace(/\/+$/,''), websiteUrl:messages.getAppBaseUrl(),
    error:null, saved:null, preview:null };
}
app.get('/admin/notifications', requireAdmin, (req,res)=>res.render('admin_notifications',messageLocals(req.query.event)));
app.post('/admin/notifications/website', requireAdmin, (req,res)=>{
  const locals=messageLocals();
  try {
    if(req.body.settings_token!==req.session.restoreToken) throw new Error('กรุณาเปิดหน้าตั้งค่าใหม่แล้วลองอีกครั้ง');
    const url=messages.normalizeWebsite(req.body.protocol,req.body.website_address);
    setSetting('notification_website_url',url);
    res.render('admin_notifications',{...messageLocals(),saved:'บันทึกที่อยู่เว็บไซต์แล้ว'});
  } catch(e) {res.status(400).render('admin_notifications',{...locals,protocol:req.body.protocol,websiteAddress:req.body.website_address,error:e.message});}
});
app.post('/admin/notifications/template', requireAdmin, (req,res)=>{
  const event=req.body.event;
  const locals=messageLocals(event);
  const values={subject:req.body.subject,email:req.body.email,line:req.body.line};
  try {
    if(req.body.settings_token!==req.session.restoreToken) throw new Error('กรุณาเปิดหน้าตั้งค่าใหม่แล้วลองอีกครั้ง');
    if(!Object.hasOwn(messages.EVENTS,event)) throw new Error('ไม่พบประเภทข้อความ');
    if(req.body.action==='reset') {
      messages.saveTemplates(event,messages.EVENTS[event]);
      return res.render('admin_notifications',{...messageLocals(event),saved:'คืนค่าข้อความเริ่มต้นแล้ว'});
    }
    messages.validateTemplates(values);
    if(req.body.action==='preview') {
      const context=messages.contextFor({id:123,ticket_no:'RP-EXAMPLE-0001',first_name:'สมชาย',last_name:'ตัวอย่าง',phone:'0800000000',issue:'เปิดเครื่องไม่ติด',status:'paid',work_status:'done',work_result:'success',report_summary:'ซ่อมและทดสอบเรียบร้อย',repair_fee:800,refund_amount:800,tracking_no:'TH1234567890',carrier:'ขนส่งตัวอย่าง',customer_approval_status:'approved'}, {shipping_leg:'ขาส่งกลับ',shipping_status:'จัดส่งไม่สำเร็จ'});
      const preview=Object.fromEntries(Object.entries(values).map(([key,value])=>[key,messages.render(value,context)]));
      return res.render('admin_notifications',{...locals,templates:values,preview});
    }
    messages.saveTemplates(event,values);
    res.render('admin_notifications',{...messageLocals(event),saved:'บันทึกข้อความแล้ว มีผลกับการแจ้งเตือนครั้งถัดไป'});
  } catch(e) {res.status(400).render('admin_notifications',{...locals,templates:values,error:e.message});}
});

// ---------- Admin: database backup ----------
function listBackups() {
  return fs
    .readdirSync(BACKUP_DIR)
    .filter((f) => f.endsWith('.db') && !f.startsWith('tmp-download-'))
    .map((f) => {
      const stat = fs.statSync(path.join(BACKUP_DIR, f));
      return { filename: f, size: stat.size, createdAt: stat.mtime };
    })
    .sort((a, b) => b.createdAt - a.createdAt);
}

function backupFilenameNow() {
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  return `repair-backup-${stamp}.db`;
}

const RESTORE_DIR = path.join(__dirname, 'data', 'restore-temp');
fs.mkdirSync(RESTORE_DIR, { recursive: true });
const restoreUpload = multer({
  dest: RESTORE_DIR,
  limits: { fileSize: 50 * 1024 * 1024, files: 1, fields: 3 },
  fileFilter: (req, file, cb) => cb(null, /\.(db|sqlite|sqlite3)$/i.test(file.originalname)),
}).single('database_backup');

app.post('/admin/backup/restore', requireAdmin, (req, res) => {
  restoreUpload(req, res, err => {
    let safetyFilename;
    try {
      if (err) throw new Error(err.code === 'LIMIT_FILE_SIZE' ? 'ไฟล์ต้องมีขนาดไม่เกิน 50 MB' : 'อัปโหลดไฟล์ไม่สำเร็จ');
      if (req.body.restore_token !== req.session.restoreToken || req.body.confirm_restore !== 'yes') {
        return res.status(400).render('admin_backup', { backups: listBackups(), saved: null, error: 'กรุณาเปิดหน้า Restore ใหม่และยืนยันการแทนที่ข้อมูล' });
      }
      if (!req.file) throw new Error('กรุณาเลือกไฟล์ Backup ฐานข้อมูล .db, .sqlite หรือ .sqlite3');
      safetyFilename = restoreDatabase(db, req.file.path, BACKUP_DIR);
    } catch (e) {
      console.error('restore database:', e.message);
      return res.status(400).render('admin_backup', { backups: listBackups(), saved: null, error: 'Restore ไม่สำเร็จ ข้อมูลปัจจุบันยังอยู่: ' + e.message });
    } finally {
      if (req.file) {
        for (const suffix of ['', '-wal', '-shm']) fs.rmSync(req.file.path + suffix, { force: true });
      }
    }
    req.session.destroy(() => {
      res.clearCookie('connect.sid');
      res.locals.currentUser = null;
      res.render('restore_success', { safetyFilename });
    });
  });
});

app.get('/admin/backup', requireAdmin, (req, res) => {
  res.render('admin_backup', { backups: listBackups(), error: null, saved: null });
});

// Creates a consistent snapshot on disk (kept under data/backups/) using
// better-sqlite3's built-in backup API — safe to run even while the app is live.
app.post('/admin/backup/create', requireAdmin, async (req, res) => {
  try {
    const filename = backupFilenameNow();
    await db.backup(path.join(BACKUP_DIR, filename));
    res.render('admin_backup', { backups: listBackups(), error: null, saved: filename });
  } catch (e) {
    res.render('admin_backup', { backups: listBackups(), error: 'สำรองข้อมูลไม่สำเร็จ: ' + e.message, saved: null });
  }
});

// One-click: snapshot straight to a download without keeping a copy on the server.
app.get('/admin/backup/download-now', requireAdmin, async (req, res) => {
  // NOTE: the filename must not start with a dot — Express's res.download/sendFile
  // silently treats dotfiles as "not found" by default and never responds, which
  // leaves the request hanging forever instead of erroring out.
  const tmpPath = path.join(BACKUP_DIR, `tmp-download-${Date.now()}.db`);
  try {
    await db.backup(tmpPath);
    res.download(tmpPath, backupFilenameNow(), (err) => {
      fs.unlink(tmpPath, () => {});
      if (err) {
        console.error('backup download-now error:', err.message);
        if (!res.headersSent) res.status(500).send('ส่งไฟล์ไม่สำเร็จ: ' + err.message);
      }
    });
  } catch (e) {
    fs.unlink(tmpPath, () => {});
    if (!res.headersSent) res.status(500).send('สำรองข้อมูลไม่สำเร็จ: ' + e.message);
  }
});

app.get('/admin/backup/download/:filename', requireAdmin, (req, res) => {
  const filename = path.basename(req.params.filename); // prevent path traversal
  const filePath = path.join(BACKUP_DIR, filename);
  if (!filename.endsWith('.db') || !fs.existsSync(filePath)) return res.status(404).send('ไม่พบไฟล์สำรองนี้');
  res.download(filePath, filename);
});

app.post('/admin/backup/delete/:filename', requireAdmin, (req, res) => {
  const filename = path.basename(req.params.filename);
  const filePath = path.join(BACKUP_DIR, filename);
  if (filename.endsWith('.db') && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  res.redirect('/admin/backup');
});

const {createEmailVerification,validEmail}=require('./email_verification');
const emailVerification=createEmailVerification({db,send:sendEmail,getBaseUrl:()=>require('./message_templates').getAppBaseUrl(),configured:()=>{const c=getSmtpConfig();return !!(c.host&&c.user&&c.pass);}});
app.get('/email/confirm',(req,res)=>{
 res.set('Referrer-Policy','no-referrer');res.set('Cache-Control','no-store');
 const valid=!!emailVerification.pending(req.query.token);
 res.render('email_confirm',{token:valid?req.query.token:'',error:valid?null:'ลิงก์ไม่ถูกต้อง หมดอายุ หรือใช้ไปแล้ว',done:false});
});
app.post('/email/confirm',(req,res)=>{
 res.set('Referrer-Policy','no-referrer');res.set('Cache-Control','no-store');
 try{if(req.body.settings_token!==req.session.restoreToken)throw Error('กรุณาเปิดลิงก์จาก E-mail อีกครั้ง');emailVerification.confirm(req.body.token);res.render('email_confirm',{token:'',error:null,done:true});}
 catch(e){res.status(400).render('email_confirm',{token:'',error:e.message,done:false});}
});
app.get('/email/resend',(req,res)=>{
 res.set('Cache-Control','no-store');
 res.render('email_resend',{error:null,message:null,email:typeof req.query.email==='string'?req.query.email.slice(0,254):''});
});
app.post('/email/resend',async(req,res)=>{
 res.set('Cache-Control','no-store');
 const email=typeof req.body.email==='string'?req.body.email.trim().toLowerCase().slice(0,254):'';
 const show=(status,error,message=null)=>res.status(status).render('email_resend',{error,message,email});
 if(req.body.settings_token!==req.session.restoreToken)return show(403,'กรุณารีเฟรชหน้าแล้วลองใหม่');
 const password=typeof req.body.password==='string'?req.body.password:'';
 if(!validEmail(email)||!password)return show(400,'กรุณากรอก E-mail และรหัสผ่านที่ใช้สมัคร');
 const user=db.prepare('SELECT * FROM users WHERE lower(email)=?').get(email);
 if(!user || !bcrypt.compareSync(password,user.password_hash))return show(400,'E-mail หรือรหัสผ่านไม่ถูกต้อง');
 if(user.account_active)return show(200,null,'บัญชีนี้เปิดใช้งานแล้ว สามารถเข้าสู่ระบบได้ หากต้องการยืนยันอีเมลที่เปลี่ยน ให้ไปที่ตั้งค่า → บัญชีและธีม');
 try{
  await emailVerification.request(user.id,user.email);
  return show(200,null,'ส่ง E-mail ยืนยันตัวตนใหม่แล้ว กรุณาตรวจกล่องจดหมายและโฟลเดอร์สแปม ใช้ลิงก์จากอีเมลฉบับล่าสุดภายใน 30 นาที');
 }catch(e){return show(400,e.message);}
});

// ---------- Public / Auth routes ----------
app.get('/', (req, res) => {
  if (req.session.user) return res.redirect('/dashboard');
  res.render('home');
});

app.get('/register', (req, res) => {
  res.render('register', { error: null, form: {} });
});

app.post('/register', async (req, res) => {
  const { email, password, first_name, last_name, phone } = req.body;
  if (!email || !password || !first_name || !last_name || !phone) {
    return res.render('register', { error: 'กรุณากรอกข้อมูลให้ครบทุกช่อง', form: req.body });
  }
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email.trim().toLowerCase());
  if (existing) {
    return res.render('register', { error: 'อีเมลนี้ถูกใช้งานแล้ว', form: req.body });
  }
  const hash = bcrypt.hashSync(password, 10);
  const info = db
    .prepare(
      `INSERT INTO users (email, password_hash, first_name, last_name, phone, role, account_active)
       VALUES (?, ?, ?, ?, ?, 'customer', 0)`
    )
    .run(email.trim().toLowerCase(), hash, first_name.trim(), last_name.trim(), phone.trim());

  try {await emailVerification.request(info.lastInsertRowid,email.trim().toLowerCase());res.render('login',{error:'สมัครแล้ว กรุณาเปิด E-mail และกดยืนยันก่อนเข้าใช้งาน (ตรวจโฟลเดอร์สแปมด้วย)',email});}
  catch(e){res.render('login',{error:'บันทึกบัญชีที่รอยืนยันแล้ว แต่ '+e.message+' ใช้ปุ่มส่งลิงก์ยืนยันอีกครั้งหลังตั้งค่า SMTP',email});}
});

app.get('/login', (req, res) => {
  res.render('login', { error: null, email: '' });
});

app.post('/login', (req, res) => {
  const { email, password } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get((email || '').trim().toLowerCase());
  if (!user || !bcrypt.compareSync(password || '', user.password_hash)) {
    return res.render('login', { error: 'อีเมลหรือรหัสผ่านไม่ถูกต้อง', email });
  }
  if(!user.account_active)return res.render('login',{error:'กรุณายืนยัน E-mail ก่อนเปิดใช้งานบัญชี หากไม่พบอีเมลให้กดส่งลิงก์ยืนยันอีกครั้ง',email});
  req.session.user = { id: user.id, email: user.email, first_name: user.first_name, last_name: user.last_name, role: user.role };
  res.redirect('/dashboard');
});

app.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

// ---------- Dashboard ----------
app.get('/dashboard', requireLogin, (req, res) => {
  const isTeam = isTeamMember(req.session.user);
  const requestedSize = Number(req.query.page_size);
  if (Number.isInteger(requestedSize) && requestedSize >= 1 && requestedSize <= 100) {
    req.session.queuePageSize = requestedSize;
  }
  const pageSize = req.session.queuePageSize || 10;
  const where = isTeam ? "WHERE r.status != 'completed'" : 'WHERE r.user_id = ? AND r.is_walk_in = 0';
  const params = isTeam ? [] : [req.session.user.id];
  const total = db.prepare(`SELECT count(*) AS total FROM repairs r ${where}`).get(...params).total;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const requestedPage = Number(req.query.page);
  const page = Math.min(totalPages, Math.max(1, Number.isSafeInteger(requestedPage) ? requestedPage : 1));
  const repairs = db.prepare(`SELECT r.*, u.first_name AS assignee_first_name, u.last_name AS assignee_last_name
    FROM repairs r LEFT JOIN users u ON u.id = r.assigned_to ${where}
    ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?`).all(...params, pageSize, (page - 1) * pageSize);
  const staffList = req.session.user.role === 'admin' ? db.prepare(
    "SELECT id, first_name, last_name, role FROM users WHERE role IN ('staff','admin') ORDER BY first_name").all() : [];
  res.render('dashboard', {
    repairs, STATUS_LABELS, WORK_STATUS_LABELS, WORK_RESULT_LABELS, TRACKING_STATUS_LABELS, TRACKING_STATUS_BADGE_GROUP,
    formatWorkStatus, isTeam, staffList, page, pageSize, total, totalPages,
  });
});

// ---------- Reports: filterable overview across all tickets ----------
function buildReportFilters(query) {
  const {
    status, work_status, payment_status, customer_approval_status, assigned_to,
    date_from, date_to, q, social_channel,
  } = query;

  const clauses = [];
  const params = {};

  if (social_channel) { clauses.push('r.social_channel = @social_channel'); params.social_channel = social_channel; }
  if (status) { clauses.push('r.status = @status'); params.status = status; }
  if (work_status) { clauses.push('r.work_status = @work_status'); params.work_status = work_status; }
  if (payment_status) { clauses.push('r.payment_status = @payment_status'); params.payment_status = payment_status; }
  if (customer_approval_status) { clauses.push('r.customer_approval_status = @customer_approval_status'); params.customer_approval_status = customer_approval_status; }
  if (assigned_to === 'unassigned') { clauses.push('r.assigned_to IS NULL'); }
  else if (assigned_to) { clauses.push('r.assigned_to = @assigned_to'); params.assigned_to = Number(assigned_to); }
  if (date_from) { clauses.push('date(r.created_at) >= date(@date_from)'); params.date_from = date_from; }
  if (date_to) { clauses.push('date(r.created_at) <= date(@date_to)'); params.date_to = date_to; }
  if (q) {
    clauses.push('(r.ticket_no LIKE @q OR r.first_name LIKE @q OR r.last_name LIKE @q OR r.phone LIKE @q OR r.issue LIKE @q)');
    params.q = `%${q}%`;
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const repairs = db
    .prepare(
      `SELECT r.*, u.first_name AS assignee_first_name, u.last_name AS assignee_last_name
       FROM repairs r LEFT JOIN users u ON u.id = r.assigned_to
       ${where}
       ORDER BY r.created_at DESC`
    )
    .all(params);

  return { repairs, filters: { status, work_status, payment_status, customer_approval_status, assigned_to, date_from, date_to, q, social_channel } };
}

app.get('/reports', requireTeam, (req, res) => {
  const { repairs, filters } = buildReportFilters(req.query);

  const summary = {
    total: repairs.length,
    totalFees: repairs.reduce((sum, r) => sum + (r.repair_fee || 0), 0),
    totalRefunds: repairs.reduce((sum, r) => sum + (r.refund_amount || 0), 0),
    refundedCount: repairs.filter((r) => r.refund_amount).length,
    byStatus: {},
    byPaymentStatus: {},
  };
  Object.keys(STATUS_LABELS).forEach((k) => { summary.byStatus[k] = repairs.filter((r) => r.status === k).length; });
  Object.keys(PAYMENT_STATUS_LABELS).forEach((k) => { summary.byPaymentStatus[k] = repairs.filter((r) => r.payment_status === k).length; });

  const staffList = db
    .prepare(`SELECT id, first_name, last_name FROM users WHERE role IN ('staff','admin') ORDER BY first_name`)
    .all();

  res.render('reports', {
    repairs, summary, staffList,
    STATUS_LABELS, WORK_STATUS_LABELS, APPROVAL_STATUS_LABELS, PAYMENT_STATUS_LABELS, formatWorkStatus,
    filters,
  });
});

// ---------- Reports: CSV export (same filters as the reports page) ----------
function csvEscape(value) {
  const s = value === null || value === undefined ? '' : String(value);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

app.get('/reports/export', requireTeam, (req, res) => {
  const { repairs } = buildReportFilters(req.query);

  const headers = [
    'เลข Ticket', 'ชื่อ', 'นามสกุล', 'เบอร์โทร', 'ช่องทาง Social', 'อาการ', 'สถานะ', 'สถานะการทำงาน',
    'การอนุมัติจากลูกค้า', 'สถานะการชำระเงิน', 'ค่าใช้จ่าย', 'เงินคืน', 'ผู้รับผิดชอบ',
    'เลข Tracking ขาเข้า', 'เลข Tracking ขากลับ', 'วันที่แจ้ง', 'อัปเดตล่าสุด',
  ];

  const staffMap = new Map(
    db.prepare(`SELECT id, first_name, last_name FROM users`).all().map((u) => [u.id, `${u.first_name} ${u.last_name}`])
  );

  const rows = repairs.map((r) => [
    r.ticket_no,
    r.first_name,
    r.last_name,
    r.phone,
    socialSummary(r),
    r.issue,
    STATUS_LABELS[r.status] || r.status,
    r.work_status ? (WORK_STATUS_LABELS[r.work_status] || r.work_status) : '',
    r.customer_approval_status ? (APPROVAL_STATUS_LABELS[r.customer_approval_status] || r.customer_approval_status) : '',
    PAYMENT_STATUS_LABELS[r.payment_status] || r.payment_status,
    r.repair_fee || '',
    r.refund_amount || '',
    r.assigned_to ? staffMap.get(r.assigned_to) || '' : '',
    r.inbound_tracking_no || '',
    r.tracking_no || '',
    r.created_at,
    r.updated_at,
  ]);

  const csv = [headers, ...rows].map((row) => row.map(csvEscape).join(',')).join('\r\n');
  // BOM so Excel opens the Thai text as UTF-8 correctly instead of mangling it.
  const bom = '\uFEFF';

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="repair-report-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(bom + csv);
});

function personalDefaults(user) {
  let contact={};try {contact=JSON.parse(user.contact_defaults || '{}');}catch{}
  return {
    first_name:contact.first_name ?? user.first_name ?? '', last_name:contact.last_name ?? user.last_name ?? '',
    phone:contact.phone ?? user.phone ?? '', address:contact.address || '',
    social_channel:contact.social_channel || '', social_other:contact.social_other || '', social_contact_name:contact.social_contact_name || '',
    return_address:user.address || '',return_shipping_method:user.return_shipping_method || 'standard',return_preferred_dropoff_carrier:user.return_preferred_dropoff_carrier || '',
  };
}
app.use('/repair/new',requireLogin,(req,res,next)=>{
  const user=getUserById(req.session.user.id);
  res.locals.personalDefaults=personalDefaults(user);
  next();
});

// ---------- Create repair ticket ----------
app.get('/repair/new', requireLogin, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user.id);
  const walkIn=req.query.walk_in==='1';
  if(walkIn && !isTeamMember(req.session.user)) return res.status(403).send('เฉพาะเจ้าหน้าที่สามารถเปิดงาน Walk-in');
  const defaults=walkIn ? {is_walk_in:'1',return_shipping_method:'pickup',return_address:''} : personalDefaults(user);
  res.render('repair_new', {
    error:null, form:{...defaults, contact_source:defaults.first_name && defaults.last_name && defaults.phone && defaults.address?'saved':'manual',return_source:!walkIn && defaults.return_address?'saved':'manual'},
    profileAddress:user.address || '',CARRIERS,
  });
});

app.post('/repair/new', requireLogin, (req, res, next) => {
  upload.fields([{ name: 'photos', maxCount: 5 }, { name: 'return_dropoff_label', maxCount: 1 }])(req, res, (err) => {
    if (err) {
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user.id);
      return res.render('repair_new', { error: err.message, form: req.body || {}, profileAddress: user.address || '', CARRIERS });
    }
    next();
  });
}, async (req, res) => {
  const walkIn=req.body.is_walk_in==='1';
  if(walkIn && !isTeamMember(req.session.user)) return res.status(403).send('ไม่มีสิทธิ์เปิดงาน Walk-in');
  if(walkIn && req.body.settings_token!==req.session.restoreToken) return res.status(403).send('กรุณารีเฟรชหน้าแล้วลองใหม่');
  if(walkIn) {
    req.body.contact_source='manual'; req.body.return_source='manual';
    req.body.last_name=(req.body.last_name || '').trim() || '-';
    req.body.address=(req.body.address || '').trim() || 'ลูกค้า Walk-in';
    req.body.return_shipping_method = req.body.return_shipping_method || 'pickup';
    if(!['pickup','standard','dropoff'].includes(req.body.return_shipping_method)) return res.status(400).send('กรุณาเลือกวิธีรับคืน');
    req.body.return_address=req.body.return_shipping_method==='pickup' ? 'รับสินค้าคืนที่ร้าน' : (req.body.return_address || '').trim();
    req.body.walk_in_email=typeof req.body.walk_in_email==='string' ? req.body.walk_in_email.trim().toLowerCase() : '';
    if(req.body.walk_in_email && (req.body.walk_in_email.length>254 || !validEmail(req.body.walk_in_email))) return res.status(400).render('repair_new',{error:'กรุณากรอก E-mail ลูกค้าให้ถูกต้อง',form:req.body,profileAddress:'',CARRIERS});
  }
  const defaults=personalDefaults(getUserById(req.session.user.id));
  if(req.body.contact_source==='saved') {
    for(const key of ['first_name','last_name','phone','address','social_channel','social_other','social_contact_name']) req.body[key]=defaults[key];
  }
  if(req.body.return_source==='saved') {
    for(const key of ['return_address','return_shipping_method','return_preferred_dropoff_carrier']) req.body[key]=defaults[key];
  }

  const {
    first_name, last_name, phone, address, issue, return_address,
    inbound_tracking_no, inbound_carrier,
    return_shipping_method, return_preferred_dropoff_carrier,
  } = req.body;
  if (![first_name,last_name,phone,address,issue,return_address].every(v=>typeof v==='string' && v.trim())) {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user.id);
    return res.render('repair_new', { error: 'กรุณากรอกข้อมูลให้ครบทุกช่อง', form: req.body, profileAddress: user.address || '', CARRIERS });
  }

  const wantsDropoff = return_shipping_method === 'dropoff';

  const ticket_no = generateTicketNo();
  const info = db
    .prepare(
      `INSERT INTO repairs (ticket_no, user_id, first_name, last_name, phone, address, issue, return_address,
       inbound_tracking_no, inbound_carrier, return_shipping_method, return_preferred_dropoff_carrier, social_channel, social_other, social_contact_name, is_walk_in, assigned_to, walk_in_email, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received')`
    )
    .run(
      ticket_no,
      req.session.user.id,
      first_name.trim(),
      last_name.trim(),
      phone.trim(),
      address.trim(),
      issue.trim(),
      return_address.trim(),
      (inbound_tracking_no || '').trim() || null,
      (inbound_carrier || '').trim() || null,
      walkIn && return_shipping_method==='pickup' ? 'pickup' : (wantsDropoff ? 'dropoff' : 'standard'),
      wantsDropoff ? (return_preferred_dropoff_carrier || '').trim() || null : null,
      ...socialValues(req.body),
      walkIn ? 1 : 0,
      walkIn ? req.session.user.id : null,
      walkIn ? req.body.walk_in_email || null : null
    );

  const files = req.files || {};
  savePhotos(info.lastInsertRowid, files.photos, 'product');
  savePhotos(info.lastInsertRowid, files.return_dropoff_label, 'return_dropoff_label');

  const repair = getRepairOr404(info.lastInsertRowid);
  const customerUser = getRepairCustomer(repair);
  notifyNewTicket(repair, customerUser).catch((e) => console.error('notifyNewTicket error:', e));

  res.redirect(`/repair/${info.lastInsertRowid}`);
});

// ---------- View / Edit repair ----------
app.get('/repair/:id', requireLogin, (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  const isOwner = !repair.is_walk_in && repair.user_id === req.session.user.id;
  const isAdmin = req.session.user.role === 'admin';
  const canManage = canManageRepair(req.session.user, repair);
  if (!isOwner && !canManage) return res.status(403).send('ไม่มีสิทธิ์เข้าถึงรายการนี้');
  const photos = getPhotos(repair.id, 'product');
  const dropoffPhotos = getPhotos(repair.id, 'dropoff_label');
  const returnDropoffPhotos = getPhotos(repair.id, 'return_dropoff_label');
  const assignee = getUserById(repair.assigned_to);
  const queuePage = Number(req.query.page);
  const queueSize = Number(req.query.page_size);
  const queueHref = Number.isSafeInteger(queuePage) && queuePage > 0 &&
    Number.isInteger(queueSize) && queueSize >= 1 && queueSize <= 100
    ? `/dashboard?page=${queuePage}&page_size=${queueSize}`
    : '/dashboard';
  res.render('repair_detail', {
    queueHref,
    repair, STATUS_LABELS, WORK_STATUS_LABELS, WORK_RESULT_LABELS, APPROVAL_STATUS_LABELS, PAYMENT_STATUS_LABELS,
    TRACKING_STATUS_LABELS, TRACKING_STATUS_BADGE_GROUP,
    isAdmin, isTeam: isTeamMember(req.session.user), canManage, isOwner, assignee, photos, dropoffPhotos, returnDropoffPhotos, formatWorkStatus,
  });
});

// ---------- Configurable 4x6 repair details ----------
app.get('/repair/:id/print-details', requireLogin, (req,res)=>{
 const repair=getRepairOr404(req.params.id);
 if(!repair)return res.status(404).send('ไม่พบรายการซ่อมนี้');
 const isOwner=!repair.is_walk_in && repair.user_id===req.session.user.id,canManage=canManageRepair(req.session.user,repair);
 if(!isOwner&&!canManage)return res.status(403).send('ไม่มีสิทธิ์เข้าถึงรายการนี้');
 res.set('Cache-Control','no-store');
 const fields=[];
 const add=(id,label,value,selected=false)=>fields.push({id,label,value:value===null||value===undefined||value===''?'-':String(value),selected});
 add('shop','ร้าน / ข้อมูลติดต่อ',[getSetting('shop_name'),getSetting('shop_address'),getSetting('shop_phone')].filter(Boolean).join('\n'));
 add('ticket','เลข Ticket',repair.ticket_no,true);
 add('created','วันที่แจ้ง',repair.created_at,true);
 add('updated','อัปเดตล่าสุด',repair.updated_at);
 add('status','สถานะงาน',STATUS_LABELS[repair.status]||repair.status,true);
 add('work','สถานะการทำงาน',formatWorkStatus(repair));
 add('customer','ชื่อผู้แจ้งซ่อม',repair.first_name+' '+repair.last_name,true);
 add('phone','เบอร์โทรศัพท์',repair.phone,true);
 add('social','ช่องทาง Social',socialLabel(repair));
 add('address','ที่อยู่ผู้แจ้งซ่อม',repair.address);
 add('issue','อาการที่ส่งซ่อม',repair.issue,true);
 add('return_address','ที่อยู่สำหรับส่งกลับ',repair.return_address);
 add('return_method','วิธีรับคืน',repair.return_shipping_method==='pickup'?'รับคืนที่ร้าน':repair.return_shipping_method==='dropoff'?'Drop Off '+(repair.return_preferred_dropoff_carrier||''):'ส่งแบบปกติ');
 add('inbound','Tracking / ขนส่งขาเข้า',[repair.inbound_tracking_no||'-',repair.inbound_carrier||'-'].join(' / '),true);
 add('outbound','Tracking / ขนส่งขาออก',[repair.tracking_no||'-',repair.carrier||'-'].join(' / '));
 if(isTeamMember(req.session.user)){
  const assignee=getUserById(repair.assigned_to);
  add('assignee','ผู้รับผิดชอบ',assignee?assignee.first_name+' '+assignee.last_name:'ยังไม่มอบหมาย');
 }
 if(repair.diagnosis_cause||repair.diagnosis_solution||canManage){
  add('cause','สาเหตุที่ตรวจพบ',repair.diagnosis_cause);
  add('solution','แนวทางแก้ไข',repair.diagnosis_solution);
  add('outcome','ผลการดำเนินงาน',repair.work_outcome_notes);
 }
 add('approval','การอนุมัติซ่อม',APPROVAL_STATUS_LABELS[repair.customer_approval_status]||repair.customer_approval_status);
 if(repair.report_sent_at||canManage){
  add('report','สรุปผลซ่อม',repair.report_summary);
  add('fee','ค่าซ่อม',repair.repair_fee===null||repair.repair_fee===undefined?'-':Number(repair.repair_fee).toLocaleString('th-TH')+' บาท');
  add('payment','สถานะชำระเงิน',PAYMENT_STATUS_LABELS[repair.payment_status]||repair.payment_status);
  add('refund','เงินคืน',repair.refund_amount?Number(repair.refund_amount).toLocaleString('th-TH')+' บาท'+(repair.refunded_at?' / '+repair.refunded_at:''):'-');
 }
 res.render('print_repair_details',{repairId:repair.id,fields,preferenceKey:'repair-print-details-v1-'+req.session.user.id});
});

// ---------- Printable 4x6" shipping label (customer -> shop, for the inbound parcel) ----------
app.get('/repair/:id/label', requireLogin, (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  const isOwner = !repair.is_walk_in && repair.user_id === req.session.user.id;
  const canManage = canManageRepair(req.session.user, repair);
  if (!isOwner && !canManage) return res.status(403).send('ไม่มีสิทธิ์เข้าถึงรายการนี้');

  res.render('print_label', {
    repair,
    shopName: getSetting('shop_name') || '',
    shopAddress: getSetting('shop_address') || '',
    shopPhone: getSetting('shop_phone') || '',
  });
});

app.get('/repair/:id/edit', requireLogin, (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  const isOwner = !repair.is_walk_in && repair.user_id === req.session.user.id;
  const canManage = canManageRepair(req.session.user, repair);

  // Customers may only edit their own info while the ticket is still 'received'
  const customerCanEdit = isOwner && repair.status === 'received';
  if (!canManage && !customerCanEdit) {
    return res.status(403).send('ไม่มีสิทธิ์แก้ไขรายการนี้ (ลูกค้าแก้ไขได้เฉพาะขณะสถานะ "รับเรื่องแล้ว" ทีมงานต้องได้รับมอบหมายงานนี้ก่อน)');
  }

  const user = getUserById(req.session.user.id);
  const photos = getPhotos(repair.id, 'product');
  const dropoffPhotos = getPhotos(repair.id, 'dropoff_label');
  const returnDropoffPhotos = getPhotos(repair.id, 'return_dropoff_label');
  const paymentRequired = !!repair.repair_fee && repair.payment_status !== 'confirmed';
  res.render('repair_edit', {
    repair, STATUS_LABELS, isAdmin: canManage, error: null, photos, dropoffPhotos, returnDropoffPhotos, CARRIERS,
    profileAddress: user.address || '', paymentRequired,
  });
});

app.post('/repair/:id/edit', requireLogin, (req, res, next) => {
  upload.fields([
    { name: 'photos', maxCount: 5 },
    { name: 'dropoff_label', maxCount: 1 },
    { name: 'return_dropoff_label', maxCount: 1 },
  ])(req, res, (err) => {
    if (err) {
      const repair = getRepairOr404(req.params.id);
      const canManage = repair ? canManageRepair(req.session.user, repair) : false;
      const photos = repair ? getPhotos(repair.id, 'product') : [];
      const dropoffPhotos = repair ? getPhotos(repair.id, 'dropoff_label') : [];
      const returnDropoffPhotos = repair ? getPhotos(repair.id, 'return_dropoff_label') : [];
      const user = getUserById(req.session.user.id);
      const paymentRequired = repair ? !!repair.repair_fee && repair.payment_status !== 'confirmed' : false;
      return res.render('repair_edit', {
        repair, STATUS_LABELS, isAdmin: canManage, error: err.message, photos, dropoffPhotos, returnDropoffPhotos, CARRIERS,
        profileAddress: user.address || '', paymentRequired,
      });
    }
    next();
  });
}, async (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  const isOwner = !repair.is_walk_in && repair.user_id === req.session.user.id;
  const canManage = canManageRepair(req.session.user, repair);
  if (!isOwner && !canManage) return res.status(403).send('ไม่มีสิทธิ์เข้าถึงรายการนี้');

  const previousStatus = repair.status;

  if (canManage) {
    // Team (assigned staff, or admin for any ticket) can update shipment info + status
    const {
      first_name, last_name, phone, address, issue, return_address,
      inbound_tracking_no, inbound_carrier,
      tracking_no, carrier, outbound_is_dropoff, outbound_dropoff_carrier, status,
    } = req.body;

    // Outbound tracking is locked until payment is confirmed, if a fee was set —
    // silently keep the existing values rather than let a bypassed form change them.
    const paymentRequired = !!repair.repair_fee && repair.payment_status !== 'confirmed';
    const nextTrackingNo = paymentRequired ? repair.tracking_no : (tracking_no || '').trim() || null;
    const nextCarrier = paymentRequired ? repair.carrier : (carrier || '').trim() || null;
    const isDropoff = paymentRequired ? !!repair.outbound_is_dropoff : (outbound_is_dropoff === 'on' || outbound_is_dropoff === '1');
    const nextDropoffCarrier = paymentRequired
      ? repair.outbound_dropoff_carrier
      : (isDropoff ? (outbound_dropoff_carrier || '').trim() || null : null);

    // Audit trail: record the first time the outbound tracking number gets filled in.
    const isFirstTrackingFill = !repair.tracking_no && nextTrackingNo;

    // Cancelling with a refund: if the customer had already paid (payment_status
    // was 'confirmed'), issuing this status pulls that amount back out as a
    // refund — the confirmed payment no longer counts as revenue.
    const isCancellingWithRefund = status === 'cancelled_refunded' && repair.status !== 'cancelled_refunded';
    const shouldIssueRefund = isCancellingWithRefund && repair.payment_status === 'confirmed';
    const nextPaymentStatus = shouldIssueRefund ? 'refunded' : repair.payment_status;
    const nextRefundAmount = shouldIssueRefund ? repair.repair_fee : repair.refund_amount;

    db.prepare(
      `UPDATE repairs SET social_channel=?, social_other=?, social_contact_name=?, first_name=?, last_name=?, phone=?, address=?, issue=?, return_address=?,
       inbound_tracking_no=?, inbound_carrier=?,
       tracking_no=?, carrier=?, outbound_is_dropoff=?, outbound_dropoff_carrier=?, status=?,
       payment_status=?, refund_amount=?,
       ${shouldIssueRefund ? "refunded_at=datetime('now')," : ''}
       ${isFirstTrackingFill ? "outbound_tracking_filled_at=datetime('now'), outbound_tracking_filled_by=?," : ''}
       updated_at=datetime('now') WHERE id=?`
    ).run(
      ...[
        ...socialValues(req.body),
        first_name.trim(),
        last_name.trim(),
        phone.trim(),
        address.trim(),
        issue.trim(),
        return_address.trim(),
        (inbound_tracking_no || '').trim() || null,
        (inbound_carrier || '').trim() || null,
        nextTrackingNo,
        nextCarrier,
        isDropoff ? 1 : 0,
        nextDropoffCarrier,
        status,
        nextPaymentStatus,
        nextRefundAmount,
        ...(isFirstTrackingFill ? [req.session.user.id] : []),
        repair.id,
      ]
    );

    if (shouldIssueRefund) {
      const refundedRepair = getRepairOr404(repair.id);
      const customerUser = getRepairCustomer(repair);
      notifyCancelledRefund(refundedRepair, customerUser).catch((e) => console.error('notifyCancelledRefund error:', e));
    }
  } else {
    if (repair.status !== 'received') {
      return res.status(403).send('รายการนี้เริ่มดำเนินการแล้ว ไม่สามารถแก้ไขได้');
    }
    const {
      first_name, last_name, phone, address, issue, return_address, inbound_tracking_no, inbound_carrier,
      return_shipping_method, return_preferred_dropoff_carrier,
    } = req.body;
    const wantsDropoff = return_shipping_method === 'dropoff';
    db.prepare(
      `UPDATE repairs SET social_channel=?, social_other=?, social_contact_name=?, first_name=?, last_name=?, phone=?, address=?, issue=?, return_address=?,
       inbound_tracking_no=?, inbound_carrier=?, return_shipping_method=?, return_preferred_dropoff_carrier=?,
       updated_at=datetime('now') WHERE id=?`
    ).run(
      ...socialValues(req.body),
      first_name.trim(),
      last_name.trim(),
      phone.trim(),
      address.trim(),
      issue.trim(),
      return_address.trim(),
      (inbound_tracking_no || '').trim() || null,
      (inbound_carrier || '').trim() || null,
      wantsDropoff ? 'dropoff' : 'standard',
      wantsDropoff ? (return_preferred_dropoff_carrier || '').trim() || null : null,
      repair.id
    );
  }

  const files = req.files || {};
  savePhotos(repair.id, files.photos, 'product');
  savePhotos(repair.id, files.dropoff_label, 'dropoff_label');
  savePhotos(repair.id, files.return_dropoff_label, 'return_dropoff_label');

  const updatedRepair = getRepairOr404(repair.id);
  if (canManage && updatedRepair.status !== previousStatus) {
    const customerUser = getRepairCustomer(repair);
    notifyStatusChange(updatedRepair, customerUser).catch((e) => console.error('notifyStatusChange error:', e));
  }

  res.redirect(`/repair/${repair.id}`);
});

// ---------- Delete a repair photo (owner while 'received', or admin any time) ----------
app.post('/repair/:id/photo/:photoId/delete', requireLogin, (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  const isOwner = !repair.is_walk_in && repair.user_id === req.session.user.id;
  const isAdmin = req.session.user.role === 'admin';
  if (!isOwner && !isAdmin) return res.status(403).send('ไม่มีสิทธิ์เข้าถึงรายการนี้');
  if (!isAdmin && (!isOwner || repair.status !== 'received')) {
    return res.status(403).send('ไม่สามารถลบรูปภาพของรายการนี้ได้แล้ว');
  }

  const photo = db
    .prepare('SELECT * FROM repair_photos WHERE id = ? AND repair_id = ?')
    .get(req.params.photoId, repair.id);
  if (photo) {
    db.prepare('DELETE FROM repair_photos WHERE id = ?').run(photo.id);
    const filePath = path.join(UPLOAD_DIR, photo.filename);
    fs.unlink(filePath, () => {});
  }

  res.redirect(`/repair/${repair.id}/edit`);
});

// ---------- Delete an entire repair ticket (admin only) ----------
app.post('/repair/:id/delete', requireAdmin, (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');

  const photos = getPhotos(repair.id);
  for (const photo of photos) {
    fs.unlink(path.join(UPLOAD_DIR, photo.filename), () => {});
  }
  db.prepare('DELETE FROM repair_photos WHERE repair_id = ?').run(repair.id);
  db.prepare('DELETE FROM repairs WHERE id = ?').run(repair.id);

  res.redirect('/dashboard');
});

// ---------- Assign a ticket to a team member ----------
app.post('/repair/:id/assign', requireTeam, (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');

  let assigneeId;
  if (req.session.user.role === 'admin') {
    assigneeId = Number(req.body.assignee_id) || req.session.user.id;
    const target = getUserById(assigneeId);
    if (!target || !isTeamMember(target)) {
      return res.status(400).send('ไม่พบผู้ใช้ที่จะมอบหมายงานให้ หรือผู้ใช้นี้ไม่ใช่ทีมงาน');
    }
  } else {
    // Staff can only claim unassigned tickets for themselves.
    if (repair.assigned_to && repair.assigned_to !== req.session.user.id) {
      return res.status(403).send('งานนี้มีผู้รับผิดชอบอยู่แล้ว');
    }
    assigneeId = req.session.user.id;
  }

  db.prepare("UPDATE repairs SET assigned_to = ?, assigned_at = datetime('now') WHERE id = ?").run(assigneeId, repair.id);

  const assignee = getUserById(assigneeId);
  if (assigneeId !== req.session.user.id) {
    notifyAssigned(repair, assignee).catch((e) => console.error('notifyAssigned error:', e));
  }

  res.redirect(req.get('Referer') || '/dashboard');
});

// ---------- Work page: diagnosis + technical work details ----------
app.get('/repair/:id/work', requireTeam, (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  if (!canManageRepair(req.session.user, repair)) {
    return res.status(403).send('คุณยังไม่ได้รับมอบหมายงานนี้ กรุณากด "รับงาน" ที่หน้ารายการก่อน');
  }
  res.render('work', {
    repair, WORK_STATUS_LABELS, WORK_RESULT_LABELS, APPROVAL_STATUS_LABELS, error: null,
  });
});

app.post('/repair/:id/work', requireTeam, async (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  if (!canManageRepair(req.session.user, repair)) {
    return res.status(403).send('คุณยังไม่ได้รับมอบหมายงานนี้');
  }

  const { diagnosis_cause, diagnosis_solution, work_status, work_result, work_outcome_notes, action } = req.body;
  const normalizedWorkStatus = ['in_progress', 'contact_customer', 'done'].includes(work_status) ? work_status : null;
  const normalizedWorkResult =
    normalizedWorkStatus === 'done' && ['success', 'failed'].includes(work_result) ? work_result : null;

  const shouldSend = action === 'send';
  // If the repair is already done and successful, there's nothing left to ask the
  // customer to approve beforehand — skip straight to billing instead.
  const skipApproval = normalizedWorkStatus === 'done' && normalizedWorkResult === 'success';

  if (shouldSend && !skipApproval) {
    db.prepare(
      `UPDATE repairs SET diagnosis_cause=?, diagnosis_solution=?, work_status=?, work_result=?, work_outcome_notes=?,
       diagnosis_sent_at=datetime('now'), customer_approval_status='pending', updated_at=datetime('now') WHERE id=?`
    ).run(
      (diagnosis_cause || '').trim() || null,
      (diagnosis_solution || '').trim() || null,
      normalizedWorkStatus,
      normalizedWorkResult,
      (work_outcome_notes || '').trim() || null,
      repair.id
    );
  } else {
    db.prepare(
      `UPDATE repairs SET diagnosis_cause=?, diagnosis_solution=?, work_status=?, work_result=?, work_outcome_notes=?,
       updated_at=datetime('now') WHERE id=?`
    ).run(
      (diagnosis_cause || '').trim() || null,
      (diagnosis_solution || '').trim() || null,
      normalizedWorkStatus,
      normalizedWorkResult,
      (work_outcome_notes || '').trim() || null,
      repair.id
    );
  }

  const updatedRepair = getRepairOr404(repair.id);

  if (
    repair.work_status !== updatedRepair.work_status ||
    repair.work_result !== updatedRepair.work_result
  ) {
    const customerUser = getRepairCustomer(repair);
    notifyWorkStatusChange(updatedRepair, customerUser).catch((e) => console.error('notifyWorkStatusChange error:', e));
  }

  if (shouldSend && skipApproval) {
    return res.redirect(`/repair/${repair.id}/report`);
  }

  if (shouldSend) {
    const customerUser = getRepairCustomer(repair);
    notifyDiagnosisReady(updatedRepair, customerUser).catch((e) => console.error('notifyDiagnosisReady error:', e));
  }

  res.redirect(`/repair/${repair.id}/work`);
});

// ---------- Customer approves/rejects the proposed diagnosis ----------
app.post('/repair/:id/approve', requireLogin, async (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  if (repair.is_walk_in || repair.user_id !== req.session.user.id) return res.status(403).send('ไม่มีสิทธิ์เข้าถึงรายการนี้');
  if (repair.customer_approval_status !== 'pending') {
    return res.status(400).send('รายการนี้ไม่ได้อยู่ระหว่างรออนุมัติ');
  }

  const decision = req.body.decision === 'approved' ? 'approved' : 'rejected';
  db.prepare(
    "UPDATE repairs SET customer_approval_status = ?, customer_approved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?"
  ).run(decision, repair.id);

  const updatedRepair = getRepairOr404(repair.id);
  const assignee = getUserById(updatedRepair.assigned_to);
  notifyApprovalDecision(updatedRepair, assignee).catch((e) => console.error('notifyApprovalDecision error:', e));

  res.redirect(`/repair/${repair.id}`);
});

// ---------- Report page: set fee + summary, send report/payment link to customer ----------
app.get('/repair/:id/report', requireTeam, (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  if (!canManageRepair(req.session.user, repair)) {
    return res.status(403).send('คุณยังไม่ได้รับมอบหมายงานนี้');
  }
  res.render('report', { repair, PAYMENT_STATUS_LABELS, CARRIERS, saved: false });
});

app.post('/repair/:id/report', requireTeam, async (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  if (!canManageRepair(req.session.user, repair)) {
    return res.status(403).send('คุณยังไม่ได้รับมอบหมายงานนี้');
  }

  if (repair.payment_status === 'claimed') return res.status(400).send('งานนี้ปิดเป็นเคลมโดยไม่เก็บเงินแล้ว');
  const { repair_fee, report_summary, action } = req.body;
  const fee = repair_fee !== undefined && repair_fee !== '' ? Math.max(0, Math.round(Number(repair_fee))) : null;

  if (action === 'send') {
    db.prepare(
      `UPDATE repairs SET repair_fee=?, report_summary=?, report_sent_at=datetime('now'), updated_at=datetime('now') WHERE id=?`
    ).run(fee, (report_summary || '').trim() || null, repair.id);

    const updatedRepair = getRepairOr404(repair.id);
    const customerUser = getRepairCustomer(repair);
    notifyRepairReport(updatedRepair, customerUser).catch((e) => console.error('notifyRepairReport error:', e));

    return res.render('report', { repair: updatedRepair, PAYMENT_STATUS_LABELS, CARRIERS, saved: 'sent' });
  }

  db.prepare(`UPDATE repairs SET repair_fee=?, report_summary=?, updated_at=datetime('now') WHERE id=?`).run(
    fee,
    (report_summary || '').trim() || null,
    repair.id
  );
  const updatedRepair = getRepairOr404(repair.id);
  res.render('report', { repair: updatedRepair, PAYMENT_STATUS_LABELS, CARRIERS, saved: 'draft' });
});

// ---------- Team marks payment received directly (e.g. cash/in-person) ----------
// Skips the customer slip-upload step entirely — for cases where the team already
// collected payment another way and just needs to record it.
app.post('/repair/:id/report/mark-paid', requireTeam, requirePaymentPermission, async (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  if (!canManageRepair(req.session.user, repair)) {
    return res.status(403).send('คุณยังไม่ได้รับมอบหมายงานนี้');
  }
  if (repair.status.startsWith('cancelled') || repair.payment_status === 'refunded' || !(Number(repair.repair_fee) > 0)) return res.status(400).send('รายการนี้ไม่สามารถรับเงินได้ กรุณาตรวจสอบสถานะและค่าใช้จ่าย');
  if (['confirmed','claimed'].includes(repair.payment_status)) return res.redirect(`/repair/${repair.id}/payment`);
  db.prepare(
    "UPDATE repairs SET payment_status = 'confirmed', payment_confirmed_at = datetime('now'), payment_confirmed_by = ?, updated_at = datetime('now') WHERE id = ?"
  ).run(req.session.user.id, repair.id);

  const updatedRepair = getRepairOr404(repair.id);
  const customerUser = getRepairCustomer(repair);
  notifyPaymentConfirmed(updatedRepair, customerUser).catch((e) => console.error('notifyPaymentConfirmed error:', e));

  res.redirect(`/repair/${repair.id}/payment`);
});

// Staff receipt: the entered total settles and closes this job without requiring shipping.
app.post('/repair/:id/payment/receive', requireTeam, requirePaymentPermission, (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (repair.status.startsWith('cancelled') || repair.payment_status === 'refunded') return res.status(400).send('ไม่สามารถรับเงินสำหรับงานยกเลิกหรือคืนเงิน');
  if (['confirmed','claimed'].includes(repair.payment_status)) return res.redirect(`/repair/${repair.id}/payment`);
  const raw = typeof req.body.received_amount === 'string' ? req.body.received_amount.trim() : '';
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(raw) || Number(raw) <= 0) return res.status(400).send('กรุณากรอกยอดรับเงินจริงมากกว่า 0 และทศนิยมไม่เกิน 2 ตำแหน่ง');
  const tracking = typeof req.body.tracking_no === 'string' ? req.body.tracking_no.trim() : '';
  const carrier = typeof req.body.carrier === 'string' ? req.body.carrier.trim() : '';
  if (tracking.length > 200 || (carrier && !CARRIERS.includes(carrier))) return res.status(400).send('กรุณาตรวจสอบข้อมูลขนส่ง');
  db.prepare(`UPDATE repairs SET repair_fee=?, payment_status='confirmed', payment_closes_job=1,
    payment_confirmed_at=datetime('now'), payment_confirmed_by=?, tracking_no=?, carrier=?,
    outbound_tracking_filled_at=CASE WHEN ? <> '' THEN datetime('now') ELSE outbound_tracking_filled_at END,
    outbound_tracking_filled_by=CASE WHEN ? <> '' THEN ? ELSE outbound_tracking_filled_by END,
    status='completed', updated_at=datetime('now') WHERE id=?`)
    .run(Number(raw), req.session.user.id, tracking || null, carrier || null, tracking, tracking, req.session.user.id, repair.id);
  notifyPaymentConfirmed(getRepairOr404(repair.id), getRepairCustomer(repair)).catch(e => console.error('notifyPaymentConfirmed error:', e));
  res.redirect(`/repair/${repair.id}/payment`);
});

// A warranty claim settles the job without recording a payment or sending a payment receipt.
app.post('/repair/:id/payment/claim', requireTeam, requirePaymentPermission, (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (repair.payment_status === 'claimed') return res.redirect(`/repair/${repair.id}/payment`);
  if (repair.status.startsWith('cancelled') || !['unpaid','submitted'].includes(repair.payment_status)) return res.status(400).send('เคลมได้เฉพาะงานที่ยังไม่รับเงินและไม่ถูกยกเลิก');
  const note = typeof req.body.claim_note === 'string' ? req.body.claim_note.trim() : '';
  if (!note || note.length > 2000) return res.status(400).send('กรุณาระบุเหตุผลการเคลม ไม่เกิน 2,000 ตัวอักษร');
  db.prepare(`UPDATE repairs SET repair_fee=0, payment_status='claimed', payment_closes_job=1,
    claim_note=?, claim_recorded_at=datetime('now'), claim_recorded_by=?,
    status='completed', updated_at=datetime('now') WHERE id=?`).run(note, req.session.user.id, repair.id);
  notifyStatusChange(getRepairOr404(repair.id), getRepairCustomer(repair)).catch(e => console.error('notifyStatusChange error:', e));
  res.redirect(`/repair/${repair.id}/payment`);
});

// ---------- Payment page: view fee/status, customer uploads slip, team confirms ----------
app.get('/repair/:id/payment', requireLogin, (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  const isOwner = !repair.is_walk_in && repair.user_id === req.session.user.id;
  const canManage = canManageRepair(req.session.user, repair);
  if (!isOwner && !canManage) return res.status(403).send('ไม่มีสิทธิ์เข้าถึงรายการนี้');

  const slips = getPhotos(repair.id, 'payment_slip');
  res.render('payment', {
    repair, PAYMENT_STATUS_LABELS, slips, isOwner, canManage, error: null, CARRIERS,
    bankName: getSetting('bank_name'), bankAccountName: getSetting('bank_account_name'), bankAccountNumber: getSetting('bank_account_number'),
  });
});

app.post('/repair/:id/payment/submit', requireLogin, (req, res, next) => {
  upload.single('payment_slip')(req, res, (err) => {
    if (err) {
      const repair = getRepairOr404(req.params.id);
      const slips = repair ? getPhotos(repair.id, 'payment_slip') : [];
      return res.render('payment', {
        repair, PAYMENT_STATUS_LABELS, slips, isOwner: true, canManage: false, error: err.message, CARRIERS,
        bankName: getSetting('bank_name'), bankAccountName: getSetting('bank_account_name'), bankAccountNumber: getSetting('bank_account_number'),
      });
    }
    next();
  });
}, async (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  if (repair.is_walk_in || repair.user_id !== req.session.user.id) return res.status(403).send('ไม่มีสิทธิ์เข้าถึงรายการนี้');
  if (['confirmed','claimed'].includes(repair.payment_status)) return res.status(400).send('รายการนี้รับเงินแล้ว');
  if (!repair.repair_fee) return res.status(400).send('รายการนี้ยังไม่มีการแจ้งค่าใช้จ่าย');
  if (!req.file) {
    const slips = getPhotos(repair.id, 'payment_slip');
    return res.render('payment', {
      repair, PAYMENT_STATUS_LABELS, slips, isOwner: true, canManage: false, error: 'กรุณาแนบไฟล์สลิปโอนเงิน', CARRIERS,
      bankName: getSetting('bank_name'), bankAccountName: getSetting('bank_account_name'), bankAccountNumber: getSetting('bank_account_number'),
    });
  }

  savePhotos(repair.id, [req.file], 'payment_slip');
  db.prepare("UPDATE repairs SET payment_status = 'submitted', payment_submitted_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(repair.id);

  const updatedRepair = getRepairOr404(repair.id);
  const assignee = getUserById(updatedRepair.assigned_to);
  notifyPaymentSubmitted(updatedRepair, assignee).catch((e) => console.error('notifyPaymentSubmitted error:', e));

  res.redirect(`/repair/${repair.id}/payment`);
});

app.post('/repair/:id/payment/confirm', requireTeam, requirePaymentPermission, async (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  if (!canManageRepair(req.session.user, repair)) return res.status(403).send('คุณยังไม่ได้รับมอบหมายงานนี้');

  if (repair.status.startsWith('cancelled') || repair.payment_status === 'refunded' || !(Number(repair.repair_fee) > 0)) return res.status(400).send('รายการนี้ไม่สามารถรับเงินได้ กรุณาตรวจสอบสถานะและค่าใช้จ่าย');
  if (['confirmed','claimed'].includes(repair.payment_status)) return res.redirect(`/repair/${repair.id}/payment`);
  db.prepare(
    "UPDATE repairs SET payment_status = 'confirmed', payment_closes_job = 1, payment_confirmed_at = datetime('now'), payment_confirmed_by = ?, updated_at = datetime('now') WHERE id = ?"
  ).run(req.session.user.id, repair.id);

  const updatedRepair = getRepairOr404(repair.id);
  const customerUser = getRepairCustomer(repair);
  notifyPaymentConfirmed(updatedRepair, customerUser).catch((e) => console.error('notifyPaymentConfirmed error:', e));

  res.redirect(`/repair/${repair.id}/payment`);
});

app.post('/repair/:id/payment/reject', requireTeam, requirePaymentPermission, (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  if (!canManageRepair(req.session.user, repair)) return res.status(403).send('คุณยังไม่ได้รับมอบหมายงานนี้');

  if (['confirmed','claimed'].includes(repair.payment_status)) return res.status(400).send('รายการนี้รับเงินแล้ว ไม่สามารถปฏิเสธสลิปย้อนหลังได้');
  db.prepare("UPDATE repairs SET payment_status = 'unpaid', updated_at = datetime('now') WHERE id = ?").run(repair.id);
  res.redirect(`/repair/${repair.id}/payment`);
});

// ---------- Fill in return-shipping tracking right from the payment page ----------
// Only usable once payment is confirmed — this is a shortcut so the team doesn't
// have to jump over to the edit page after confirming payment.
app.post('/repair/:id/payment/tracking', requireTeam, async (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  if (!canManageRepair(req.session.user, repair)) return res.status(403).send('คุณยังไม่ได้รับมอบหมายงานนี้');
  if (!['confirmed','claimed'].includes(repair.payment_status)) {
    return res.status(400).send('ต้องยืนยันการชำระเงินก่อนจึงจะกรอกข้อมูลจัดส่งกลับได้');
  }

  const { tracking_no, carrier, outbound_is_dropoff, outbound_dropoff_carrier } = req.body;
  const nextTrackingNo = (tracking_no || '').trim() || null;
  const nextCarrier = (carrier || '').trim() || null;
  const isDropoff = outbound_is_dropoff === 'on' || outbound_is_dropoff === '1';
  const nextDropoffCarrier = isDropoff ? (outbound_dropoff_carrier || '').trim() || null : null;

  const isFirstTrackingFill = !repair.tracking_no && nextTrackingNo;
  // Confirmed payment plus tracking completes the ticket; blank tracking keeps it paid.
  const previousStatus = repair.status;
  const nextStatus = ['cancelled', 'cancelled_refunded'].includes(previousStatus) ? previousStatus : (repair.payment_closes_job || nextTrackingNo ? 'completed' : 'paid');

  db.prepare(
    `UPDATE repairs SET tracking_no=?, carrier=?, outbound_is_dropoff=?, outbound_dropoff_carrier=?, status=?,
     ${isFirstTrackingFill ? "outbound_tracking_filled_at=datetime('now'), outbound_tracking_filled_by=?," : ''}
     updated_at=datetime('now') WHERE id=?`
  ).run(
    ...[
      nextTrackingNo,
      nextCarrier,
      isDropoff ? 1 : 0,
      nextDropoffCarrier,
      nextStatus,
      ...(isFirstTrackingFill ? [req.session.user.id] : []),
      repair.id,
    ]
  );

  const updatedRepair = getRepairOr404(repair.id);
  if (updatedRepair.status !== previousStatus) {
    const customerUser = getRepairCustomer(repair);
    notifyStatusChange(updatedRepair, customerUser).catch((e) => console.error('notifyStatusChange error:', e));
  }

  if (req.body.from === 'report') {
    return res.render('report', { repair: updatedRepair, PAYMENT_STATUS_LABELS, CARRIERS, saved: 'tracking' });
  }
  res.redirect(`/repair/${repair.id}/payment`);
});

// ---------- Manual "check tracking now" button ----------
app.post('/repair/:id/check-tracking', requireLogin, async (req, res) => {
  const repair = getRepairOr404(req.params.id);
  if (!repair) return res.status(404).send('ไม่พบรายการซ่อมนี้');
  const isOwner = !repair.is_walk_in && repair.user_id === req.session.user.id;
  const isAdmin = req.session.user.role === 'admin';
  if (!isOwner && !isAdmin) return res.status(403).send('ไม่มีสิทธิ์เข้าถึงรายการนี้');

  try {
    await checkRepairTracking(repair.id);
  } catch (e) {
    console.error('check-tracking error:', e.message);
  }

  res.redirect(`/repair/${repair.id}`);
});

// ---------- Profile: LINE notification + default address settings ----------
function renderProfile(req,res,{saved=false,error=null,section='contact',form=null}={}) {
  const user=getUserById(req.session.user.id);
  res.render('profile',{user,saved,error,section,defaults:form || personalDefaults(user),CARRIERS});
}
app.get('/profile', requireLogin, (req,res)=>renderProfile(req,res));
app.post('/profile', requireLogin, async (req,res)=>{
  const section=req.body.section || 'legacy';
  if(req.body.settings_token!==req.session.restoreToken && section!=='legacy') return res.status(403).send('กรุณาเปิดหน้าตั้งค่าใหม่');
  const text=key=>typeof req.body[key]==='string'?req.body[key].trim():'';
  if(section==='account') {
    const user=getUserById(req.session.user.id);
    if(req.body.action==='cancel_email') {
      db.prepare('UPDATE users SET pending_email=NULL,email_token_hash=NULL,email_token_expires=NULL WHERE id=?').run(user.id);
      return renderProfile(req,res,{saved:true,section});
    }
    if(!bcrypt.compareSync(text('current_password'),user.password_hash))return renderProfile(req,res,{error:'รหัสผ่านปัจจุบันไม่ถูกต้อง',section});
    const email=text('email').toLowerCase();
    if(!text('first_name') || !text('last_name') || !validEmail(email) || email!==text('confirm_email').toLowerCase())return renderProfile(req,res,{error:'กรอกชื่อ นามสกุล และ Confirm E-mail ให้ถูกต้องตรงกัน',section});
    if(db.prepare('SELECT id FROM users WHERE lower(email)=? AND id<>?').get(email,user.id))return renderProfile(req,res,{error:'E-mail นี้ถูกใช้แล้ว',section});
    if(email!==user.email || req.body.action==='verify_email') {
      try{await emailVerification.request(user.id,email);}catch(e){return renderProfile(req,res,{error:e.message,section});}
    }
    db.prepare('UPDATE users SET first_name=?,last_name=? WHERE id=?').run(text('first_name'),text('last_name'),user.id);
    Object.assign(req.session.user,{first_name:text('first_name'),last_name:text('last_name')});
    res.locals.currentUser=req.session.user;
  }else if(section==='contact') {
    const [social_channel,social_other,social_contact_name]=socialValues(req.body);
    const contact={first_name:text('first_name'),last_name:text('last_name'),phone:text('phone'),address:text('address'),social_channel,social_other,social_contact_name};
    if(!contact.first_name || !contact.last_name || !contact.phone || !contact.address) return renderProfile(req,res,{error:'กรุณากรอกชื่อ นามสกุล เบอร์โทร และที่อยู่ติดต่อให้ครบ',section,form:{...personalDefaults(getUserById(req.session.user.id)),...contact}});
    db.prepare('UPDATE users SET contact_defaults=? WHERE id=?').run(JSON.stringify(contact),req.session.user.id);
  }else if(section==='shipping') {
    const method=text('return_shipping_method')==='dropoff'?'dropoff':'standard';
    const carrier=method==='dropoff' && CARRIERS.includes(text('return_preferred_dropoff_carrier'))?text('return_preferred_dropoff_carrier'):null;
    db.prepare('UPDATE users SET address=?,return_shipping_method=?,return_preferred_dropoff_carrier=? WHERE id=?').run(text('return_address') || null,method,carrier,req.session.user.id);
  }else if(section==='line') {
    db.prepare('UPDATE users SET line_user_id=? WHERE id=?').run(text('line_user_id') || null,req.session.user.id);
  }else if(section==='legacy') {
    db.prepare('UPDATE users SET line_user_id=?,address=? WHERE id=?').run(text('line_user_id') || null,text('address') || null,req.session.user.id);
  }else return res.status(400).send('ไม่พบหมวดตั้งค่า');
  renderProfile(req,res,{saved:true,section:section==='legacy'?'line':section});
});

// ---------- Simple public tracking lookup (no login) ----------
app.get('/track', (req, res) => {
  res.render('track', {
    repair: null, notFound: false, ticket_no: '', STATUS_LABELS, WORK_STATUS_LABELS, WORK_RESULT_LABELS, TRACKING_STATUS_LABELS, TRACKING_STATUS_BADGE_GROUP,
  });
});

app.post('/track', (req, res) => {
  const { ticket_no } = req.body;
  const repair = db.prepare('SELECT * FROM repairs WHERE ticket_no = ?').get((ticket_no || '').trim());
  res.render('track', {
    repair, notFound: !repair, ticket_no, STATUS_LABELS, WORK_STATUS_LABELS, WORK_RESULT_LABELS, TRACKING_STATUS_LABELS, TRACKING_STATUS_BADGE_GROUP,
  });
});

app.listen(PORT, () => {
  if(process.send && process.env.REPAIR_OTA==='1') process.send({type:'server-ready'});
  console.log(`Repair tracker running at http://localhost:${PORT}`);

  // Automatic tracking poll: checks every active ticket's courier status on a
  // timer, in addition to the manual "check now" button on each ticket page.
  const pollHours = Number(process.env.TRACKING_POLL_INTERVAL_HOURS || 3);
  if (pollHours > 0) {
    setInterval(() => {
      pollAllActiveRepairs().catch((e) => console.error('pollAllActiveRepairs error:', e.message));
    }, pollHours * 60 * 60 * 1000);
    // Also run one pass shortly after startup so status isn't stale until the first interval elapses.
    setTimeout(() => {
      pollAllActiveRepairs().catch((e) => console.error('initial pollAllActiveRepairs error:', e.message));
    }, 30 * 1000);
  }
});
