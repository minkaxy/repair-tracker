// Isolated integration test: never opens the installed application's database.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

test('queue, social channels, payment/tracking lifecycle and legacy migration', async () => {
  const root = path.resolve(__dirname, '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-test-'));
  for (const file of ['server.js', 'update-routes.js', 'update-core.js', 'app-version.json', 'display_settings.js', 'line_menu.js', 'line_menu_pages.js', 'email_verification.js', 'db.js', 'restore.js', 'notify.js', 'message_templates.js', 'notifications.js', 'line_webhook.js', 'tracking.js', 'views', 'public']) {
    fs.cpSync(path.join(root, file), path.join(dir, file), { recursive: true });
  }
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  fs.mkdirSync(path.join(dir, 'data'));
  const { db } = require(path.join(dir, 'db.js'));
  db.prepare('INSERT INTO users (email,password_hash,first_name,last_name,phone,role) VALUES (?,?,?,?,?,?)')
    .run('test@example.invalid', bcrypt.hashSync('test-password', 4), 'Test', 'Admin', '0', 'admin');
  const insert = db.prepare("INSERT INTO repairs (ticket_no,user_id,first_name,last_name,phone,address,issue,return_address,repair_fee) VALUES (?,1,'Test','Customer','0','Address',?,'Return',100)");
  for (let i=1; i<=23; i++) insert.run('TEST-'+i, 'Long issue '.repeat(80));
  // Simulate legacy paid rows before this release's triggers existed.
  db.exec('DROP TRIGGER repairs_paid_lifecycle_update; DROP TRIGGER repairs_paid_lifecycle_insert;');
  db.prepare("UPDATE repairs SET payment_status='confirmed', status='shipped',tracking_no='LEGACY' WHERE id=1").run();
  db.prepare("UPDATE repairs SET payment_status='confirmed', status='completed',tracking_no=NULL WHERE id=2").run();
  const server = spawn(process.execPath, ['server.js'], { cwd:dir, env:{...process.env, PORT:'31987', TRACKING_POLL_INTERVAL_HOURS:'0', AFTERSHIP_API_KEY:'', SMTP_HOST:'', LINE_CHANNEL_ACCESS_TOKEN:''}, stdio:['ignore','pipe','pipe'] });
  let logs=''; server.stderr.on('data', x=> logs+=x); server.stdout.on('data', x=>logs+=x);
  try {
    await new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(new Error('Startup timeout: '+logs)),10000);
      server.stdout.on('data', x=>{if(String(x).includes('Repair tracker running')) {clearTimeout(timeout);resolve();}});
      server.on('exit',()=>{clearTimeout(timeout);reject(new Error(logs));});
    });
    let cookie='';
    async function request(url, data) {
      const res = await fetch('http://127.0.0.1:31987'+url, {method:data?'POST':'GET', redirect:'manual', headers:{cookie,...(data?{'Content-Type':'application/x-www-form-urlencoded'}:{})}, body:data?new URLSearchParams(data):undefined});
      if(res.headers.get('set-cookie')) cookie=res.headers.get('set-cookie').split(';')[0];
      const text=await res.text();
      assert.ok(res.status<500, `${url}: ${text}`);
      return {res,text};
    }
    const row=id=>db.prepare('SELECT * FROM repairs WHERE id=?').get(id);
    db.prepare("INSERT INTO site_settings(key,value) VALUES ('line_channel_secret','webhook-test-secret')").run();
    const webhookBody=JSON.stringify({events:[]});
    const webhookSig=require('node:crypto').createHmac('sha256','webhook-test-secret').update(webhookBody).digest('base64');
    let hook=await fetch('http://127.0.0.1:31987/line/webhook',{method:'POST',headers:{'Content-Type':'application/json','x-line-signature':'invalid'},body:webhookBody});
    assert.equal(hook.status,401);
    hook=await fetch('http://127.0.0.1:31987/line/webhook',{method:'POST',headers:{'Content-Type':'application/json','x-line-signature':webhookSig},body:webhookBody});
    assert.equal(hook.status,200);

    assert.equal(row(1).status,'completed'); assert.equal(row(2).status,'paid');
    await request('/login',{email:'test@example.invalid',password:'test-password'});
    const printDetails=await request('/repair/3/print-details');
    assert.equal(printDetails.res.status,200);assert.ok(printDetails.text.includes('data-field="issue"'));assert.ok(printDetails.text.includes('data-field="assignee"'));
    assert.ok((await request('/repair/3')).text.includes('/repair/3/print-details'));
    assert.equal((await request('/repair/999999/print-details')).res.status,404);
    let settings=await request('/admin/columns');
    assert.equal(settings.res.status,200);
    const csrf=settings.text.match(/name="csrf" value="([a-f0-9]+)"/)[1];
    const updatePage=await request('/admin/update');assert.equal(updatePage.res.status,200);assert.ok(updatePage.text.includes('1.1.2'));
    assert.equal((await request('/admin/update/source',{source:'https://example.com/update.json'})).res.status,403);
    assert.equal((await request('/admin/update/source',{source:'https://example.com/update.json',settings_token:csrf})).res.status,200);
    assert.equal(db.prepare("SELECT value FROM site_settings WHERE key='update_source'").get().value,'https://example.com/update.json');
    const core=require(path.join(dir,'update-core'));
    for(const name of ['package.json','package-lock.json'])fs.copyFileSync(path.join(root,name),path.join(dir,name));
    const uploadFiles=new Map(['server.js','db.js','launcher.js','update-core.js','update-routes.js','package.json','package-lock.json'].map(n=>[n,fs.readFileSync(path.join(root,n))]));
    uploadFiles.set('app-version.json',Buffer.from('{"version":"1.1.3"}'));
    uploadFiles.set('release.json',Buffer.from(JSON.stringify({app:'repair-tracker',version:'1.1.3',files:Object.fromEntries([...uploadFiles].map(([n,b])=>[n,core.hash(b)]))})));
    async function uploadZip(token,bytes){const form=new FormData();form.set('update_zip',new Blob([bytes]),'update.zip');const r=await fetch('http://127.0.0.1:31987/admin/update/upload?token='+token,{method:'POST',headers:{cookie},body:form});return {status:r.status,text:await r.text()};}
    assert.equal((await uploadZip('bad',core.zip(uploadFiles))).status,403);
    assert.ok((await uploadZip(csrf,Buffer.from('invalid'))).text.includes('ZIP ไม่ถูกต้อง'));
    assert.ok((await uploadZip(csrf,core.zip(uploadFiles))).text.includes('พร้อมติดตั้ง 1.1.3'));
    const installWithoutManager=await request('/admin/update/install',{settings_token:csrf});assert.ok(installWithoutManager.text.includes('ต้องเริ่มโปรแกรมด้วย'));

    // Receipt controls and endpoints require explicit staff authorization, refreshed per request.
    const staffId=Number(db.prepare('INSERT INTO users (email,password_hash,first_name,last_name,phone,role) VALUES (?,?,?,?,?,?)').run('cashier@example.invalid',bcrypt.hashSync('test-password',4),'Cashier','Staff','0','staff').lastInsertRowid);
    db.prepare('UPDATE repairs SET assigned_to=? WHERE id=22').run(staffId);
    db.prepare('UPDATE repairs SET repair_fee=NULL WHERE id=22').run();
    assert.equal(db.prepare('SELECT can_receive_payment FROM users WHERE id=?').get(staffId).can_receive_payment,0);
    assert.ok((await request('/repair/22/payment')).text.includes('/payment/receive'));
    assert.equal((await request('/repair/22/payment/receive',{})).res.status,403);
    const adminCookie=cookie;
    cookie='';
    await request('/login',{email:'cashier@example.invalid',password:'test-password'});
    const staffCookie=cookie;
    assert.equal((await request('/admin/update')).res.status,403);
    assert.equal((await request('/admin/update/source',{settings_token:csrf,source:'https://other.example/update.json'})).res.status,403);

    let page=await request('/repair/22/payment');
    assert.ok(!page.text.includes('/payment/receive'));
    assert.ok(!(await request('/repair/22/report')).text.includes('/report/mark-paid'));
    for(const route of ['payment/claim','payment/receive','payment/confirm','payment/reject','report/mark-paid']) assert.equal((await request('/repair/22/'+route,{})).res.status,403);
    assert.equal((await request('/admin/users/'+staffId+'/payment-permission',{can_receive_payment:'1'})).res.status,403);
    // Use the existing admin session to grant permission while staff remains logged in.
    cookie=adminCookie;
    assert.equal((await request('/admin/users/'+staffId+'/payment-permission',{settings_token:'bad',can_receive_payment:'1'})).res.status,403);
    assert.equal((await request('/admin/users/'+staffId+'/payment-permission',{settings_token:csrf,can_receive_payment:'1'})).res.status,302);
    cookie=staffCookie;
    page=await request('/repair/22/payment');
    assert.ok(page.text.includes('/payment/receive'));
    const staffToken=page.text.match(/name="settings_token" value="([a-f0-9]+)"/)[1];
    const userCount=db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    const walkPage=await request('/repair/new?walk_in=1');assert.equal(walkPage.res.status,200);
    assert.ok(walkPage.text.includes('รับงานลูกค้า Walk-in'));
    fs.writeFileSync('/tmp/walk-in-rendered.html',walkPage.text);
    assert.ok(!walkPage.text.includes('value="Cashier"'));
    const walkData={is_walk_in:'1',settings_token:staffToken,walk_in_email:'walk@example.invalid',first_name:'Walk Customer',phone:'0812345678',issue:'เครื่องเปิดไม่ติด',contact_source:'saved',return_source:'saved'};
    assert.equal((await request('/repair/new',{...walkData,settings_token:'bad'})).res.status,403);
    const beforeWalk=db.prepare('SELECT COUNT(*) AS n FROM repairs').get().n;
    assert.equal((await request('/repair/new',{...walkData,walk_in_email:'bad@@email'})).res.status,400);
    const noAddress=await request('/repair/new',{...walkData,return_shipping_method:'standard',return_address:''});assert.equal(noAddress.res.status,200);assert.ok(noAddress.text.includes('กรุณากรอกข้อมูล'));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM repairs').get().n,beforeWalk);
    const shipped=await request('/repair/new',{...walkData,return_shipping_method:'standard',return_address:'Customer 123 Road'});assert.equal(shipped.res.status,302);
    const shippedId=Number(shipped.res.headers.get('location').split('/').pop());assert.equal(row(shippedId).return_shipping_method,'standard');assert.equal(row(shippedId).return_address,'Customer 123 Road');db.prepare('DELETE FROM repairs WHERE id=?').run(shippedId);
    let walkResult=await request('/repair/new',walkData);assert.equal(walkResult.res.status,302);
    const walkId=Number(walkResult.res.headers.get('location').split('/').pop());
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n,userCount);
    assert.equal(row(walkId).is_walk_in,1);assert.equal(row(walkId).first_name,'Walk Customer');assert.equal(row(walkId).assigned_to,staffId);
    assert.equal(row(walkId).return_address,'รับสินค้าคืนที่ร้าน');assert.equal(row(walkId).return_shipping_method,'pickup');assert.equal(row(walkId).walk_in_email,'walk@example.invalid');
    assert.equal((await request('/repair/'+walkId)).res.status,200);
    db.prepare('UPDATE repairs SET assigned_to=1 WHERE id=?').run(walkId);
    assert.equal((await request('/repair/'+walkId)).res.status,403);
    db.prepare('UPDATE repairs SET assigned_to=? WHERE id=?').run(staffId,walkId);
    assert.equal((await request('/repair/'+walkId+'/payment/receive',{settings_token:staffToken,received_amount:'350'})).res.status,302);
    assert.equal(row(walkId).status,'completed');
    db.prepare("UPDATE users SET role='customer' WHERE id=?").run(staffId);
    assert.equal((await request('/repair/new?walk_in=1')).res.status,403);
    assert.equal((await request('/repair/new',walkData)).res.status,403);
    assert.equal((await request('/repair/'+walkId)).res.status,403);
    db.prepare("UPDATE users SET role='staff' WHERE id=?").run(staffId);
    db.prepare('DELETE FROM repairs WHERE id=?').run(walkId);

    assert.equal((await request('/repair/23/payment/receive',{settings_token:staffToken})).res.status,403);
    for (const received_amount of ['', '-1', '0', 'abc', '1.123', 'Infinity']) {
      assert.equal((await request('/repair/22/payment/receive',{settings_token:staffToken,received_amount})).res.status,400);
      assert.equal(row(22).payment_status,'unpaid');
    }
    assert.equal((await request('/repair/22/payment/receive',{settings_token:staffToken,received_amount:'250.50'})).res.status,302);
    assert.equal(row(22).payment_confirmed_by,staffId);
    assert.equal(row(22).payment_status,'confirmed');
    assert.equal(row(22).status,'completed');assert.equal(row(22).tracking_no,null);assert.equal(row(22).repair_fee,250.50);
    assert.ok(!(await request('/dashboard?page_size=100')).text.includes('href="/repair/22"'));
    assert.ok((await request('/reports?status=completed')).text.includes('href="/repair/22"'));
    await request('/repair/22/payment/tracking',{tracking_no:''});assert.equal(row(22).status,'completed');
    require('node:child_process').execFileSync(process.execPath,['-e',"require('./db.js')"],{cwd:dir});
    assert.equal(row(22).status,'completed');

    const confirmedAt=row(22).payment_confirmed_at;
    assert.equal((await request('/repair/22/payment/confirm',{settings_token:staffToken})).res.status,302);
    assert.equal(row(22).payment_confirmed_at,confirmedAt);
    db.prepare("UPDATE repairs SET payment_status='submitted',payment_confirmed_at=NULL,payment_confirmed_by=NULL WHERE id=22").run();
    page=await request('/repair/22/payment');assert.ok(page.text.includes('/payment/confirm'));
    assert.equal((await request('/repair/22/payment/confirm',{settings_token:staffToken})).res.status,302);
    assert.equal(row(22).payment_confirmed_by,staffId);

    cookie=adminCookie;
    assert.equal((await request('/admin/users/'+staffId+'/payment-permission',{settings_token:csrf})).res.status,302);
    cookie=staffCookie;
    assert.equal((await request('/repair/22/payment/confirm',{settings_token:staffToken})).res.status,403);
    assert.ok(!(await request('/repair/22/report')).text.includes('/report/mark-paid'));
    cookie=adminCookie;
    assert.equal((await request('/repair/21/payment/claim',{claim_note:'Warranty'})).res.status,403);
    assert.equal((await request('/repair/21/payment/claim',{settings_token:csrf,claim_note:''})).res.status,400);
    assert.equal((await request('/repair/21/payment/claim',{settings_token:csrf,claim_note:'Warranty repair'})).res.status,302);
    assert.equal(row(21).payment_status,'claimed');assert.equal(row(21).repair_fee,0);assert.equal(row(21).status,'completed');assert.equal(row(21).claim_recorded_by,1);assert.equal(row(21).payment_confirmed_at,null);
    assert.ok((await request('/repair/21/payment')).text.includes('Warranty repair'));
    await request('/repair/21/payment/receive',{settings_token:csrf,received_amount:'100'});
    assert.equal(row(21).payment_status,'claimed');assert.equal(row(21).repair_fee,0);
    assert.equal((await request('/repair/21/payment/reject',{settings_token:csrf})).res.status,400);
    await request('/repair/21/payment/tracking',{tracking_no:'CLAIM-TRACK'});assert.equal(row(21).status,'completed');
    await request('/repair/21/payment/tracking',{tracking_no:''});assert.equal(row(21).status,'completed');
    db.prepare("UPDATE repairs SET payment_status='unpaid',payment_closes_job=0,status='received',repair_fee=100,claim_note=NULL,claim_recorded_at=NULL,claim_recorded_by=NULL WHERE id=21").run();
    db.prepare('UPDATE repairs SET repair_fee=NULL WHERE id=23').run();
    assert.equal((await request('/repair/23/payment/receive',{settings_token:csrf,received_amount:'123',tracking_no:'OPTIONAL-23',carrier:'Flash Express'})).res.status,302);
    assert.equal(row(23).status,'completed');assert.equal(row(23).tracking_no,'OPTIONAL-23');assert.equal(row(23).payment_confirmed_by,1);
    assert.equal((await request('/repair/23/payment/receive',{settings_token:csrf,received_amount:'999'})).res.status,302);
    assert.equal(row(23).repair_fee,123);
    db.prepare("UPDATE repairs SET payment_status='unpaid',status='cancelled' WHERE id=22").run();
    assert.equal((await request('/repair/22/payment/receive',{settings_token:csrf})).res.status,400);
    db.prepare("UPDATE repairs SET status='received',repair_fee=0 WHERE id=22").run();
    assert.equal((await request('/repair/22/payment/receive',{settings_token:csrf})).res.status,400);
    db.prepare("UPDATE repairs SET payment_status='unpaid',payment_closes_job=0,status='received',repair_fee=100,tracking_no=NULL,carrier=NULL,payment_confirmed_at=NULL,payment_confirmed_by=NULL WHERE id=23").run();
    assert.equal((await request('/admin/settings/line/auto-reply',{settings_token:'bad',enabled:'on',text:'test'})).res.status,403);
    assert.equal((await request('/admin/settings/line/auto-reply',{settings_token:csrf,enabled:'on',text:''})).res.status,400);
    assert.equal((await request('/admin/settings/line/auto-reply',{settings_token:csrf,enabled:'on',text:'ขอบคุณ <script>test</script>'})).res.status,302);
    const autoPage=await request('/admin/settings');assert.equal(autoPage.res.status,200);assert.ok(autoPage.text.includes('ขอบคุณ &lt;script&gt;test&lt;/script&gt;'));
    assert.equal(db.prepare("SELECT value FROM site_settings WHERE key='line_auto_reply_enabled'").get().value,'true');
    assert.equal((await request('/admin/settings/line/auto-reply',{settings_token:csrf,text:'ขอบคุณ'})).res.status,302);
    assert.equal(db.prepare("SELECT value FROM site_settings WHERE key='line_auto_reply_enabled'").get().value,'false');
    assert.equal((await request('/admin/columns',{csrf:'bad',queue:'ticket',reports:'social'})).res.status,403);
    assert.equal((await request('/admin/columns',{csrf,queue:'ticket',reports:'social'})).res.status,302);
    let table=await request('/dashboard');assert.ok(!table.text.includes('<th>ช่องทาง Social</th>'));assert.ok(table.text.includes('<th>เลข Ticket</th>'));
    table=await request('/reports');assert.ok(table.text.includes('<th>ช่องทาง Social</th>'));assert.ok(!table.text.includes('<th>เลข Ticket</th>'));
    assert.equal((await request('/admin/columns',{csrf,queue:'unknown',reports:'social'})).res.status,400);
    const d=require(path.join(dir,'display_settings.js'));
    db.prepare('DELETE FROM site_settings WHERE key IN (?,?)').run('columns_queue','columns_reports');
    assert.equal((await request('/admin/line-menu')).res.status,200);
    const rawPng=require('./menu-image')();
    const form=new FormData();form.set('csrf',csrf);form.set('action','save');form.set('bar','เมนู');for(let i=0;i<4;i++){form.set('name'+i,'ช่อง '+i);form.set('detail'+i,'ข้อความ '+i);}form.set('image',new Blob([rawPng],{type:'image/png'}),'menu.png');
    let savedMenu=await fetch('http://127.0.0.1:31987/admin/line-menu',{method:'POST',headers:{cookie},body:form,redirect:'manual'});assert.equal(savedMenu.status,302);
    assert.ok((await request('/admin/line-menu')).text.includes('ข้อความ 3'));
    form.set('image',new Blob(['invalid'],{type:'image/png'}),'bad.png');savedMenu=await fetch('http://127.0.0.1:31987/admin/line-menu',{method:'POST',headers:{cookie},body:form,redirect:'manual'});assert.equal(savedMenu.status,400);

    const rawJpeg=require('jpeg-js').encode({width:1200,height:810,data:Buffer.alloc(1200*810*4,190)},80).data;
    form.set('image',new Blob([rawJpeg],{type:'image/jpeg'}),'menu.jpg');
    form.set('background',new Blob([rawJpeg],{type:'image/jpeg'}),'background.jpg');
    for(let i=0;i<4;i++)form.set('menu_action'+i,i===3?'user_id':'reply');
    form.set('detail3','');
    const styleFields={title_background:'on',title_background_color:'#123456',title_opacity:'65',title_font:'Tahoma',title_size:'64',title_weight:'700',title_color:'#abcdef',title_outline_color:'#654321',title_outline_width:'4'};
    for(const [key,value] of Object.entries(styleFields))form.set(key,value);
    savedMenu=await fetch('http://127.0.0.1:31987/admin/line-menu',{method:'POST',headers:{cookie},body:form,redirect:'manual'});assert.equal(savedMenu.status,302);
    const menuDraft=JSON.parse(db.prepare('SELECT value FROM site_settings WHERE key=?').get('line_menu_draft').value);
    assert.equal(menuDraft.items[3].action,'user_id');
    assert.deepEqual(menuDraft.style,{background:true,backgroundColor:'#123456',opacity:65,font:'Tahoma',size:64,weight:'700',color:'#abcdef',outlineColor:'#654321',outlineWidth:4});
    const styledPage=(await request('/admin/line-menu')).text;
    assert.ok(styledPage.includes('value="Tahoma" selected'));assert.ok(styledPage.includes('name="title_background" checked'));assert.ok(styledPage.includes('name="title_color" value="#abcdef"'));
    form.set('title_outline_width','99');
    let styleSave=await fetch('http://127.0.0.1:31987/admin/line-menu',{method:'POST',headers:{cookie},body:form,redirect:'manual'});assert.equal(styleSave.status,400);
    assert.equal(JSON.parse(db.prepare('SELECT value FROM site_settings WHERE key=?').get('line_menu_draft').value).style.outlineWidth,4);
    form.set('title_outline_width','0');form.delete('title_background');
    styleSave=await fetch('http://127.0.0.1:31987/admin/line-menu',{method:'POST',headers:{cookie},body:form,redirect:'manual'});assert.equal(styleSave.status,302);
    const noBackground=JSON.parse(db.prepare('SELECT value FROM site_settings WHERE key=?').get('line_menu_draft').value);
    assert.equal(noBackground.style.background,false);assert.equal(noBackground.style.outlineWidth,0);

    assert.ok((await request('/admin/line-menu')).text.includes('value="user_id" selected'));
    assert.ok(menuDraft.image.endsWith('.jpg'));assert.ok(menuDraft.background.endsWith('.jpg'));
    const loadedImage=await fetch('http://127.0.0.1:31987/branding/'+menuDraft.background,{headers:{cookie}});
    assert.equal(loadedImage.status,200);assert.match(loadedImage.headers.get('content-type'),/image\/jpeg/);
    assert.deepEqual(Buffer.from(await loadedImage.arrayBuffer()),rawJpeg);

    let result=await request('/dashboard?page_size=5');
    assert.equal((result.text.match(/class="ticket-no"/g)||[]).length,5);
    assert.ok(result.text.includes('ทั้งหมด 22 งาน'));
    assert.ok(result.text.includes('href="/repair/23"'));
    result=await request('/dashboard?page=999');
    assert.ok(result.text.includes('หน้า 5 / 5'));
    assert.equal((result.text.match(/class="ticket-no"/g)||[]).length,2);
    result=await request('/dashboard?page=-1&page_size=0');
    assert.equal((result.text.match(/class="ticket-no"/g)||[]).length,5);
    for(const url of ['/repair/new','/repair/3','/repair/3/edit','/repair/3/report','/repair/3/payment','/reports']) await request(url);
    const fields={first_name:'Social',last_name:'Customer',phone:'123',address:'Address',return_address:'Return',issue:'Issue',social_contact_name:'ลูกค้า <Test> @contact',social_channel:'other',social_other:'Website <script>alert(1)</script>'};
    await request('/repair/new',fields);
    const id=db.prepare('SELECT max(id) id FROM repairs').get().id;
    assert.equal(row(id).social_channel,'other'); assert.equal(row(id).social_contact_name,'ลูกค้า <Test> @contact');
    result=await request('/repair/'+id); assert.ok(result.text.includes('&lt;script&gt;')); assert.ok(result.text.includes('ลูกค้า &lt;Test&gt; @contact'));
    result=await request('/repair/'+id+'/edit'); assert.ok(result.text.includes('value="ลูกค้า &lt;Test&gt; @contact"'));
    await request('/repair/'+id+'/edit',{...fields,social_channel:'facebook',status:'received'});
    assert.equal(row(id).social_channel,'facebook'); assert.equal(row(id).social_other,null);
    result=await request('/reports?social_channel=facebook'); assert.ok(result.text.includes('สรุปผล (1 รายการ)'));
    result=await request('/reports/export?social_channel=facebook'); assert.ok(result.text.includes('Facebook')); assert.ok(result.text.includes('ช่องทาง Social')); assert.ok(result.text.includes('ลูกค้า <Test> @contact'));
    await request('/repair/3/report/mark-paid',{settings_token:csrf}); assert.equal(row(3).status,'paid');
    await request('/repair/3/payment/tracking',{tracking_no:'   '}); assert.equal(row(3).status,'paid');
    await request('/repair/3/payment/tracking',{tracking_no:' TRACK-3 ',carrier:'Flash Express'}); assert.equal(row(3).status,'completed');
    assert.equal(row(3).tracking_no,'TRACK-3'); assert.ok(row(3).outbound_tracking_filled_at);
    result=await request('/dashboard?page_size=100'); assert.ok(!result.text.includes('href="/repair/3"'));
    result=await request('/reports?status=completed'); assert.ok(result.text.includes('href="/repair/3"'));
    await request('/repair/4/payment/confirm',{settings_token:csrf}); assert.equal(row(4).status,'completed');
    await request('/repair/4/edit',{...fields,status:'in_repair',tracking_no:'TRACK-4'}); assert.equal(row(4).status,'completed');
    await request('/repair/4/edit',{...fields,status:'completed',tracking_no:''}); assert.equal(row(4).status,'completed');
    result=await request('/repair/4/payment/reject',{settings_token:csrf}); assert.equal(result.res.status,400); assert.equal(row(4).payment_status,'confirmed');
    await request('/repair/4/edit',{...fields,status:'cancelled_refunded',tracking_no:'TRACK-4'}); assert.equal(row(4).status,'cancelled_refunded'); assert.equal(row(4).payment_status,'refunded');
    db.prepare("UPDATE repairs SET tracking_no='TRACK-5' WHERE id=5").run();
    await request('/repair/5/payment/confirm',{settings_token:csrf}); assert.equal(row(5).status,'completed');
    result=await request('/repair/6/payment/tracking',{tracking_no:'BLOCK'}); assert.equal(result.res.status,400);
    // Customer edit and visibility: completed history remains visible to its owner.
    await request('/register',{email:'owner@example.invalid',confirm_email:'owner@example.invalid',password:'test-password',first_name:'Owner',last_name:'User',phone:'1'});
    assert.equal(db.prepare("SELECT account_active FROM users WHERE email='owner@example.invalid'").get().account_active,0);
    await request('/login',{email:'owner@example.invalid',password:'test-password'});
    const resendPage=await request('/email/resend?email=owner%40example.invalid');
    assert.equal(resendPage.res.status,200);assert.ok(resendPage.text.includes('value="owner@example.invalid"'));
    const resendCsrf=resendPage.text.match(/name="settings_token" value="([^"]+)"/)[1];
    assert.ok((await request('/login')).text.includes('ส่ง E-mail ยืนยันตัวตนใหม่'));
    assert.ok((await request('/email/confirm?token=invalid')).text.includes('href="/email/resend"'));
    assert.equal((await request('/email/resend',{email:'owner@example.invalid',password:'test-password'})).res.status,403);
    assert.equal((await request('/email/resend',{settings_token:resendCsrf,email:'owner@example.invalid',password:'wrong'})).res.status,400);
    const failedResend=await request('/email/resend',{settings_token:resendCsrf,email:'owner@example.invalid',password:'test-password'});
    assert.equal(failedResend.res.status,400);assert.ok(failedResend.text.includes('SMTP'));assert.ok(!failedResend.text.includes('value="test-password"'));
    assert.equal(db.prepare("SELECT account_active FROM users WHERE email='owner@example.invalid'").get().account_active,0);
    // Transport is intentionally not configured here; activation service is tested separately.
    const activationToken='a'.repeat(64);
    db.prepare("UPDATE users SET pending_email=email,email_token_old_email=email,email_token_hash=?,email_token_expires=? WHERE email='owner@example.invalid'").run(require('node:crypto').createHash('sha256').update(activationToken).digest('hex'),Date.now()+60000);
    result=await request('/email/confirm?token='+activationToken);assert.equal(db.prepare("SELECT account_active FROM users WHERE email='owner@example.invalid'").get().account_active,0);
    const activationCsrf=result.text.match(/name="settings_token" value="([^"]+)"/)[1];
    result=await request('/email/confirm',{token:activationToken,settings_token:activationCsrf});assert.equal(result.res.status,200);
    result=await request('/email/confirm',{token:activationToken,settings_token:activationCsrf});assert.equal(result.res.status,400);

    await request('/login',{email:'owner@example.invalid',password:'test-password'});
    await request('/repair/new',{...fields,social_channel:'line'});
    const ownerId=db.prepare('SELECT max(id) id FROM repairs').get().id;
    await request('/repair/'+ownerId+'/edit',{...fields,social_channel:'tiktok'}); assert.equal(row(ownerId).social_channel,'tiktok'); assert.equal(row(ownerId).social_contact_name,'ลูกค้า <Test> @contact');
    await request('/repair/'+ownerId+'/edit',{...fields,social_channel:''}); assert.equal(row(ownerId).social_contact_name,null);
    result=await request('/dashboard'); assert.ok(!result.text.includes('TEST-'));
    db.prepare("UPDATE repairs SET payment_status='confirmed',tracking_no='DONE' WHERE id=?").run(ownerId);
    result=await request('/dashboard'); assert.ok(result.text.includes('href="/repair/'+ownerId+'"'));
    result=await request('/repair/3'); assert.equal(result.res.status,403);
    assert.equal((await request('/repair/3/print-details')).res.status,403);
    db.prepare('UPDATE repairs SET report_summary=? WHERE id=?').run('PRIVATE_UNSENT_REPORT',ownerId);
    const ownerPrint=await request('/repair/'+ownerId+'/print-details');assert.equal(ownerPrint.res.status,200);
    assert.ok(!ownerPrint.text.includes('PRIVATE_UNSENT_REPORT'));assert.ok(!ownerPrint.text.includes('data-field="assignee"'));

    assert.equal((await request('/admin/settings/line/auto-reply',{settings_token:csrf,enabled:'on',text:'test'})).res.status,403);
    // Restore is Admin-only, checks confirmation/token, and clears existing sessions.
    result=await request('/admin/backup/restore',{}); assert.equal(result.res.status,403);
    await request('/login',{email:'test@example.invalid',password:'test-password'});
    const restoreSession=cookie;
    cookie='';
    await request('/login',{email:'test@example.invalid',password:'test-password'});
    const otherSession=cookie;
    cookie=restoreSession;
    result=await request('/admin/notifications');
    assert.equal(result.res.status,200);
    const settingsToken=result.text.match(/name="settings_token" value="([^"]+)"/)[1];
    result=await request('/profile',{section:'account',settings_token:settingsToken,first_name:'Renamed',last_name:'Admin',email:'test@example.invalid',confirm_email:'test@example.invalid',current_password:'wrong'});assert.ok(result.text.includes('รหัสผ่านปัจจุบันไม่ถูกต้อง'));
    result=await request('/profile',{section:'account',settings_token:settingsToken,first_name:'Renamed',last_name:'Admin',email:'test@example.invalid',confirm_email:'test@example.invalid',current_password:'test-password'});assert.equal(db.prepare('SELECT first_name FROM users WHERE id=1').get().first_name,'Renamed');
    result=await request('/profile');assert.ok(result.text.includes('ข้อมูลติดต่อเริ่มต้น'));assert.ok(result.text.includes('ข้อมูลส่งกลับเริ่มต้น'));
    result=await request('/profile',{section:'contact',settings_token:settingsToken,first_name:'Default',last_name:'Contact',phone:'12345',address:'Saved contact address',social_channel:'line',social_contact_name:'Saved Social'});assert.equal(result.res.status,200);
    result=await request('/profile',{section:'shipping',settings_token:settingsToken,return_address:'Receiver 555 Saved return address',return_shipping_method:'dropoff',return_preferred_dropoff_carrier:'Flash Express'});assert.equal(result.res.status,200);
    result=await request('/profile',{section:'line',settings_token:settingsToken,line_user_id:''});assert.equal(result.res.status,200);
    result=await request('/repair/new');assert.ok(result.text.includes('name="contact_source"'));assert.ok(result.text.includes('Receiver 555 Saved return address'));
    await request('/repair/new',{contact_source:'saved',return_source:'saved',issue:'Default settings test',first_name:'Tampered'});
    const savedTicket=db.prepare('SELECT * FROM repairs ORDER BY id DESC LIMIT 1').get();
    assert.equal(savedTicket.first_name,'Default');assert.equal(savedTicket.address,'Saved contact address');assert.equal(savedTicket.social_contact_name,'Saved Social');assert.equal(savedTicket.return_shipping_method,'dropoff');assert.equal(savedTicket.return_preferred_dropoff_carrier,'Flash Express');
    await request('/repair/new',{...fields,contact_source:'manual',return_source:'manual',return_address:'Manual return',return_shipping_method:'standard'});
    const manualTicket=db.prepare('SELECT * FROM repairs ORDER BY id DESC LIMIT 1').get();assert.equal(manualTicket.first_name,fields.first_name);assert.equal(manualTicket.return_address,'Manual return');
    assert.equal(db.prepare('SELECT address FROM users WHERE id=1').get().address,'Receiver 555 Saved return address');
    await request('/profile',{section:'shipping',settings_token:settingsToken,return_address:'Changed default',return_shipping_method:'standard'});
    assert.equal(row(savedTicket.id).return_address,'Receiver 555 Saved return address');

    async function saveOa(id,mode='auto',file=null,token=settingsToken) {
      const form=new FormData();form.set('settings_token',token);form.set('line_oa_id',id);form.set('line_oa_name','ร้านทดสอบ');form.set('line_oa_qr_mode',mode);
      if(file)form.set('line_oa_qr',new Blob([file],{type:'image/png'}),'qr.png');
      const response=await fetch('http://127.0.0.1:31987/admin/settings/line/oa',{method:'POST',headers:{cookie},body:form,redirect:'manual'});
      return {status:response.status,text:await response.text()};
    }
    assert.equal((await saveOa('728ljudx')).status,302);
    result=await request('/profile');assert.ok(result.text.includes('https://line.me/R/ti/p/%40728ljudx'));
    let qr=await fetch('http://127.0.0.1:31987/line/oa-qr.png');assert.equal(qr.status,200);assert.ok(qr.headers.get('content-type').includes('image/png'));
    const qrBytes=Buffer.from(await qr.arrayBuffer());assert.equal(qrBytes[0],137);
    assert.equal((await saveOa('https://evil.invalid')).status,400);
    assert.equal((await saveOa('@new','upload',Buffer.from('not png'))).status,400);
    assert.equal((await saveOa('@new','auto',null,'wrong')).status,400);
    assert.equal((await saveOa('@728ljudx','upload',qrBytes)).status,302);
    result=await request('/profile');assert.ok(result.text.includes('/branding/line-oa-'));
    assert.equal(db.prepare("SELECT value FROM site_settings WHERE key='line_oa_id'").get().value,'@728ljudx');

    result=await request('/admin/notifications/website',{settings_token:settingsToken,protocol:'https',website_address:'repair.example.com:8443'});
    assert.equal(result.res.status,200);
    result=await request('/admin/notifications/website',{settings_token:settingsToken,protocol:'ftp',website_address:'bad.example.com'});
    assert.equal(result.res.status,400);
    const messageFields={settings_token:settingsToken,event:'report',subject:'แจ้ง {{ticket_no}}',email:'เรียน {{customer_name}} {{payment_url}}',line:'{{detail_url}}'};
    result=await request('/admin/notifications/template',{...messageFields,action:'preview'});
    assert.equal(result.res.status,200);assert.ok(result.text.includes('https://repair.example.com:8443/repair/123/payment'));
    assert.equal(db.prepare("SELECT value FROM site_settings WHERE key='message_report_email'").get(),undefined);
    result=await request('/admin/notifications/template',{...messageFields,action:'save'}); assert.equal(result.res.status,200);
    assert.equal(db.prepare("SELECT value FROM site_settings WHERE key='message_report_email'").get().value,messageFields.email);
    result=await request('/admin/notifications/template',{...messageFields,email:'{{unknown}}',action:'save'});assert.equal(result.res.status,400);
    result=await request('/admin/notifications/template',{...messageFields,action:'reset'});assert.equal(result.res.status,200);
    result=await request('/admin/settings');
    assert.ok(result.text.includes('Restore Backup Database'));
    const token=result.text.match(/name="restore_token" value="([^"]+)"/)[1];
    const snapshot=path.join(dir,'snapshot.db');
    await db.backup(snapshot);
    const bytes=fs.readFileSync(snapshot);
    async function uploadBackup(buffer, suppliedToken=token) {
      const form=new FormData();
      form.set('restore_token',suppliedToken); form.set('confirm_restore','yes');
      form.set('database_backup',new Blob([buffer]),'backup.db');
      const response=await fetch('http://127.0.0.1:31987/admin/backup/restore',{method:'POST',headers:{cookie},body:form,redirect:'manual'});
      return {status:response.status,text:await response.text()};
    }
    assert.equal((await uploadBackup(bytes,'bad-token')).status,400);
    assert.equal((await uploadBackup(Buffer.from('not a database'))).status,400);
    const oldIssue=row(3).issue;
    db.prepare("UPDATE repairs SET issue='changed after backup' WHERE id=3").run();
    const restored=await uploadBackup(bytes);
    assert.equal(restored.status,200,restored.text);
    assert.ok(restored.text.includes('กู้คืนฐานข้อมูลสำเร็จ'));
    assert.equal(row(3).issue,oldIssue);
    const safety=fs.readdirSync(path.join(dir,'data/backups')).find(x=>x.startsWith('before-restore-'));
    const safetyDb=new Database(path.join(dir,'data/backups',safety),{readonly:true});
    assert.equal(safetyDb.prepare('SELECT issue FROM repairs WHERE id=3').get().issue,'changed after backup'); safetyDb.close();
    assert.equal(fs.readdirSync(path.join(dir,'data/restore-temp')).length,0);
    cookie=otherSession;
    result=await request('/admin/settings'); assert.equal(result.res.status,302);
    await request('/login',{email:'test@example.invalid',password:'test-password'});
    result=await request('/admin/settings'); assert.equal(result.res.status,200);

  } finally {
    server.kill(); await new Promise(resolve=>server.once('exit',resolve)); db.close(); fs.rmSync(dir,{recursive:true,force:true});
  }
});
