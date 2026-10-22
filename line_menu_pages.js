const fs=require('fs'),path=require('path'),crypto=require('crypto'),multer=require('multer'),express=require('express');
const {getSetting,setSetting,db}=require('./db');
const legacy=require('./line_menu');
const model=require('./public/rich-menu-model');
const {getLineConfig}=require('./notifications');
const {getAppBaseUrl}=require('./message_templates');
const dir=path.join(__dirname,'data','branding'),key='line_menu_pages_draft';
const nonce=()=>crypto.randomBytes(12).toString('hex');
function readJson(k){try{return JSON.parse(getSetting(k));}catch{return null;}}
function draft(){const saved=readJson(key);if(saved)return saved;const old=legacy.draft(),p=model.page('pfirst','หน้าหลัก');p.bar=old.bar;p.style={...model.styleDefault,...old.style};p.background=old.background||null;p.items=p.items.map((a,i)=>({...a,...old.items[i],action:old.items[i].action||'reply'}));return {revision:'initial',defaultPage:p.id,pages:[p]};}
function fingerprint(p){return crypto.createHash('sha256').update(JSON.stringify({...p,image:undefined,imageHash:undefined})).digest('hex');}
function ready(p){return p.image && p.imageHash===fingerprint(p);}
function action(p,i,version,aliases){const item=p.items[i],label=item.name,data=`rtpages:${version}:${p.id}:${i}`;
 if(item.action==='switch')return {type:'richmenuswitch',label,richMenuAliasId:aliases[item.target],data:`rtswitch:${version}:${item.target}`};
 if(item.action==='uri')return {type:'uri',label,uri:item.detail};
 if(item.action==='message')return {type:'message',label,text:item.detail};
 if(item.action==='clipboard')return {type:'clipboard',label,clipboardText:item.detail};
 if(item.action==='datetime')return {type:'datetimepicker',label,data,mode:item.mode};
 return {type:'postback',label,data,displayText:label};
}
function menuObject(p,version,aliases){return {size:{width:p.width,height:p.height},selected:true,name:`RT ${p.id}`.slice(0,300),chatBarText:p.bar,areas:p.items.map((item,i)=>({bounds:item.bounds,action:action(p,i,version,aliases)}))};}
// New version aliases are never reused: failures cannot break the active menu's links.
async function publish(project,{token,loadImage,saveSnapshot,saveActive,saveAttempt=()=>{},fetcher=fetch}){
 model.validate(project);if(!token)throw Error('กรุณาตั้ง Channel Access Token ก่อน');
 const images=new Map();for(const p of project.pages){const bytes=loadImage(p);if(!legacy.validImage(bytes,p.width,p.height))throw Error('ภาพหน้า '+p.name+' ไม่พร้อมหรือมีขนาดไม่ถูกต้อง');images.set(p.id,bytes);}
 const version=crypto.randomBytes(8).toString('hex'),aliases=Object.fromEntries(project.pages.map(p=>[p.id,`rt-${version}-${p.id}`]));
 const attempt={version,at:new Date().toISOString(),status:'preparing',menus:[],aliases:[],defaultPage:project.defaultPage};
 saveAttempt(attempt);
 try{
 for(const p of project.pages){const result=await legacy.request(token,'richmenu',{body:menuObject(p,version,aliases)},fetcher);if(!/^richmenu-[a-zA-Z0-9]+$/.test(result.richMenuId||''))throw Error('LINE ไม่คืน Rich Menu ID ที่ถูกต้อง');attempt.menus.push({page:p.id,id:result.richMenuId});saveAttempt(attempt);await legacy.request(token,`richmenu/${result.richMenuId}/content`,{image:images.get(p.id)},fetcher);}
 for(const p of project.pages){await legacy.request(token,'richmenu/alias',{body:{richMenuAliasId:aliases[p.id],richMenuId:attempt.menus.find(m=>m.page===p.id).id}},fetcher);attempt.aliases.push(aliases[p.id]);saveAttempt(attempt);}
 saveSnapshot(version,project);
 attempt.status='activating';saveAttempt(attempt);
 const id=attempt.menus.find(m=>m.page===project.defaultPage).id;
 await legacy.request(token,'user/all/richmenu/'+id,{},fetcher);
 const active={...attempt,status:'active',id,config:project};saveActive(active);saveAttempt(active);return active;
 }catch(e){const uncertain=attempt.status==='activating';attempt.status=uncertain?'activation_unknown':'failed';attempt.error=e.message;saveAttempt(attempt);throw Error(e.message+(uncertain?' — ผลเปลี่ยนเมนูหลักยังไม่แน่ชัด กรุณาตรวจใน LINE ก่อนลองใหม่':' — ยังไม่ได้สั่งเปลี่ยนเมนูหลักเดิม'));}
}
function replyForEvent(event){const m=event.type==='postback'&&/^rtpages:([a-f0-9]{16}):(p[a-z0-9]{1,32}):(\d{1,2})$/.exec(event.postback?.data||'');if(!m)return null;const project=readJson('line_menu_pages_version_'+m[1]),item=project?.pages?.find(p=>p.id===m[2])?.items?.[Number(m[3])];if(!item)return null;if(item.action==='user_id')return {action:'user_id'};if(item.action==='datetime'){const value=event.postback?.params?.[item.mode];return typeof value==='string'?'คุณเลือก '+item.name+': '+value.slice(0,100):null;}if(item.action!=='reply')return null;const base=getAppBaseUrl();return item.detail.replace(/\{(website|repair_url)\}/g,(_,k)=>k==='website'?base:base+'/repair/new').slice(0,5000);}
let publishing=false;
function install(app,requireAdmin){
 app.get('/admin/line-menus',requireAdmin,(req,res)=>res.render('admin_line_menus'));
 app.get('/admin/line-menus/data',requireAdmin,(req,res)=>{res.set('Cache-Control','no-store');res.json({project:draft(),active:readJson('line_menu_pages_active'),attempt:readJson('line_menu_pages_attempt'),publishing});});
 function check(req,res){if(req.get('x-csrf-token')!==req.session.restoreToken){res.status(403).json({error:'กรุณารีเฟรชหน้าแล้วลองใหม่'});return false;}if(publishing){res.status(409).json({error:'กำลังเผยแพร่ กรุณารอจนเสร็จ'});return false;}return true;}
 app.post('/admin/line-menus/data',requireAdmin,express.json({limit:'16mb'}),(req,res)=>{
 if(!check(req,res))return;try{const old=draft();if(req.body.revision!==old.revision)return res.status(409).json({error:'มีการแก้ไขจากหน้าอื่น กรุณาโหลดข้อมูลใหม่ก่อนบันทึก'});const project=model.validate(req.body);const allowed=new Set(old.pages.map(p=>p.background).filter(Boolean));for(const p of project.pages){if(p.background&&!allowed.has(p.background))throw Error('ภาพพื้นหลังไม่ถูกต้อง กรุณาอัปโหลดใหม่');const prev=old.pages.find(x=>x.id===p.id);if(prev&&fingerprint(prev)===fingerprint(p)){p.image=prev.image;p.imageHash=prev.imageHash;}}project.revision=nonce();setSetting(key,JSON.stringify(project));res.json({project});}catch(e){res.status(400).json({error:e.message});}});
 const upload=multer({storage:multer.memoryStorage(),limits:{files:2,fileSize:1000000,fields:2}}).fields([{name:'image',maxCount:1},{name:'background',maxCount:1}]);
 app.post('/admin/line-menus/page/:id/image',requireAdmin,(req,res)=>{if(!check(req,res))return;upload(req,res,err=>{if(err)return res.status(400).json({error:'ภาพแต่ละไฟล์ต้องไม่เกิน 1 MB'});const written=[];try{if(publishing)return res.status(409).json({error:'กำลังเผยแพร่'});const project=draft();if(req.body.revision!==project.revision)return res.status(409).json({error:'ข้อมูลถูกเปลี่ยน กรุณาโหลดใหม่'});const p=project.pages.find(p=>p.id===req.params.id);if(!p)throw Error('ไม่พบหน้าเมนู');const image=req.files?.image?.[0]?.buffer,bg=req.files?.background?.[0]?.buffer;if(!legacy.validImage(image,p.width,p.height)||(bg&&!legacy.validImage(bg,p.width,p.height)))throw Error('ภาพไม่ถูกต้องหรือขนาดไม่ตรงกับหน้าเมนู');fs.mkdirSync(dir,{recursive:true});const write=(bytes,prefix)=>{const name=prefix+nonce()+legacy.imageExtension(bytes);fs.writeFileSync(path.join(dir,name),bytes);written.push(name);return name;};if(bg)p.background=write(bg,'line-menu-bg-');p.image=write(image,'line-menu-page-');p.imageHash=fingerprint(p);project.revision=nonce();setSetting(key,JSON.stringify(project));res.json({project});}catch(e){for(const name of written)fs.rmSync(path.join(dir,name),{force:true});res.status(400).json({error:e.message});}});});
 app.post('/admin/line-menus/publish',requireAdmin,async(req,res)=>{if(!check(req,res))return;const project=draft();if(req.body.revision!==project.revision)return res.status(409).json({error:'ข้อมูลถูกเปลี่ยน กรุณาโหลดใหม่'});if(project.pages.some(p=>!ready(p)))return res.status(400).json({error:'กรุณาบันทึกภาพทุกหน้าให้ครบก่อนเผยแพร่'});publishing=true;try{const active=await publish(project,{token:getLineConfig().token,loadImage:p=>fs.readFileSync(path.join(dir,p.image)),saveSnapshot:(v,c)=>setSetting('line_menu_pages_version_'+v,JSON.stringify(c)),saveActive:a=>setSetting('line_menu_pages_active',JSON.stringify(a)),saveAttempt:a=>setSetting('line_menu_pages_attempt',JSON.stringify(a))});res.json({active});}catch(e){res.status(400).json({error:e.message});}finally{publishing=false;}});
}
module.exports={install,draft,fingerprint,ready,menuObject,publish,replyForEvent};
