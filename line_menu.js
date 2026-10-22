const fs=require('fs'),path=require('path'),crypto=require('crypto'),multer=require('multer');
const {db,getSetting,setSetting}=require('./db');
const {getLineConfig}=require('./notifications');
const {getAppBaseUrl}=require('./message_templates');
const dir=path.join(__dirname,'data','branding');
const titleDefaults={background:false,backgroundColor:'#000000',opacity:50,font:'sans-serif',size:52,weight:'600',color:'#ffffff',outlineColor:'#000000',outlineWidth:0};
const titleFonts={'sans-serif':'Sans Serif (ระบบ)',Tahoma:'Tahoma',Arial:'Arial','serif':'Serif (ระบบ)','monospace':'Monospace (ระบบ)'};
function titleStyle(body){
 const color=(key,fallback)=>{const v=body[key]??fallback;if(typeof v!=='string'||!/^#[0-9a-f]{6}$/i.test(v))throw Error('สีหัวข้อไม่ถูกต้อง');return v.toLowerCase();};
 const number=(key,fallback,min,max)=>{const raw=body[key]??String(fallback);const v=typeof raw==='string'&&raw.trim()!==''?Number(raw):NaN;if(!Number.isInteger(v)||v<min||v>max)throw Error('ขนาดหรือความโปร่งใสของหัวข้อไม่ถูกต้อง');return v;};
 const font=body.title_font??titleDefaults.font,weight=body.title_weight??titleDefaults.weight;
 if(typeof font!=='string'||!Object.hasOwn(titleFonts,font)||!['400','600','700'].includes(weight))throw Error('ฟอนต์หรือน้ำหนักตัวอักษรไม่ถูกต้อง');
 if(body.title_background!==undefined&&!['on','off'].includes(body.title_background))throw Error('ค่าพื้นหลังหัวข้อไม่ถูกต้อง');
 return {background:body.title_background==='on',backgroundColor:color('title_background_color',titleDefaults.backgroundColor),opacity:number('title_opacity',50,0,100),font,weight,size:number('title_size',52,20,100),color:color('title_color',titleDefaults.color),outlineColor:color('title_outline_color',titleDefaults.outlineColor),outlineWidth:number('title_outline_width',0,0,12)};
}
const defaults={style:titleDefaults,bar:'เมนูร้าน',items:[{name:'ส่งซ่อม',detail:'แจ้งซ่อมได้ที่ {repair_url}'},{name:'Server',detail:'สอบถามบริการ Server กับเจ้าหน้าที่ได้ในแชทนี้'},{name:'รายละเอียด',detail:'กรุณาพิมพ์รุ่นเครื่องและอาการเสียเพื่อสอบถามรายละเอียด'},{name:'ติดต่อ',detail:'ติดต่อร้านได้ที่ {website}'}]};
function draft(){try{const v=JSON.parse(getSetting('line_menu_draft'));if(v?.items?.length===4)return {...v,style:{...titleDefaults,...v.style}};}catch{}return JSON.parse(JSON.stringify(defaults));}
function validate(body){
 const bar=typeof body.bar==='string'?body.bar.trim():'';
 if(!bar||bar.length>14)throw Error('ชื่อแถบเมนูต้องมี 1–14 ตัวอักษร');
 const items=Array.from({length:4},(_,i)=>{const name=typeof body['name'+i]==='string'?body['name'+i].trim():'';const detail=typeof body['detail'+i]==='string'?body['detail'+i].trim():'';const action=body['menu_action'+i]||'reply';if(!['reply','user_id'].includes(action))throw Error('ประเภทเมนูไม่ถูกต้อง');if(!name||name.length>20||(action==='reply'&&!detail)||detail.length>4000)throw Error('กรอกชื่อเมนู 1–20 และรายละเอียด 1–4,000 ตัวอักษรทุกช่อง');return {name,detail,action};});
 return {bar,items,style:titleStyle(body)};
}
function imageType(buffer){return buffer?.[0]===0xff&&buffer?.[1]===0xd8?'image/jpeg':'image/png';}
function imageExtension(buffer){return imageType(buffer)==='image/jpeg'?'.jpg':'.png';}
function validImage(buffer,width=1200,height=810){
 if(!Number.isInteger(width)||!Number.isInteger(height)||width<800||width>2500||height<250||width/height<1.45)return false;
 if(!Buffer.isBuffer(buffer)||buffer.length<45||buffer.length>1000000)return false;
 if(imageType(buffer)==='image/jpeg'){
 try{
 if(buffer[buffer.length-2]!==0xff||buffer[buffer.length-1]!==0xd9)return false;
 const decoded=require('jpeg-js').decode(buffer,{useTArray:true,tolerantDecoding:false,maxResolutionInMP:5,maxMemoryUsageInMB:128});
 return decoded.width===width&&decoded.height===height;
 }catch{return false;}
 }
 return validPng(buffer,width,height);
}
function validPng(buffer,width,height){
 try{
 if(!Buffer.isBuffer(buffer)||buffer.length<45||buffer.length>1024*1024||!buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return false;
 let offset=8,header=false,ended=false,channels=0;const blocks=[];
 while(offset+12<=buffer.length){const length=buffer.readUInt32BE(offset),type=buffer.toString('ascii',offset+4,offset+8);if(offset+12+length>buffer.length)return false;
 const bytes=buffer.subarray(offset+4,offset+8+length);let crc=0xffffffff;for(const b of bytes){crc^=b;for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}if(((crc^0xffffffff)>>>0)!==buffer.readUInt32BE(offset+8+length))return false;
 const data=buffer.subarray(offset+8,offset+8+length);
 if(!header){if(type!=='IHDR'||length!==13||data.readUInt32BE(0)!==width||data.readUInt32BE(4)!==height||data[8]!==8||![2,6].includes(data[9])||data[10]||data[11]||data[12])return false;channels=data[9]===6?4:3;header=true;}
 else if(type==='IHDR')return false;
 if(type==='IDAT')blocks.push(data);
 offset+=12+length;if(type==='IEND'){if(length!==0)return false;ended=true;break;}
 }
 if(!ended||offset!==buffer.length||!blocks.length)return false;
 const stride=width*channels+1,raw=require('zlib').inflateSync(Buffer.concat(blocks),{maxOutputLength:stride*height});
 if(raw.length!==stride*height)return false;for(let y=0;y<height;y++)if(raw[y*stride]>4)return false;return true;
 }catch{return false;}
}
function menuObject(config,version){return {size:{width:1200,height:810},selected:true,name:'Repair Tracker '+version,chatBarText:config.bar,areas:config.items.map((item,i)=>({bounds:{x:(i%2)*600,y:Math.floor(i/2)*405,width:600,height:405},action:{type:'postback',label:item.name,data:'rtmenu:'+version+':'+i,displayText:item.name}}))};}
async function request(token,endpoint,{image,method='POST',body}={},fetcher=fetch){
 let response;
 try{response=await fetcher('https://'+(image?'api-data':'api')+'.line.me/v2/bot/'+endpoint,{method,signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+token,...(method==='POST'?{'Content-Type':image?imageType(image):'application/json'}:{})},...(method==='POST'?{body:image||JSON.stringify(body||{})}:{})});}catch{throw Error('เชื่อมต่อ LINE ไม่สำเร็จหรือเกินเวลา กรุณาตรวจสอบสถานะก่อนลองใหม่');}
 if(!response.ok){await response.text();throw Error('LINE API HTTP '+response.status+' ('+endpoint.split('/')[0]+') ตรวจ Token สิทธิ์ และรูปภาพ แล้วลองใหม่');}
 return response.json().catch(()=>({}));
}
async function publish(config,image,{token,saveSnapshot,saveActive,fetcher=fetch}){
 if(!token)throw Error('กรุณาตั้ง Channel Access Token ก่อน');
 const version=crypto.randomBytes(8).toString('hex');let id;
 try{
 const result=await request(token,'richmenu',{body:menuObject(config,version)},fetcher);id=result.richMenuId;if(!/^richmenu-[a-zA-Z0-9]+$/.test(id||''))throw Error('LINE ไม่คืน Rich Menu ID ที่ถูกต้อง');
 await request(token,'richmenu/'+id+'/content',{image},fetcher);
 // Store responses before enabling the menu so an immediate tap is resolvable.
 saveSnapshot(version,config);
 await request(token,'user/all/richmenu/'+id,{},fetcher);
 saveActive({id,version,at:new Date().toISOString(),config});return id;
 }catch(e){
 // Never delete the candidate on an ambiguous network outcome: LINE may already
 // have accepted it as default. Keep existing menus and snapshots recoverable.
 throw e;
 }
}
function replyForEvent(event){
 const data=event.type==='postback'?event.postback?.data:null;
 const m=typeof data==='string'&&/^rtmenu:([a-f0-9]{16}):([0-3])$/.exec(data);
 if(!m)return null;
 let config;try{config=JSON.parse(getSetting('line_menu_version_'+m[1]));}catch{return null;}
 const item=config?.items?.[Number(m[2])];if(!item)return null;
 if(item.action==='user_id')return {action:'user_id'};
 const base=getAppBaseUrl();return item.detail.replace(/\{(website|repair_url)\}/g,(_,key)=>key==='website'?base:base+'/repair/new').slice(0,5000);
}
let publishing=false;
function install(app,requireAdmin){
 const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:1000000,files:2,fields:26}}).fields([{name:'image',maxCount:1},{name:'background',maxCount:1}]);
 function show(req,res,error=null){let active=null;try{active=JSON.parse(getSetting('line_menu_active'));}catch{}res.render('admin_line_menu',{config:draft(),active,error,saved:req.query.saved,publishing,titleFonts});}
 app.get('/admin/line-menu',requireAdmin,(req,res)=>show(req,res));
 app.post('/admin/line-menu',requireAdmin,(req,res)=>upload(req,res,async err=>{
 if(err){res.status(400);return show(req,res,'ภาพต้องเป็น PNG / JPEG ไม่เกิน 1 MB');}
 if(req.body.csrf!==req.session.restoreToken)return res.status(403).send('กรุณารีเฟรชหน้าแล้วลองใหม่');
 if(publishing){res.status(409);return show(req,res,'กำลังเผยแพร่เมนู กรุณารอสักครู่');}
 let locked=false;
 try{
 const config=validate(req.body);
 const image=req.files?.image?.[0]?.buffer;
 if(!validImage(image))throw Error('กรุณารอภาพตัวอย่างพร้อม แล้วบันทึกใหม่ (PNG / JPEG 1200 × 810 ไม่เกิน 1 MB)');
 if(!['save','publish'].includes(req.body.action))throw Error('คำสั่งไม่ถูกต้อง');
 config.background=req.body.clear_background==='1'?null:(draft().background||null);
 const background=req.files?.background?.[0]?.buffer;
 if(background){if(!validImage(background))throw Error('ภาพพื้นหลังไม่ถูกต้อง');config.background='line-menu-bg-'+crypto.randomUUID()+imageExtension(background);fs.writeFileSync(path.join(dir,config.background),background);}
 const filename='line-menu-'+crypto.randomUUID()+imageExtension(image);fs.writeFileSync(path.join(dir,filename),image);config.image=filename;
 setSetting('line_menu_draft',JSON.stringify(config));
 if(req.body.action==='publish'){
 publishing=true;locked=true;
 await publish(config,image,{token:getLineConfig().token,saveSnapshot:(v,c)=>setSetting('line_menu_version_'+v,JSON.stringify(c)),saveActive:a=>setSetting('line_menu_active',JSON.stringify(a))});
 }
 res.redirect('/admin/line-menu?saved='+req.body.action);
 }catch(e){res.status(400);show(req,res,e.message);}finally{if(locked)publishing=false;}
 }));
}
module.exports={install,validate,validImage,menuObject,publish,replyForEvent,defaults,draft,request,imageType,imageExtension};
