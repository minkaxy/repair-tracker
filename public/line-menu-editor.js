(()=>{
 const form=document.getElementById('menu-form'),canvas=document.getElementById('menu-preview'),ctx=canvas.getContext('2d'),status=document.getElementById('menu-status');
 let background=null,changed=false,clear=false,busy=false,loading=false;
 const fonts={'sans-serif':'sans-serif',Tahoma:'Tahoma, sans-serif',Arial:'Arial, sans-serif',serif:'serif',monospace:'monospace'};
 const value=(name,fallback)=>form.elements[name]?.value??fallback;
 const number=(name,fallback,min,max)=>{const n=Number(value(name,fallback));return Number.isFinite(n)?Math.max(min,Math.min(max,n)):fallback;};
 function draw(){
 const font=fonts[value('title_font','sans-serif')]||fonts['sans-serif'];
 const weight=value('title_weight','600'),outline=number('title_outline_width',0,0,12);

 ctx.clearRect(0,0,1200,810);ctx.fillStyle='#ffffff';ctx.fillRect(0,0,1200,810);
 if(background)ctx.drawImage(background,0,0,1200,810);
 for(let i=0;i<4;i++){
 const x=i%2*600,y=Math.floor(i/2)*405;
 if(!background){ctx.fillStyle=['#164e63','#155e75','#0f766e','#115e59'][i];ctx.fillRect(x,y,600,405);}
 if(form.elements.title_background?.checked){ctx.globalAlpha=number('title_opacity',50,0,100)/100;ctx.fillStyle=value('title_background_color','#000000');ctx.fillRect(x+25,y+125,550,155);ctx.globalAlpha=1;}
 ctx.fillStyle=value('title_color','#ffffff');ctx.textAlign='center';ctx.textBaseline='middle';let size=number('title_size',52,20,100);
 const text=form.elements['name'+i].value;
 ctx.font=weight+' '+size+'px '+font;while(ctx.measureText(text).width>505-outline*2&&size>20){ctx.font=weight+' '+(--size)+'px '+font;}
 if(outline>0){ctx.strokeStyle=value('title_outline_color','#000000');ctx.lineWidth=outline*2;ctx.lineJoin='round';ctx.strokeText(text,x+300,y+203);}
 ctx.fillText(text,x+300,y+203);ctx.strokeStyle='rgba(255,255,255,.55)';ctx.lineWidth=3;ctx.strokeRect(x+2,y+2,596,401);
 }
 }
 async function load(src){loading=true;try{const img=new Image();img.src=src;await img.decode();background=img;draw();}finally{loading=false;}}
 form.querySelectorAll('input[name^="name"], [name^="title_"]').forEach(el=>{el.addEventListener('input',draw);el.addEventListener('change',draw);});
 document.getElementById('background-file').addEventListener('change',async e=>{
 const file=e.target.files[0];if(!file)return;
 if(!['image/png','image/jpeg'].includes(file.type)||file.size>10*1024*1024){status.textContent='กรุณาเลือก PNG/JPEG ไม่เกิน 10 MB';e.target.value='';return;}
 const url=URL.createObjectURL(file);try{await load(url);changed=true;clear=false;status.textContent='อัปเดตภาพตัวอย่างแล้ว';}catch{status.textContent='เปิดรูปไม่ได้ กรุณาเลือกภาพใหม่';}finally{URL.revokeObjectURL(url);}
 });
 document.getElementById('reset-background').addEventListener('click',()=>{if(loading||busy)return;background=null;changed=false;clear=true;document.getElementById('background-file').value='';draw();});
 // Keep small PNGs lossless; detailed images use JPEG with bounded byte size.
 const maxImageBytes=1000000;
 function encode(c,type,quality){return new Promise((resolve,reject)=>c.toBlob(b=>b?resolve(b):reject(Error('ประมวลผลภาพไม่สำเร็จ กรุณาเลือกภาพใหม่')),type,quality));}
 async function blob(c){
 const png=await encode(c,'image/png');if(png.size<=maxImageBytes)return png;
 status.textContent='กำลังบีบอัดภาพให้ไม่เกิน 1 MB…';
 for(const quality of [.92,.85,.75,.65,.5,.35,.2,.1]){
 const jpeg=await encode(c,'image/jpeg',quality);
 if(jpeg.type==='image/jpeg'&&jpeg.size<=maxImageBytes)return jpeg;
 }
 throw Error('บีบอัดภาพให้ต่ำกว่า 1 MB ไม่สำเร็จ กรุณาลองภาพอื่น');
 }
 function filename(name,b){return name+(b.type==='image/jpeg'?'.jpg':'.png');}
 form.addEventListener('submit',async e=>{
 e.preventDefault();if(busy||loading){status.textContent='กรุณารอภาพพร้อม';return;}
 const action=e.submitter?.value||'save';
 if(action==='publish'&&!confirm('เผยแพร่เมนูนี้แทนเมนูเริ่มต้นของ LINE OA?'))return;
 busy=true;form.querySelectorAll('button').forEach(b=>b.disabled=true);status.textContent=action==='publish'?'กำลังเผยแพร่ไป LINE…':'กำลังบันทึก…';
 try{
 draw();const data=new FormData(form);data.set('action',action);data.set('clear_background',clear?'1':'0');const image=await blob(canvas);data.set('image',image,filename('menu',image));
 if(changed&&background){const c=document.createElement('canvas');c.width=1200;c.height=810;const bctx=c.getContext('2d');bctx.fillStyle='#ffffff';bctx.fillRect(0,0,1200,810);bctx.drawImage(background,0,0,1200,810);const bg=await blob(c);data.set('background',bg,filename('background',bg));}
 const response=await fetch(form.getAttribute('action') || '/admin/line-menu',{method:'POST',body:data});
 if(response.redirected){window.location.assign(response.url);return;}
 const html=await response.text();const page=new DOMParser().parseFromString(html,'text/html');
 const hints={403:'เซสชันหมดอายุหรือไม่มีสิทธิ์ กรุณาเปิดหน้าตั้งค่าใหม่',404:'ไม่พบหน้ารับข้อมูล กรุณาอัปเดตไฟล์และเริ่มแอปใหม่',413:'ไฟล์ใหญ่เกินข้อจำกัดของเซิร์ฟเวอร์ กรุณาลดขนาดภาพ',502:'ติดต่อแอปไม่ได้ กรุณาตรวจว่าแอปกำลังทำงาน',504:'เซิร์ฟเวอร์ตอบกลับช้า กรุณาตรวจสถานะก่อนลองใหม่'};
 const message=page.querySelector('.error')?.textContent || hints[response.status] || 'เซิร์ฟเวอร์ไม่ยืนยันการบันทึก กรุณาตรวจบันทึกข้อผิดพลาดของแอป';
 throw Error(message+' (HTTP '+response.status+')');
 }catch(err){status.textContent=err.message;}finally{busy=false;form.querySelectorAll('button').forEach(b=>b.disabled=false);}
 });
 draw();if(canvas.dataset.background)load(canvas.dataset.background).catch(()=>{status.textContent='โหลดภาพเดิมไม่ได้ กรุณาเลือกภาพใหม่ก่อนบันทึก';});
})();
