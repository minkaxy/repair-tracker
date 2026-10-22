const { getSetting, setSetting, db, STATUS_LABELS, WORK_STATUS_LABELS, WORK_RESULT_LABELS, TRACKING_STATUS_LABELS } = require('./db');
const definitions = [
 ['new_customer','รับเรื่องแจ้งซ่อม — ลูกค้า','ยืนยันรับเรื่องแจ้งซ่อม {{ticket_no}}','เรียนคุณ {{customer_name}}\nเราได้รับข้อมูลแจ้งซ่อมแล้ว\nTicket: {{ticket_no}}\nอาการ: {{issue}}\nTracking ขาเข้า: {{inbound_tracking_no}}\nติดตามงาน: {{detail_url}}\nติดตามสาธารณะ: {{track_url}}'],
 ['new_admin','งานใหม่ — Admin','มีรายการแจ้งซ่อมใหม่ {{ticket_no}}','มีงานแจ้งซ่อมใหม่\nTicket: {{ticket_no}}\nลูกค้า: {{customer_name}} ({{phone}})\nอาการ: {{issue}}\nTracking ขาเข้า: {{inbound_tracking_no}}\n{{detail_url}}'],
 ['status','เปลี่ยนสถานะ — ลูกค้า','อัปเดตสถานะ {{ticket_no}}: {{status}}','อัปเดตสถานะงานซ่อม\nTicket: {{ticket_no}}\nสถานะ: {{status}}\nTracking ขากลับ: {{tracking_no}}\nขนส่ง: {{carrier}}\n{{detail_url}}'],
 ['work','ความคืบหน้าการซ่อม — ลูกค้า','ความคืบหน้างานซ่อม {{ticket_no}}','อัปเดตความคืบหน้างานซ่อม\nTicket: {{ticket_no}}\nสถานะการทำงาน: {{work_status}}\n{{detail_url}}'],
 ['contact','ขอให้ลูกค้าติดต่อกลับ','กรุณาติดต่อกลับ: {{ticket_no}}','เจ้าหน้าที่ต้องการติดต่อคุณเพิ่มเติม\nTicket: {{ticket_no}}\n{{detail_url}}'],
 ['inbound','พัสดุถึงร้าน — Admin','พัสดุขาเข้าถึงแล้ว {{ticket_no}}','พัสดุขาเข้ามาถึงร้านแล้ว\nTicket: {{ticket_no}}\nลูกค้า: {{customer_name}}\n{{detail_url}}'],
 ['shipping_problem','ปัญหาขนส่ง — Admin','ปัญหาการจัดส่ง {{ticket_no}}','พบปัญหาการจัดส่ง {{shipping_leg}}\nTicket: {{ticket_no}}\nสถานะขนส่ง: {{shipping_status}}\n{{detail_url}}'],
 ['assigned','มอบหมายงาน — ผู้รับผิดชอบ','มอบหมายงานซ่อม {{ticket_no}}','คุณได้รับมอบหมายงานซ่อม\nTicket: {{ticket_no}}\nลูกค้า: {{customer_name}}\nอาการ: {{issue}}\n{{detail_url}}'],
 ['diagnosis','ขออนุมัติการซ่อม — ลูกค้า','กรุณายืนยันการซ่อม {{ticket_no}}','แจ้งผลการตรวจสอบ\nTicket: {{ticket_no}}\nสาเหตุ: {{diagnosis_cause}}\nวิธีแก้ไข: {{diagnosis_solution}}\nกรุณาอนุมัติ/ไม่อนุมัติที่ {{detail_url}}'],
 ['approval','ผลอนุมัติ — ผู้รับผิดชอบ/Admin','ผลการอนุมัติ {{ticket_no}}','ลูกค้า: {{customer_name}}\nTicket: {{ticket_no}}\nผลตอบรับ: {{approval}}\n{{detail_url}}'],
 ['report','รายงานผลและชำระเงิน — ลูกค้า','รายงานผลการซ่อมและแจ้งชำระเงิน {{ticket_no}}','รายงานผลการซ่อม\nTicket: {{ticket_no}}\n{{report_summary}}\nค่าใช้จ่าย: {{repair_fee}} บาท\nชำระเงินและแนบสลิป: {{payment_url}}'],
 ['payment_submitted','แจ้งโอนเงิน — ผู้รับผิดชอบ/Admin','แจ้งโอนเงิน {{ticket_no}}','ลูกค้าอัปโหลดสลิปแล้ว กรุณาตรวจสอบ\nTicket: {{ticket_no}}\n{{payment_url}}'],
 ['payment_confirmed','ยืนยันรับเงิน — ลูกค้า','ยืนยันรับชำระเงิน {{ticket_no}}','ยืนยันรับเงินแล้ว\nTicket: {{ticket_no}}\nสถานะงาน: {{status}}\nTracking ขากลับ: {{tracking_no}}\n{{detail_url}}'],
 ['refund','ยกเลิก/คืนเงิน — ลูกค้า','ยกเลิกและคืนเงิน {{ticket_no}}','รายการซ่อมถูกยกเลิกและคืนเงินแล้ว\nTicket: {{ticket_no}}\nเงินคืน: {{refund_amount}} บาท\n{{detail_url}}'],
];
const EVENTS = Object.fromEntries(definitions.map(([key,label,subject,body])=>[key,{label,subject,email:body,line:body}]));
const VARIABLES = ['ticket_no','customer_name','phone','issue','status','work_status','tracking_no','carrier','inbound_tracking_no','inbound_carrier','diagnosis_cause','diagnosis_solution','approval','report_summary','repair_fee','refund_amount','shop_name','website_url','detail_url','payment_url','track_url','shipping_leg','shipping_status'];
function normalizeWebsite(protocol, address) {
 if (!['http','https'].includes(protocol)) throw new Error('กรุณาเลือก HTTP หรือ HTTPS');
 if (typeof address !== 'string' || !address.trim() || /[\s\\?#]/.test(address)) throw new Error('กรุณากรอกโดเมนหรือ IP พร้อมพอร์ตได้ โดยไม่ใส่ช่องว่าง ? หรือ #');
 const raw=address.trim().replace(/^https?:\/\//i,'');
 const url=new URL(protocol+'://'+raw);
 if (!url.hostname || url.username || url.password || raw.includes('://')) throw new Error('ที่อยู่เว็บไซต์ไม่ถูกต้อง');
 return url.href.replace(/\/+$/,'');
}
function getAppBaseUrl() { return getSetting('notification_website_url') || (process.env.APP_BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/+$/,''); }
function getTemplates(event) {
 if (!Object.hasOwn(EVENTS,event)) throw new Error('ไม่พบประเภทข้อความ');
 return Object.fromEntries(['subject','email','line'].map(field=>[field,getSetting(`message_${event}_${field}`) || EVENTS[event][field]]));
}
function validateTemplates(values) {
 for (const field of ['subject','email','line']) {
  const text=values[field];
  if (typeof text!=='string' || !text.trim() || text.length>(field==='subject'?200:4000)) throw new Error('กรอกหัวข้อไม่เกิน 200 ตัวอักษร และข้อความแต่ละช่องไม่เกิน 4,000 ตัวอักษร');
  if (field==='subject' && /[\r\n]/.test(text)) throw new Error('หัวข้อ E-mail ต้องอยู่ในบรรทัดเดียว');
  const stripped=text.replace(/\{\{\s*(\w+)\s*\}\}/g,(_,key)=>{
   if (!VARIABLES.includes(key)) throw new Error('ไม่รู้จักตัวแปร: '+key);
   return '';
  });
  if (stripped.includes('{{') || stripped.includes('}}')) throw new Error('รูปแบบตัวแปรไม่ถูกต้อง');
 }
 return values;
}
function render(text, context) { return text.replace(/\{\{\s*(\w+)\s*\}\}/g,(_,key)=>String(context[key] ?? '-')); }
function contextFor(repair, extra={}) {
 const base=getAppBaseUrl();
 const work=WORK_STATUS_LABELS[repair.work_status] || repair.work_status || '-';
 const context={};
 for(const key of VARIABLES) context[key]=repair[key] ?? '-';
 return {...context,customer_name:`${repair.first_name || ''} ${repair.last_name || ''}`.trim(),status:STATUS_LABELS[repair.status] || repair.status || '-',
 work_status:work+(repair.work_result ? ` (${WORK_RESULT_LABELS[repair.work_result] || repair.work_result})` : ''),
 approval:repair.customer_approval_status==='approved'?'อนุมัติให้ซ่อม':'ไม่อนุมัติให้ซ่อม',
 repair_fee:Number(repair.repair_fee || 0).toLocaleString('th-TH'),refund_amount:Number(repair.refund_amount || 0).toLocaleString('th-TH'),
 shop_name:getSetting('shop_name') || 'ร้านซ่อม',website_url:base,detail_url:`${base}/repair/${repair.id}`,payment_url:`${base}/repair/${repair.id}/payment`,track_url:`${base}/track`,...extra};
}
function saveTemplates(event, values) {
 if(!Object.hasOwn(EVENTS,event)) throw new Error('ไม่พบประเภทข้อความ');
 validateTemplates(values);
 db.transaction(()=>{ for(const field of ['subject','email','line']) setSetting(`message_${event}_${field}`,values[field]); })();
}
module.exports={EVENTS,VARIABLES,normalizeWebsite,getAppBaseUrl,getTemplates,validateTemplates,render,contextFor,saveTemplates};
