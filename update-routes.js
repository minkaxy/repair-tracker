const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const core=require('./update-core');
const github=require('./github-update');
const multer=require('multer');
function install(app,requireAdmin,{db,getSetting,setSetting}){
 const root=__dirname,dir=path.join(root,'data','updates');fs.mkdirSync(dir,{recursive:true});
 const secrets=github.credentials(dir);
 const current=()=>JSON.parse(fs.readFileSync(path.join(root,'app-version.json'))).version;
 const statusFile=path.join(dir,'status.json');let busy=false,staged=null;
 function status(){try{return JSON.parse(fs.readFileSync(statusFile));}catch{return null;}}
 function csrf(req,res,next){if(!req.session.restoreToken || req.body.settings_token!==req.session.restoreToken)return res.status(403).send('กรุณารีเฟรชหน้าแล้วลองใหม่');next();}
 function render(res,error=null){res.render('admin_update',{hasToken:!!secrets.read(),version:current(),source:getSetting('update_source')||'',staged,status:status(),error,managed:!!process.send&&process.env.REPAIR_OTA==='1',busy});}
 app.get('/admin/update',requireAdmin,(req,res)=>render(res));
 app.post('/admin/update/source',requireAdmin,csrf,(req,res)=>{try{if(busy)throw Error('กำลังอัปเดต กรุณารอ');const source=String(req.body.source||'').trim();core.sourceUrl(source);secrets.save(source,String(req.body.github_token||'').trim(),req.body.remove_token==='1');setSetting('update_source',source);staged=null;render(res);}catch(e){render(res,e.message);}});
 app.post('/admin/update/check',requireAdmin,csrf,async(req,res)=>{
  if(busy)return render(res,'กำลังดำเนินการ กรุณารอ');busy=true;staged=null;
  try{
   const {m,archive}=await github.check(getSetting('update_source'),secrets.read(),current());
   const files=core.validate(archive,m,root);
   const id=crypto.randomBytes(16).toString('hex');core.atomic(path.join(dir,'staged.zip'),archive);
   staged={...m,id,count:files.size,bytes:archive.length};
  }catch(e){res.locals.unused=null;busy=false;return render(res,e.message);}busy=false;render(res);
 });
 const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:64*1024*1024,files:1,fields:1,fieldSize:1024}}).single('update_zip');
 app.post('/admin/update/upload',requireAdmin,(req,res)=>{
  if(busy)return render(res,'กำลังดำเนินการ กรุณารอ');
  // Check the token before parsing a potentially large multipart upload.
  if(!req.session.restoreToken || req.query.token!==req.session.restoreToken)return res.status(403).send('กรุณารีเฟรชหน้าแล้วลองใหม่');
  busy=true;staged=null;
  upload(req,res,err=>{
   try{
    if(err)throw Error(err.code==='LIMIT_FILE_SIZE'?'ไฟล์ ZIP ต้องไม่เกิน 64 MB':'อัปโหลดไม่สำเร็จ: '+err.message);
    if(!req.file || !/\.zip$/i.test(req.file.originalname))throw Error('กรุณาเลือกไฟล์ ZIP อัปเดต');
    const archive=req.file.buffer,m=core.uploadedManifest(archive,root);
    if(!core.newer(m.version,current()))throw Error('รุ่นที่อัปโหลดต้องใหม่กว่าเวอร์ชันปัจจุบัน');
    core.atomic(path.join(dir,'staged.zip'),archive);
    staged={...m,id:crypto.randomBytes(16).toString('hex'),count:core.unzip(archive).size,bytes:archive.length};
   }catch(e){busy=false;return render(res,e.message);}
   busy=false;render(res);
  });
 });
 app.post('/admin/update/install',requireAdmin,csrf,(req,res)=>{
  try{
   if(busy)throw Error('กำลังดำเนินการ กรุณารอ');
   if(!process.send||process.env.REPAIR_OTA!=='1')throw Error('ต้องเริ่มโปรแกรมด้วย npm start หรือ node launcher.js ก่อน');
   if(!staged||req.body.stage_id!==staged.id)throw Error('กรุณาตรวจเวอร์ชันและดาวน์โหลดใหม่');
   const archive=fs.readFileSync(path.join(dir,'staged.zip'));core.validate(archive,staged,root);
   if(!core.newer(staged.version,current()))throw Error('รุ่นที่เลือกไม่ใหม่กว่าเวอร์ชันปัจจุบัน');
   core.atomic(path.join(dir,'pending.json'),JSON.stringify(staged));busy=true;
   res.status(202).send('<!doctype html><html lang="th"><meta charset="utf-8"><title>กำลังอัปเดต</title><h1>กำลังอัปเดตระบบ</h1><p>โปรแกรมจะหยุดชั่วคราวเพื่อสำรองข้อมูลและติดตั้ง จากนั้นจะเริ่มใหม่อัตโนมัติ</p><p>รอประมาณ 30 วินาทีแล้ว <a href="/admin/update">เปิดหน้าตรวจสอบผลอัปเดต</a> อาจต้องเข้าสู่ระบบใหม่</p></html>');
   res.on('finish',()=>process.send({type:'install-update'}));
  }catch(e){render(res,e.message);}
 });
}
module.exports={install};
