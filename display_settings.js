const {db,getSetting,setSetting}=require('./db');
const labels={ticket:'เลข Ticket',customer:'ชื่อ-นามสกุล',social:'ชื่อ/ช่องทาง Social',issue:'อาการที่ส่งซ่อม',status:'สถานะ',work:'สถานะการทำงาน',assignee:'ผู้รับผิดชอบ',inbound:'Tracking ขาเข้า',outbound:'Tracking ขากลับ',created:'วันที่แจ้ง',actions:'ปุ่มดูรายละเอียด / จัดการ',approval:'การอนุมัติ',payment:'การชำระเงิน',fee:'ค่าใช้จ่าย',refund:'เงินคืน'};
const columns={queue:['ticket','customer','social','issue','status','work','assignee','inbound','outbound','created','actions'],reports:['ticket','customer','social','status','work','approval','payment','assignee','fee','refund','created','actions']};
function selected(scope){try{const v=JSON.parse(getSetting('columns_'+scope));if(Array.isArray(v)&&v.some(k=>columns[scope].includes(k)))return v.filter(k=>columns[scope].includes(k));}catch{}return [...columns[scope]];}
function validate(scope,value){const values=Array.isArray(value)?value:typeof value==='string'?[value]:[];const result=columns[scope].filter(k=>values.includes(k));if(!result.length)throw Error('เลือกอย่างน้อย 1 คอลัมน์สำหรับแต่ละหน้า');return result;}
function install(app,requireAdmin){
 app.use((req,res,next)=>{const state={queue:selected('queue'),reports:selected('reports')};res.locals.columnVisible=(scope,key)=>state[scope].includes(key);next();});
 function show(req,res,error=null){res.render('admin_columns',{columns,labels,selected:{queue:selected('queue'),reports:selected('reports')},error,saved:req.query.saved==='1'});}
 app.get('/admin/columns',requireAdmin,(req,res)=>show(req,res));
 app.post('/admin/columns',requireAdmin,(req,res)=>{if(req.body.csrf!==req.session.restoreToken)return res.status(403).send('กรุณารีเฟรชหน้าแล้วลองใหม่');try{const q=validate('queue',req.body.queue),r=validate('reports',req.body.reports);db.transaction(()=>{setSetting('columns_queue',JSON.stringify(q));setSetting('columns_reports',JSON.stringify(r));})();res.redirect('/admin/columns?saved=1');}catch(e){res.status(400);show(req,res,e.message);}});
}
module.exports={columns,labels,selected,validate,install};
