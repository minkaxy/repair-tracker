const crypto = require('crypto');
function createLineWebhook({ getConfig, reply, record=()=>{}, menuReply=()=>null, hasReceivedId, markReceivedId, getAutoReply=()=>({enabled:false,text:''}) }) {
  const seen = new Map(), received = new Set(), queues = new Map();
  hasReceivedId ||= id=>received.has(id);
  markReceivedId ||= id=>received.add(id);
  const idText=id=>`LINE User ID ของคุณคือ:\n${id}\n\nนำไปวางในหน้า "ตั้งค่า → การแจ้งเตือน LINE" บนเว็บแจ้งซ่อม เพื่อรับการแจ้งเตือนสถานะงานซ่อมผ่าน LINE\n\nขออีกครั้งได้ด้วยปุ่ม "ขอ User ID" หรือพิมพ์ "ขอ User ID"`;

  return (req,res)=>{
    const {secret}=getConfig();
    if(!secret) return res.status(503).json({error:'LINE channel secret is not configured'});
    const signature=req.headers['x-line-signature'];
    if(!Buffer.isBuffer(req.body) || typeof signature!=='string') return res.status(401).json({error:'Missing signature'});
    const expected=crypto.createHmac('sha256',secret).update(req.body).digest('base64');
    const provided=Buffer.from(signature);
    if(provided.length!==Buffer.byteLength(expected) || !crypto.timingSafeEqual(provided,Buffer.from(expected))) return res.status(401).json({error:'Invalid signature'});
    let payload;
    try {payload=JSON.parse(req.body.toString('utf8'));}catch{return res.status(400).json({error:'Invalid JSON'});}
    if(!payload || !Array.isArray(payload.events)) return res.status(400).json({error:'Invalid events'});
    record('line_webhook_last', {at:new Date().toISOString(),events:payload.events.length,status:'signature verified'});
    res.status(200).end();
    for(const [key,time] of seen) if(Date.now()-time>86400000) seen.delete(key);
    for(const event of payload.events) {
      // Don't disclose personal IDs to group/room chats. Only private chats may receive personal IDs.
      if(!event) continue;
      const receivedAt=Date.now();
      const diagnostic=(outcome,details={})=>{
        // Keep tokens, user IDs and message/postback contents out of diagnostic storage.
        try { record('line_reply_last',{at:new Date().toISOString(),outcome,eventType:event.type,
          eventId:event.webhookEventId,redelivery:!!event.deliveryContext?.isRedelivery,
          elapsedMs:Date.now()-receivedAt,...details}); } catch { /* diagnostics must not prevent replies */ }
      };
      if(!['message','follow','postback'].includes(event.type)) {diagnostic('skipped',{reason:'unsupported_event'});continue;}
      if(event.mode==='standby') {diagnostic('skipped',{reason:'standby'});continue;}
      if(event.source?.type!=='user' || !event.source.userId) {diagnostic('skipped',{reason:'not_private_chat'});continue;}
      if(!event.replyToken) {diagnostic('skipped',{reason:'missing_reply_token'});continue;}
      const key=event.webhookEventId || event.replyToken;
      if(seen.has(key)) {diagnostic('skipped',{reason:'duplicate_event'});continue;}
      seen.set(key,Date.now());
      if(seen.size>10000) seen.delete(seen.keys().next().value);
      // Follow/unblock is not a first chat message. Only reply in private chats.
      if(event.type==='follow') {diagnostic('skipped',{reason:'follow_waiting_for_first_message'});continue;}
      const id=event.source.userId;
      // Menu clicks have independent reply tokens; do not let a slow earlier request hold them up.
      const serial=event.type==='message';
      const work=(serial && queues.get(id)||Promise.resolve()).then(async()=>{
        const menuText=menuReply(event);
        const command=event.type==='message' && typeof event.message?.text==='string' && /^(ขอ\s*user\s*id|ขอไอดี|user\s*id|\/userid)$/i.test(event.message.text.trim());
        const explicit=command || (event.type==='postback' && event.postback?.data==='rt:userid') || menuText?.action==='user_id';
        if(event.type==='postback' && !menuText && !explicit) {diagnostic('skipped',{reason:'menu_action_has_no_reply'});return;}
        const first=event.type==='message' && !hasReceivedId(id);
        const includeId=explicit || first;
        const auto=getAutoReply();
        let text;
        if(includeId) text=idText(id)+(first && !explicit && auto.enabled && auto.text?'\n\n'+auto.text:'');
        else if(typeof menuText==='string') text=menuText;
        else if(event.type==='message' && auto.enabled) text=auto.text;
        if(!text) {diagnostic('skipped',{reason:'auto_reply_disabled_or_empty'});return;}
        const result=await reply(event.replyToken,text,{userIdMenu:true});
        diagnostic(result?.sent?'sent':'failed',{sent:!!result?.sent,status:result?.status,code:result?.code,requestId:result?.requestId,error:result?.error});
        if(result?.sent){if(includeId)markReceivedId(id);}
        else seen.delete(key);
      }).catch(()=>{seen.delete(key);diagnostic('failed',{error:'Unexpected reply failure'});});
      if(serial)queues.set(id,work);
      work.finally(()=>{if(queues.get(id)===work)queues.delete(id);});
    }
  };
}
module.exports={createLineWebhook};
