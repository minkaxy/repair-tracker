const { WORK_STATUS_LABELS, WORK_RESULT_LABELS, TRACKING_STATUS_LABELS } = require('./db');
const { sendEmail, sendLinePush, getAdminContacts } = require('./notifications');
const { getTemplates, contextFor, render } = require('./message_templates');

async function deliver(event, repair, recipient, extra={}, channels={email:true,line:true}) {
 if(!recipient) return;
 const template=getTemplates(event), context=contextFor(repair,extra);
 if(recipient.is_walk_in){context.detail_url=context.track_url;context.payment_url='กรุณาติดต่อร้านเพื่อชำระเงิน';if(event==='diagnosis')context.detail_url='กรุณาติดต่อร้านเพื่อแจ้งผลอนุมัติ';}
 if(channels.email && recipient.email) await sendEmail({to:recipient.email,subject:render(template.subject,context).replace(/[\r\n]+/g,' '),text:render(template.email,context)});
 if(channels.line && recipient.line_user_id) {
  const text=render(template.line,context);
  // Long customer-entered details can expand a template beyond one message.
  const chars=Array.from(text);
  for(let i=0;i<chars.length;i+=2000) await sendLinePush(recipient.line_user_id,chars.slice(i,i+2000).join(''));
 }
}
function adminRecipient() {const a=getAdminContacts();return {email:a.email,line_user_id:a.lineUserId};}
function formatWorkStatus(r) {return !r.work_status ? null : (WORK_STATUS_LABELS[r.work_status] || r.work_status)+(r.work_status==='done' && r.work_result ? ` (${WORK_RESULT_LABELS[r.work_result] || r.work_result})` : '');}
async function notifyNewTicket(r,u) {await deliver('new_customer',r,u,{}, {email:true,line:false});await deliver('new_admin',r,adminRecipient());}
async function notifyStatusChange(r,u) {await deliver('status',r,u);}
async function notifyWorkStatusChange(r,u) {if(r.work_status) await deliver(r.work_status==='contact_customer'?'contact':'work',r,u);}
async function notifyInboundArrived(r) {await deliver('inbound',r,adminRecipient());}
async function notifyTrackingException(r,leg) {const key=leg==='inbound'?r.inbound_tracking_status:r.outbound_tracking_status;await deliver('shipping_problem',r,adminRecipient(),{shipping_leg:leg==='inbound'?'ขาส่งเข้ามาซ่อม':'ขาส่งกลับ',shipping_status:TRACKING_STATUS_LABELS[key] || key || '-'});}
async function notifyAssigned(r,u) {await deliver('assigned',r,u);}
async function notifyDiagnosisReady(r,u) {await deliver('diagnosis',r,u);}
async function notifyApprovalDecision(r,u) {await deliver('approval',r,u || adminRecipient());}
async function notifyRepairReport(r,u) {await deliver('report',r,u);}
async function notifyPaymentSubmitted(r,u) {await deliver('payment_submitted',r,u);await deliver('payment_submitted',r,adminRecipient());}
async function notifyPaymentConfirmed(r,u) {await deliver('payment_confirmed',r,u);}
async function notifyCancelledRefund(r,u) {await deliver('refund',r,u);}
module.exports={notifyNewTicket,notifyStatusChange,notifyWorkStatusChange,notifyInboundArrived,notifyTrackingException,notifyAssigned,notifyDiagnosisReady,notifyApprovalDecision,notifyRepairReport,notifyPaymentSubmitted,notifyPaymentConfirmed,notifyCancelledRefund,formatWorkStatus};
