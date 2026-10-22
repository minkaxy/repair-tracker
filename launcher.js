// Keep this supervisor running for browser-triggered updates (Windows/Linux/RPi).
const fs=require('node:fs'),path=require('node:path'),{fork}=require('node:child_process');
const core=require('./update-core');
const root=__dirname,dir=path.join(root,'data','updates'),pending=path.join(dir,'pending.json'),active=path.join(dir,'active.json');
fs.mkdirSync(dir,{recursive:true});
let child,stopping=false,requested=false,attempt=null,timer;
function status(state,message){core.atomic(path.join(dir,'status.json'),JSON.stringify({state,message,at:new Date().toISOString()}));}
function restoreAttempt(a){
 const journal=path.join(a.backup,'journal.json');if(fs.existsSync(journal))core.rollback(root,a.backup,JSON.parse(fs.readFileSync(journal)).entries);
 // Only before the new server is opened to traffic; never rewind a running database.
 const snapshot=path.join(a.backup,'repair.db');
 if(fs.existsSync(snapshot)){for(const suffix of ['-wal','-shm'])fs.rmSync(path.join(root,'data','repair.db'+suffix),{force:true});fs.copyFileSync(snapshot,path.join(root,'data','repair.db'));}
 fs.rmSync(active,{force:true});fs.rmSync(pending,{force:true});status('rolled-back','อัปเดตไม่สำเร็จ คืนไฟล์และฐานข้อมูลก่อนอัปเดตแล้ว');
}
async function prepare(){
 if(fs.existsSync(active))restoreAttempt(JSON.parse(fs.readFileSync(active)));
 if(!fs.existsSync(pending))return null;
 const m=JSON.parse(fs.readFileSync(pending));const current=JSON.parse(fs.readFileSync(path.join(root,'app-version.json'))).version;
 if(!core.newer(m.version,current)){fs.rmSync(pending,{force:true});throw Error('เวอร์ชันอัปเดตไม่ใหม่กว่าเวอร์ชันปัจจุบัน');}
 const files=core.validate(fs.readFileSync(path.join(dir,'staged.zip')),m,root);
 const backup=path.join(dir,'backups',Date.now()+'-'+m.version);fs.mkdirSync(backup,{recursive:true});
 const Database=require('better-sqlite3'),dbPath=path.join(root,'data','repair.db');
 if(fs.existsSync(dbPath)){const db=new Database(dbPath);try{await db.backup(path.join(backup,'repair.db'));}finally{db.close();}}
 const a={backup,version:m.version};core.atomic(active,JSON.stringify(a));
 try{core.apply(root,files,backup);fs.rmSync(pending,{force:true});status('starting','ติดตั้งไฟล์แล้ว กำลังตรวจการเริ่มระบบ');return a;}
 catch(e){restoreAttempt(a);throw e;}
}
function start(){
 child=fork(path.join(root,'server.js'),[],{cwd:root,env:{...process.env,REPAIR_OTA:'1',REPAIR_OTA_BOOT:'1'},stdio:['inherit','inherit','inherit','ipc']});
 let ready=false;
 timer=setTimeout(()=>{if(!ready){status('error','โปรแกรมเริ่มไม่สำเร็จภายใน 30 วินาที');child.kill();}},30000);
 child.on('message',m=>{
  if(m?.type==='server-ready'){
   ready=true;clearTimeout(timer);
   // Commit before allowing requests, so later process crashes cannot roll back live data.
   if(attempt){fs.rmSync(active,{force:true});status('installed','ติดตั้งเวอร์ชัน '+attempt.version+' สำเร็จ สำรองข้อมูลไว้ใน data/updates/backups');attempt=null;}
   child.send({type:'serve'});
  }
  if(m?.type==='install-update'&&!requested&&!stopping){requested=true;setTimeout(()=>child.kill(),500);}
 });
 child.on('exit',async(code,signal)=>{
  clearTimeout(timer);if(stopping)return process.exit(0);
  if(attempt&&!ready){try{restoreAttempt(attempt);attempt=null;start();}catch(e){console.error(e);process.exit(1);}return;}
  if(requested){requested=false;try{attempt=await prepare();}catch(e){status('error',e.message);console.error('Update:',e.message);}start();}
  else process.exit(code||1);
 });
 child.on('error',e=>{console.error(e);});
}
for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>{stopping=true;if(child)child.kill(sig);else process.exit(0);});
(async()=>{try{attempt=await prepare();start();}catch(e){status('error',e.message);console.error(e);process.exit(1);}})();
