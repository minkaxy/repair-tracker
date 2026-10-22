# ตรวจ LINE Messaging API และ Webhook

## จุดที่แก้
- ตรวจ HMAC-SHA256 จาก raw body และเปรียบเทียบแบบ timing-safe ก่อนตอบสำเร็จ ไม่มี/ผิด signature ตอบ 401 ไม่มี Secret ตอบ 503
- Verify ที่ events ว่างและ signature ถูกต้องตอบ 200; JSON หรือ events ผิดรูปแบบตอบ 400
- ตอบกลับ User ID เฉพาะแชทส่วนตัว รองรับ message และ follow ไม่เปิดเผย ID ในกลุ่ม
- กัน webhookEventId ซ้ำในหน่วยความจำ สูงสุด 10,000 รายการ/24 ชั่วโมง (รีสตาร์ตแล้วเริ่มใหม่) ไม่ใช่คิวถาวร งานตอบกลับที่กำลังทำอาจหายเมื่อ process หยุด
- Push/Reply มี timeout 10 วินาที แสดงสถานะผิดพลาด 400/401/403/429/5xx และ request ID ไม่แสดงว่าจำลองส่งเป็นส่งจริงสำเร็จ
- Admin ดูผล webhook, reply และ push ล่าสุดได้ ไม่เก็บเนื้อหาข้อความหรือ token ลงในข้อมูลวินิจฉัย

## ตรวจบนระบบจริง
1. อัปเดตไฟล์โปรแกรมและเริ่มแอปใหม่ โดยเก็บ data/ และ .env เดิมไว้
2. ไป Admin → ตั้งค่าระบบ → LINE บันทึก Channel Access Token และ Channel Secret ของ Messaging API channel เดียวกัน
3. กดตรวจ Token / ชื่อบัญชี ปุ่มนี้เรียกข้อมูลบัญชีโดยไม่ส่งข้อความ
4. ตั้ง URL เว็บไซต์เป็น HTTPS ที่เข้าถึงจากอินเทอร์เน็ตได้ (ไม่ใช่ localhost/IP ภายใน) นำ Webhook URL ที่แสดงไปวางใน LINE Developers Console → Messaging API กด Verify และเปิด Use webhook
5. เพิ่มเพื่อน LINE OA แล้วส่งข้อความส่วนตัว ควรได้รับ User ID นำไปใส่ LINE User ID ของ Admin หรือหน้าโปรไฟล์ผู้ใช้
6. กดส่งข้อความทดสอบถึง LINE Admin ปุ่มนี้ส่งจริงและอาจใช้โควตา กดเมื่อพร้อม แล้วตรวจข้อความที่เครื่องผู้รับ
7. รีเฟรชหน้า LINE เพื่อดูผลล่าสุด API รับคำขอสำเร็จไม่ได้ยืนยันว่าข้อความถึงผู้รับ หากไม่ถึงให้ตรวจ User ID/channel การบล็อก OA และโควตา

## อ่านผล
- 401 จาก webhook: signature ไม่ตรง/ไม่มี ตรวจ Channel Secret และ reverse proxy ต้องไม่แก้ raw body
- 503 จาก webhook: ยังไม่ได้ตั้ง Secret
- 401 จากปุ่มตรวจ Token/Push: Token ผิดหรือหมดอายุ
- 400 จาก Reply: reply token อาจหมดอายุหรือใช้แล้ว
- 429: โควตาหรือ rate limit
- Timeout/NETWORK_ERROR: ตรวจ DNS เครือข่าย firewall และ TLS บนเครื่องที่รันแอป

## ผลการตรวจในสภาพแวดล้อมพัฒนา
npm test ผ่าน 5 ชุด ครอบคลุม raw HTTP webhook, signature, Verify, event ซ้ำ, scope แชท, request body ของ Push/Reply, error/timeout, templates และระบบเดิม การเรียก LINE API ใช้ mock ไม่ได้ส่งไปยังผู้รับจริง และยังไม่ได้ Verify public URL ของเซิร์ฟเวอร์ผู้ใช้

อ้างอิง:
https://developers.line.biz/en/docs/messaging-api/verify-webhook-signature/
https://developers.line.biz/en/docs/messaging-api/verify-webhook-url/
https://developers.line.biz/en/docs/messaging-api/receiving-messages/
https://developers.line.biz/en/reference/messaging-api/

## วิธีรับ LINE User ID ที่ชี้แจงเพิ่มเติมในหน้าเว็บ
- Admin ดูรหัสตัวเองได้ใน LINE Developers Console → channel ของร้าน → Basic settings → Your user ID หากไม่แสดงต้องเชื่อม Business ID กับบัญชี LINE ก่อน
- ลูกค้าใช้แชทส่วนตัวกับ OA ของร้าน ส่งข้อความใหม่ แล้วคัดลอกรหัสที่ระบบตอบไปบันทึกในหน้าโปรไฟล์
- ต้องบันทึก Token/Secret, ตั้ง HTTPS webhook, Verify และเปิด Use webhook ก่อน วิธีผ่านแชทจึงทำงาน
- Verify ตรวจรับ webhook แต่ไม่ยืนยันว่า Token ส่งข้อความได้ และไม่ส่ง User ID กลับเอง
- รหัสรูปแบบ U[0-9a-f]{32} ต่างจากชื่อแสดงผล, LINE ID และ @ID ของ OA; รหัสผู้ใช้แยกตาม Provider
