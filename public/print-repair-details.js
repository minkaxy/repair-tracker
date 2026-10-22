(()=>{'use strict';
const checks=[...document.querySelectorAll('input[name="field"]')],source=document.getElementById('source'),pages=document.getElementById('pages'),size=document.getElementById('font-size'),button=document.getElementById('print-button'),status=document.getElementById('print-status'),key=document.body.dataset.preferenceKey;
const allowedSizes=['10','11','12','14'];let timer;
const selected=()=>checks.filter(c=>c.checked).map(c=>c.value);
function settings(){return {fields:selected(),size:size.value};}
function apply(s){if(!s||!Array.isArray(s.fields))return;checks.forEach(c=>c.checked=s.fields.includes(c.value));size.value=allowedSizes.includes(s.size)?s.size:'11';}
try{apply(JSON.parse(localStorage.getItem(key)));}catch{}
function createPage(){const sheet=document.createElement('article');sheet.className='sheet';sheet.style.fontSize=size.value+'pt';const head=document.createElement('header');head.className='sheet-header';head.textContent='รายละเอียดงานซ่อม';const body=document.createElement('div');body.className='sheet-body';const foot=document.createElement('footer');foot.className='sheet-footer';foot.textContent='หน้า 1 / 1';sheet.append(head,body,foot);pages.append(sheet);return body;}
function section(label,text){const block=document.createElement('section');block.className='print-field';const h=document.createElement('h3');h.textContent=label;const p=document.createElement('p');p.textContent=text;block.append(h,p);return block;}
function fits(body){return body.scrollHeight<=body.clientHeight+1;}
function rebuild(){clearTimeout(timer);pages.replaceChildren();button.disabled=true;const keys=selected();if(!keys.length){status.textContent='เลือกข้อมูลอย่างน้อย 1 รายการก่อนพิมพ์';return;}
 try{let body=createPage();if(body.clientHeight<40)throw Error('ยังจัดหน้าตัวอย่างไม่ได้ กรุณารีเฟรชหน้า');
 for(const field of source.children){if(!keys.includes(field.dataset.field))continue;const label=field.querySelector('h3').textContent,text=field.querySelector('p').textContent;let chars=typeof Intl.Segmenter==='function'?[...new Intl.Segmenter('th',{granularity:'grapheme'}).segment(text)].map(x=>x.segment):Array.from(text);let offset=0,continued=false;
 do{const block=section(label+(continued?' (ต่อ)':''),chars.slice(offset).join(''));body.append(block);if(fits(body)){offset=chars.length;break;}
 const p=block.querySelector('p');let low=0,high=chars.length-offset;
 while(low<high){const mid=Math.ceil((low+high)/2);p.textContent=chars.slice(offset,offset+mid).join('');if(fits(body))low=mid;else high=mid-1;}
 if(low===0){block.remove();if(!body.children.length)throw Error('ขนาดตัวอักษรใหญ่เกินพื้นที่พิมพ์');body=createPage();continue;}
 p.textContent=chars.slice(offset,offset+low).join('');offset+=low;continued=true;if(offset<chars.length)body=createPage();
 }while(offset<chars.length);
 }
 const sheets=[...pages.children];sheets.forEach((s,i)=>s.querySelector('footer').textContent='หน้า '+(i+1)+' / '+sheets.length);status.textContent='พร้อมพิมพ์ '+sheets.length+' ใบ ขนาด 4×6 นิ้ว'+(sheets.length>1?' — ข้อมูลยาวจึงแบ่งหน้าต่อโดยเก็บข้อความครบ':'');button.disabled=false;
 }catch(e){status.textContent=e.message;button.disabled=true;}
}
function changed(){clearTimeout(timer);button.disabled=true;timer=setTimeout(rebuild,80);}
checks.forEach(c=>c.addEventListener('change',changed));size.addEventListener('change',changed);
document.getElementById('select-all').onclick=()=>{checks.forEach(c=>c.checked=true);rebuild();};document.getElementById('select-none').onclick=()=>{checks.forEach(c=>c.checked=false);rebuild();};
document.getElementById('save-settings').onclick=()=>{try{localStorage.setItem(key,JSON.stringify(settings()));document.getElementById('saved-status').textContent='จำตัวเลือกแล้ว';}catch{document.getElementById('saved-status').textContent='เบราว์เซอร์ไม่อนุญาตให้จำตัวเลือก ยังเลือกและพิมพ์ได้ตามปกติ';}};
document.getElementById('reset-settings').onclick=()=>{checks.forEach(c=>c.checked=source.querySelector('[data-field="'+c.value+'"]')?.dataset.default==='1');size.value='11';try{localStorage.removeItem(key);}catch{}document.getElementById('saved-status').textContent='คืนค่าเริ่มต้นแล้ว';rebuild();};
button.onclick=()=>{rebuild();if(!button.disabled)window.print();};window.addEventListener('beforeprint',rebuild);window.addEventListener('resize',changed);
if(document.fonts?.ready)document.fonts.ready.then(rebuild);else rebuild();
})();
