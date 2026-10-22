# วิธีติดตั้งบน Raspberry Pi OS Lite

คู่มือนี้สำหรับรันระบบแจ้งซ่อมบน Raspberry Pi ที่ลง **Raspberry Pi OS Lite** (ไม่มีหน้าจอ/Desktop
ใช้งานผ่าน SSH เท่านั้น) รองรับทั้ง Raspberry Pi 3/4/5 (ARM64/ARMv7)

มี 2 วิธีให้เลือก:
- **วิธีที่ 1: Docker** (แนะนำ — ติดตั้งง่าย ไม่ต้องยุ่งกับเวอร์ชัน Node.js บนเครื่อง)
- **วิธีที่ 2: Node.js โดยตรง** (เบากว่า ใช้ RAM น้อยกว่า Docker เล็กน้อย เหมาะกับ Pi รุ่นเก่า/RAM น้อย)

---

## เตรียมเครื่องเบื้องต้น (ทำก่อนทั้งสองวิธี)

1. Flash Raspberry Pi OS Lite ลง SD card ด้วย [Raspberry Pi Imager](https://www.raspberrypi.com/software/)
   — ในหน้าตั้งค่า (ไอคอนเฟือง) ให้เปิด SSH และตั้ง username/password ไว้ล่วงหน้าได้เลย จะได้ไม่ต้องต่อจอ
2. เสียบ SD card เข้าเครื่อง เปิดเครื่อง แล้ว SSH เข้าไป (หา IP จากเราเตอร์ หรือใช้ `raspberrypi.local`):
   ```bash
   ssh pi@raspberrypi.local
   ```
3. อัปเดตระบบให้ล่าสุดก่อนเสมอ:
   ```bash
   sudo apt update && sudo apt full-upgrade -y
   sudo reboot
   ```

---

## วิธีที่ 1: ติดตั้งด้วย Docker (แนะนำ)

### 1. ติดตั้ง Docker

```bash
curl -fsSL https://get.docker.com -o get-docker.sh
sudo sh get-docker.sh
sudo usermod -aG docker $USER
```

ออกจาก SSH แล้วเข้าใหม่หนึ่งครั้ง (เพื่อให้สิทธิ์กลุ่ม docker มีผล):

```bash
exit
ssh pi@raspberrypi.local
docker --version
```

Docker Compose มาพร้อมกับ Docker เวอร์ชันใหม่แล้ว (เรียกด้วย `docker compose` ไม่ใช่ `docker-compose`)

### 2. นำไฟล์โปรเจกต์ขึ้นเครื่อง

ถ้ามีไฟล์ zip อยู่ในเครื่องคอมพิวเตอร์ ให้ใช้ `scp` ส่งขึ้น Pi (รันคำสั่งนี้จากเครื่องคอมพิวเตอร์ ไม่ใช่บน Pi):

```bash
scp repair-tracker.zip pi@raspberrypi.local:~/
```

จากนั้นกลับไปที่ SSH ของ Pi แล้วแตกไฟล์:

```bash
sudo apt install -y unzip
unzip repair-tracker.zip
cd repair-tracker
```

### 3. ตั้งค่า environment

```bash
cp .env.example .env
nano .env
```

แก้อย่างน้อย `SESSION_SECRET` ให้เป็นข้อความสุ่มยาวๆ ส่วน SMTP/LINE ตั้งทีหลังผ่านหน้าเว็บก็ได้
(บันทึกแล้วออกด้วย `Ctrl+O`, `Enter`, `Ctrl+X`)

### 4. Build และรัน

```bash
docker compose up -d --build
```

ครั้งแรก build อาจใช้เวลา 5-15 นาทีบน Pi (เพราะต้องคอมไพล์ `better-sqlite3` ซึ่งเป็น native module)
รอจนเสร็จแล้วเช็คว่ารันอยู่:

```bash
docker compose ps
docker compose logs -f
```

เปิดเบราว์เซอร์จากเครื่องอื่นในวงแลนเดียวกันไปที่ `http://<IP ของ Pi>:3000`

### 5. สร้างบัญชีแอดมิน

```bash
docker compose exec repair-tracker node create_admin.js admin@example.com adminpass123 "แอดมิน" "ระบบ" "0899999999"
```

### 6. ตั้งให้รันอัตโนมัติเมื่อเครื่องรีสตาร์ท

`docker-compose.yml` ตั้ง `restart: unless-stopped` ไว้แล้ว แปลว่า container จะเปิดเองทุกครั้งที่ Pi
บูตขึ้นมาใหม่ (ตราบใดที่ Docker daemon เปิดใช้งานตอนบูต ซึ่งเป็นค่าเริ่มต้นอยู่แล้ว) ไม่ต้องตั้งอะไรเพิ่ม

---

## วิธีที่ 2: ติดตั้งด้วย Node.js โดยตรง (ไม่ใช้ Docker)

### 1. ติดตั้ง Node.js 20 LTS

Raspberry Pi OS ใน apt repository มักมี Node.js เวอร์ชันเก่าเกินไป แนะนำติดตั้งจาก NodeSource แทน:

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
node -v   # ควรขึ้น v20.x.x
```

### 2. ติดตั้งเครื่องมือสำหรับคอมไพล์ (จำเป็นสำหรับ better-sqlite3)

```bash
sudo apt install -y python3 make g++ unzip
```

### 3. นำไฟล์โปรเจกต์ขึ้นเครื่องและติดตั้ง dependencies

```bash
scp repair-tracker.zip pi@raspberrypi.local:~/    # รันจากเครื่องคอมพิวเตอร์
```

กลับมาที่ SSH ของ Pi:

```bash
unzip repair-tracker.zip
cd repair-tracker
npm install
```

ขั้นตอนนี้จะคอมไพล์ `better-sqlite3` จากซอร์ส อาจใช้เวลาหลายนาทีบน Pi รุ่นเก่า ให้รอจนเสร็จ

### 4. ตั้งค่า environment

```bash
cp .env.example .env
nano .env
```

แก้ `SESSION_SECRET` เป็นข้อความสุ่ม และตั้ง `PORT=3000` (หรือพอร์ตอื่นที่ต้องการ)

### 5. ทดสอบรันก่อน

```bash
npm start
```

ถ้าขึ้น `Repair tracker running at http://localhost:3000` แปลว่าใช้ได้ กด `Ctrl+C` เพื่อหยุดแล้วไปตั้งค่า
ให้รันอัตโนมัติต่อ

### 6. สร้างบัญชีแอดมิน

```bash
node create_admin.js admin@example.com adminpass123 "แอดมิน" "ระบบ" "0899999999"
```

### 7. ตั้งให้รันอัตโนมัติด้วย systemd (สำคัญ — ไม่งั้นระบบจะหยุดทำงานเมื่อปิด SSH หรือรีสตาร์ทเครื่อง)

สร้างไฟล์ service:

```bash
sudo nano /etc/systemd/system/repair-tracker.service
```

ใส่เนื้อหานี้ (แก้ `/home/pi/repair-tracker` ให้ตรงกับตำแหน่งจริงถ้าไม่ได้ใช้ user `pi`):

```ini
[Unit]
Description=Repair Ticket System
After=network.target

[Service]
Type=simple
User=pi
WorkingDirectory=/home/pi/repair-tracker
ExecStart=/usr/bin/node server.js
Restart=on-failure
RestartSec=5
EnvironmentFile=/home/pi/repair-tracker/.env

[Install]
WantedBy=multi-user.target
```

บันทึกแล้วเปิดใช้งาน:

```bash
sudo systemctl daemon-reload
sudo systemctl enable repair-tracker
sudo systemctl start repair-tracker
```

ตรวจสอบสถานะและ log:

```bash
sudo systemctl status repair-tracker
journalctl -u repair-tracker -f
```

ระบบจะรันอัตโนมัติทุกครั้งที่ Pi บูตขึ้นมา และรีสตาร์ทเองถ้าโปรเซสค้าง/พัง

---

## ตั้งค่าเพิ่มเติมที่แนะนำ

### ตั้ง Static IP ให้ Pi

เพื่อไม่ให้ IP เปลี่ยนไปมาเวลาเราเตอร์รีสตาร์ท แนะนำตั้ง Static IP ผ่านหน้า config ของเราเตอร์ (DHCP
reservation ผูกกับ MAC address ของ Pi) ง่ายกว่าตั้งในตัว Pi เอง

### เปิดใช้งานผ่านโดเมน/HTTPS (จำเป็นถ้าจะใช้ LINE Webhook)

ฟีเจอร์ LINE Messaging API ต้องการ Webhook URL ที่เป็น HTTPS และเข้าถึงได้จากอินเทอร์เน็ตจริง ถ้าจะใช้
ฟีเจอร์นี้จากวงแลนภายในบ้าน ให้พิจารณา:
- ใช้ **Cloudflare Tunnel** (ฟรี, ไม่ต้องเปิดพอร์ต router) ชี้เข้ามาที่ `http://localhost:3000` บน Pi
- หรือใช้ **Caddy**/**Nginx** เป็น reverse proxy พร้อม Let's Encrypt ถ้ามีโดเมนและเปิดพอร์ต 80/443
  จากอินเทอร์เน็ตเข้ามาที่ Pi ได้

ถ้าไม่ได้ใช้ฟีเจอร์ LINE ก็ข้ามส่วนนี้ไปได้ ใช้งานผ่าน HTTP ในวงแลนตามปกติ

### สำรองข้อมูลออกนอกเครื่อง

Pi และ SD card มีโอกาสเสียหายได้ (ไฟดับกะทันหัน, SD card เสื่อม) ควรตั้ง cron job คัดลอกโฟลเดอร์
`data/` (มีฐานข้อมูล + รูปภาพที่อัปโหลด) ไปเก็บไว้ที่อื่นเป็นระยะ เช่น NAS, เครื่องคอมพิวเตอร์อีกเครื่อง,
หรือ cloud storage — หรือใช้ปุ่ม "ดาวน์โหลดฐานข้อมูลตอนนี้" ที่หน้า "สำรองข้อมูล" ในตัวเว็บแอปเองเป็นระยะ

ตัวอย่าง cron job คัดลอกทุกคืนตี 2 ไปยังไดรฟ์ USB ที่ mount ไว้ที่ `/mnt/backup`:

```bash
crontab -e
```

เพิ่มบรรทัด:

```
0 2 * * * cp -r /home/pi/repair-tracker/data /mnt/backup/repair-tracker-data-$(date +\%Y\%m\%d)
```

### ข้อจำกัดด้านประสิทธิภาพ

Raspberry Pi (โดยเฉพาะรุ่น 3 หรือรุ่นที่ RAM 1GB) เหมาะกับร้านซ่อมขนาดเล็ก-กลาง (ผู้ใช้พร้อมกันไม่มาก)
ถ้าปริมาณงานเยอะหรือทีมงานใหญ่ แนะนำพิจารณาย้ายไปรันบน VPS หรือเครื่องที่แรงกว่าแทน
