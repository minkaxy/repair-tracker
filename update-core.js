const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');
const MAX = 64 * 1024 * 1024;
const hash = b => crypto.createHash('sha256').update(b).digest('hex');
const version = v => typeof v === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v);
function newer(a,b) { const x=a.split('.').map(Number),y=b.split('.').map(Number); for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]>y[i];return false; }
function allowed(name) {
  if(typeof name!=='string'||name.length>240||name.includes('\\')||name.split('/').some(p=>!p||p==='.'||p==='..'||p.startsWith('.')||/[<>:"|?*\x00-\x1f]/.test(p)||/[. ]$/.test(p)||/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p)))return false;
  return /^(views|public|scripts|tests)\//.test(name) || /^[a-zA-Z0-9_-]+\.(js|json|md)$/.test(name);
}
function safePath(root,name) {
 if(!allowed(name))throw Error('ไฟล์อยู่นอกขอบเขตอัปเดต: '+name);
 let p=root;for(const part of name.split('/')){p=path.join(p,part);if(fs.existsSync(p)&&fs.lstatSync(p).isSymbolicLink())throw Error('ไม่อนุญาตไฟล์ลิงก์: '+name);}return p;
}
function crc32(b) {let c=0xffffffff;for(const v of b){c^=v;for(let i=0;i<8;i++)c=(c>>>1)^((c&1)?0xedb88320:0);}return (c^0xffffffff)>>>0;}
// Small bounded ZIP reader: stored/deflate only, no ZIP64, encryption, symlinks or duplicate names.
function unzip(buf) {
 if(buf.length>MAX||buf.length<22)throw Error('ไฟล์ ZIP ไม่ถูกต้องหรือใหญ่เกิน 64 MB');
 let end=-1;for(let i=buf.length-22;i>=Math.max(0,buf.length-65557);i--)if(buf.readUInt32LE(i)===0x06054b50&&i+22+buf.readUInt16LE(i+20)===buf.length){end=i;break;}
 if(end<0)throw Error('ดาวน์โหลดไม่ได้เป็น ZIP (อาจเป็นหน้า Login / Google Drive)');
 const count=buf.readUInt16LE(end+10),offset=buf.readUInt32LE(end+16),size=buf.readUInt32LE(end+12);
 if(buf.readUInt16LE(end+4)||buf.readUInt16LE(end+6)||count!==buf.readUInt16LE(end+8)||!count||count>3000||offset+size!==end)throw Error('โครงสร้าง ZIP ไม่รองรับ');
 const files=new Map(),names=new Set();let pos=offset,total=0;
 for(let i=0;i<count;i++){
  if(pos+46>end||buf.readUInt32LE(pos)!==0x02014b50)throw Error('ZIP เสียหาย');
  const flags=buf.readUInt16LE(pos+8),method=buf.readUInt16LE(pos+10),crc=buf.readUInt32LE(pos+16),packed=buf.readUInt32LE(pos+20),length=buf.readUInt32LE(pos+24),n=buf.readUInt16LE(pos+28),extra=buf.readUInt16LE(pos+30),comment=buf.readUInt16LE(pos+32),attr=buf.readUInt32LE(pos+38),local=buf.readUInt32LE(pos+42);
  if(pos+46+n+extra+comment>end)throw Error('ZIP เสียหาย');
  const name=buf.subarray(pos+46,pos+46+n).toString('utf8');pos+=46+n+extra+comment;
  if(!allowed(name)||names.has(name.toLowerCase())||flags&1||![0,8].includes(method)||((attr>>>16)&0xf000)===0xa000||length>16*1024*1024||(total+=length)>MAX)throw Error('ZIP มีไฟล์ที่ไม่อนุญาตหรือขนาดเกินกำหนด');
  names.add(name.toLowerCase());
  if(local+30>offset||buf.readUInt32LE(local)!==0x04034b50||buf.readUInt16LE(local+8)!==method)throw Error('ZIP header ผิดพลาด');
  const ln=buf.readUInt16LE(local+26),le=buf.readUInt16LE(local+28),start=local+30+ln+le;
  if(buf.subarray(local+30,local+30+ln).toString('utf8')!==name||start+packed>offset)throw Error('ZIP path ผิดพลาด');
  const raw=buf.subarray(start,start+packed),data=method===0?Buffer.from(raw):zlib.inflateRawSync(raw,{maxOutputLength:Math.max(1,length)});
  if(data.length!==length||crc32(data)!==crc)throw Error('ZIP checksum ไม่ตรง');files.set(name,data);
 }
 if(pos!==end)throw Error('ZIP directory ผิดพลาด');return files;
}
function zip(files) {
 let offset=0;const parts=[],central=[];
 for(const [name,data] of files){if(!allowed(name))throw Error('Invalid path '+name);const n=Buffer.from(name),crc=crc32(data),a=Buffer.alloc(30),c=Buffer.alloc(46);a.writeUInt32LE(0x04034b50);a.writeUInt16LE(20,4);a.writeUInt32LE(crc,14);a.writeUInt32LE(data.length,18);a.writeUInt32LE(data.length,22);a.writeUInt16LE(n.length,26);c.writeUInt32LE(0x02014b50);c.writeUInt16LE(20,4);c.writeUInt16LE(20,6);c.writeUInt32LE(crc,16);c.writeUInt32LE(data.length,20);c.writeUInt32LE(data.length,24);c.writeUInt16LE(n.length,28);c.writeUInt32LE(offset,42);parts.push(a,n,data);central.push(c,n);offset+=a.length+n.length+data.length;}
 const directory=Buffer.concat(central),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(files.size,8);end.writeUInt16LE(files.size,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);return Buffer.concat([...parts,directory,end]);
}
function publicIp(ip){if(net.isIP(ip)===4){const a=ip.split('.').map(Number);return !([0,10,127].includes(a[0])||a[0]>=224||(a[0]===169&&a[1]===254)||(a[0]===172&&a[1]>=16&&a[1]<=31)||(a[0]===192&&(a[1]===168||a[1]===0))||(a[0]===100&&a[1]>=64&&a[1]<=127)||(a[0]===198&&[18,19].includes(a[1])));}return net.isIP(ip)===6&&/^[23][0-9a-f]{3}:/i.test(ip);}
function sourceUrl(input) {const u=new URL(input);if(u.protocol!=='https:'||u.username||u.password||u.hash||u.port&&u.port!=='443')throw Error('ใช้ URL HTTPS สาธารณะ ไม่มีชื่อผู้ใช้หรือรหัสผ่านใน URL');return u;}
function download(input,limit=MAX,redirects=0,auth=null) {
 return new Promise((resolve,reject)=>{
  let u;try{u=sourceUrl(input);}catch(e){return reject(e);}
  const headers={'User-Agent':'RepairTracker-Updater','Accept':'application/octet-stream, application/json'};
  // Only the initial GitHub API request receives credentials, never a redirect.
  if(auth){
   if(redirects || u.origin!=='https://api.github.com')return reject(Error('Token ใช้ได้เฉพาะ GitHub API'));
   headers.Authorization='Bearer '+auth.token;
   headers.Accept=auth.accept;
  }
  const req=https.get(u,{headers,lookup:(host,opts,cb)=>dns.lookup(host,{all:true},(err,list)=>{if(err)return cb(err);if(!list.length||list.some(x=>!publicIp(x.address)))return cb(Error('Source ต้องเป็น IP สาธารณะ'));if(opts.all)cb(null,list);else cb(null,list[0].address,list[0].family);})},res=>{
   if([301,302,303,307,308].includes(res.statusCode)){res.resume();if(redirects>=5||!res.headers.location)return reject(Error('Redirect มากเกินไป'));return download(new URL(res.headers.location,u).href,limit,redirects+1).then(resolve,reject);}
   if(res.statusCode!==200){res.resume();return reject(Error('ดาวน์โหลดไม่สำเร็จ HTTP '+res.statusCode+(auth?' ตรวจสอบ Token, สิทธิ์ Contents: Read และ Release ล่าสุด':'')));}
   const chunks=[];let size=0;res.on('data',b=>{size+=b.length;if(size>limit)req.destroy(Error('ไฟล์ใหญ่เกินกำหนด'));else chunks.push(b);});res.on('end',()=>resolve(Buffer.concat(chunks)));res.on('error',reject);
  });
  // IP literals bypass Node lookup, so validate them explicitly too.
  if(net.isIP(u.hostname.replace(/^\[|\]$/g,''))&&!publicIp(u.hostname.replace(/^\[|\]$/g,'')))req.destroy(Error('Source ต้องเป็น IP สาธารณะ'));
  const timer=setTimeout(()=>req.destroy(Error('ดาวน์โหลดหมดเวลา')),60000);req.on('close',()=>clearTimeout(timer));req.on('error',reject);
 });
}
function manifest(raw) {const m=JSON.parse(raw);if(m.app!=='repair-tracker'||!version(m.version)||typeof m.sha256!=='string'||!/^[a-f0-9]{64}$/.test(m.sha256)||typeof m.url!=='string')throw Error('update.json ไม่ถูกต้อง');sourceUrl(m.url);return {app:m.app,version:m.version,url:m.url,sha256:m.sha256,notes:String(m.notes||'').slice(0,4000)};}
function validate(buf,m,root){
 if(hash(buf)!==m.sha256)throw Error('SHA-256 ของ ZIP ไม่ตรงกับ update.json');const files=unzip(buf);
 const release=JSON.parse(files.get('release.json')||'null');
 if(!release||release.app!=='repair-tracker'||release.version!==m.version||!release.files||typeof release.files!=='object'||Array.isArray(release.files))throw Error('release.json ไม่ตรงกับรุ่น');
 if(Object.keys(release.files).length!==files.size-1)throw Error('รายการไฟล์ไม่ครบ');
 for(const [name,data] of files){safePath(root,name);if(name!=='release.json'&&release.files[name]!==hash(data))throw Error('Checksum ไฟล์ไม่ตรง: '+name);}
 for(const name of ['server.js','db.js','package.json','package-lock.json','launcher.js','update-core.js','update-routes.js','app-version.json'])if(!files.has(name))throw Error('แพ็กเกจขาดไฟล์ '+name);
 if(JSON.parse(files.get('app-version.json')).version!==m.version)throw Error('เวอร์ชันภายในไม่ตรง');
 // No remote npm commands or lifecycle scripts. Dependency changes require a manual upgrade.
 if(hash(files.get('package-lock.json'))!==hash(fs.readFileSync(path.join(root,'package-lock.json'))))throw Error('รุ่นนี้เปลี่ยน dependencies ต้องอัปเดตด้วยตนเองและ npm ci');
 const old=JSON.parse(fs.readFileSync(path.join(root,'package.json'))),next=JSON.parse(files.get('package.json'));
 if(JSON.stringify(old.dependencies)!==JSON.stringify(next.dependencies)||JSON.stringify(old.devDependencies)!==JSON.stringify(next.devDependencies))throw Error('Dependencies เปลี่ยน ต้องอัปเดตด้วยตนเอง');
 return files;
}
function uploadedManifest(buf,root){
 const files=unzip(buf),release=JSON.parse(files.get('release.json')||'null');
 if(!release||release.app!=='repair-tracker'||!version(release.version))throw Error('ใช้ ZIP อัปเดตที่สร้างด้วย build-update และมี release.json เท่านั้น');
 const m={app:'repair-tracker',version:release.version,sha256:hash(buf),notes:'อัปเดตจากไฟล์ ZIP ที่ผู้ดูแลอัปโหลด'};
 validate(buf,m,root);return m;
}
function atomic(file,data){fs.mkdirSync(path.dirname(file),{recursive:true});const tmp=file+'.tmp';fs.writeFileSync(tmp,data);fs.renameSync(tmp,file);}
function rollback(root,backup,entries){for(const item of entries){const target=safePath(root,item.name);if(item.existed)atomic(target,fs.readFileSync(path.join(backup,'files',item.name)));else if(fs.existsSync(target))fs.unlinkSync(target);}}
function apply(root,files,backup){
 const entries=[...files.keys()].map(name=>({name,existed:fs.existsSync(safePath(root,name))}));fs.mkdirSync(backup,{recursive:true});
 for(const item of entries)if(item.existed){const dest=path.join(backup,'files',item.name);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.copyFileSync(safePath(root,item.name),dest);}
 atomic(path.join(backup,'journal.json'),JSON.stringify({entries,status:'applying'}));
 try{for(const [name,data]of files)atomic(safePath(root,name),data);atomic(path.join(backup,'journal.json'),JSON.stringify({entries,status:'applied'}));}
 catch(e){rollback(root,backup,entries);atomic(path.join(backup,'journal.json'),JSON.stringify({entries,status:'rolled-back'}));throw e;}
 return entries;
}
module.exports={uploadedManifest,hash,version,newer,allowed,safePath,crc32,zip,unzip,sourceUrl,publicIp,download,manifest,validate,atomic,apply,rollback};
