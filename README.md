# cmnty – Web Hosting & Cloudflare Tunnel

Panel kontrol web hosting VPS otomatis dengan File Explorer (editor CodeMirror, upload, extract `.zip`/`.tar.gz`) dan routing domain HTTPS real-time melalui Cloudflare Tunnel.

> **Catatan NAT VPS (misal port SSH khusus & port ekstra terbatas, tanpa port 80/443/8080):**
> - Aplikasi ini selalu listen pada `0.0.0.0` (default port `3000`, dapat diubah melalui env `PORT`).
> - **Pakai Cloudflare Tunnel (Disarankan):** `cloudflared` membuka koneksi *outbound* dari dalam VPS ke Cloudflare sehingga panel dan semua domain website tetap bisa diakses HTTPS (port 443 di Cloudflare) **tanpa memerlukan port 80/443 terbuka** dan **tanpa memakai jatah port ekstra NAT VPS**.
> - **Akses langsung via IP:Port Ekstra (Opsional):** Jika ingin mengakses panel langsung melalui `http://<IP_VPS>:<PORT_EKSTRA>`, assign port ekstra di panel penyedia VPS, lakukan **Reboot dari halaman panel penyedia VPS** agar port ter-publish, izinkan port di firewall (`ufw allow <PORT_EKSTRA>`), dan set `Environment=PORT=<PORT_EKSTRA>` pada `cmnty.service`.

---

## 1. Persiapan VPS & Clone cmnty

Login sebagai `root` di VPS Ubuntu/Debian (misalnya `ssh -p <PORT_SSH> root@<IP_VPS>`), lalu install `git`, `curl`, dan Node.js 22+:

```bash
apt update && apt install -y curl git ca-certificates gnupg

# Install Node.js 22.x (LTS)
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt install -y nodejs

node -v
```

Clone project dan build production (tanpa perlu buat file `.env` sama sekali — secret sesi dan key enkripsi dibuat otomatis di `data/.panel_secrets.json`):

```bash
cd /opt
git clone <URL_REPO_GIT_KAMU> cmnty
cd /opt/cmnty
npm install
npm run build
```

---

## 2. Install & Hubungkan `cloudflared` ke Domain Panel HTTPS

Pastikan domain sudah memakai nameserver Cloudflare dan di dashboard Cloudflare menu **SSL/TLS → Overview** diset ke mode **Full**.

### Buat Tunnel Langsung di Web Cloudflare

1. Buka **Cloudflare Dashboard → Zero Trust → Networks → Tunnels**.
2. Klik **Create a tunnel** → pilih **Cloudflared** → beri nama (misalnya `cmnty-tunnel`) → klik **Save tunnel**.
3. Catat **Tunnel ID (UUID)** dan **Tunnel Token** (string panjang berawalan `eyJ...`) yang muncul pada perintah install di dashboard.
4. Pada tab **Routes / Public Hostname**, klik **Add route** → pilih **Published application**, lalu arahkan hostname panel (misalnya `hosting.domainkamu.com`) ke service `HTTP` `127.0.0.1:3000` (atau `127.0.0.1:<PORT_EKSTRA>` jika `PORT` panel diubah).

### Install & Jalankan `cloudflared` di VPS

> **Penting:** Ganti `TOKEN_TUNNEL_ANDA` dengan token asli **tanpa tanda `< >`**.

```bash
mkdir -p --mode=0755 /usr/share/keyrings
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared $(lsb_release -cs) main" | tee /etc/apt/sources.list.d/cloudflared.list
apt update && apt install -y cloudflared

# Hubungkan VPS ke tunnel memakai Tunnel Token dari web Cloudflare (tanpa kurung sudut < >)
cloudflared service install TOKEN_TUNNEL_ANDA
systemctl enable --now cloudflared
systemctl status cloudflared --no-pager
```

*(Opsional)* Jika kamu memilih manajemen lokal lewat `/etc/cloudflared/config.yml`, buat file tersebut lalu jalankan `cloudflared tunnel ingress validate` dan `systemctl restart cloudflared`. Untuk tunnel yang dibuat langsung di web Cloudflare (memakai Tunnel Token), file `/etc/cloudflared/config.yml` tidak perlu dibuat karena panel otomatis memperbarui ingress via Cloudflare API sambil tetap menjaga hostname panel kamu.

---

## 3. Jalankan cmnty Otomatis 24/7 (`systemd`)

Buat service `systemd` (panel listen di `0.0.0.0:3000` secara default; ubah `PORT` jika memakai port ekstra NAT VPS):

```bash
cat > /etc/systemd/system/cmnty.service << 'EOF'
[Unit]
Description=cmnty Web Hosting & Cloudflare Tunnel Panel
After=network.target cloudflared.service

[Service]
Type=simple
User=root
WorkingDirectory=/opt/cmnty
Environment=NODE_ENV=production
Environment=PORT=3000
ExecStart=/usr/bin/node /opt/cmnty/server.ts
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now cmnty
systemctl status cmnty --no-pager
```

Jika ingin mengakses panel langsung lewat port ekstra NAT VPS (opsional):

```bash
# Contoh jika port ekstra VPS kamu adalah 26071:
# 1. Assign port di panel penyedia VPS lalu Reboot VPS dari panel penyedia tersebut
# 2. Buka port di firewall VPS:
ufw allow 26071/tcp
# 3. Ubah Environment=PORT=26071 pada /etc/systemd/system/cmnty.service, lalu:
systemctl daemon-reload
systemctl restart cmnty
```

---

## 4. Setup Admin & Cloudflare di Browser

1. Buka `https://hosting.domainkamu.com` (atau `http://<IP_VPS>:<PORT_EKSTRA>` jika pakai port ekstra NAT VPS).
2. Di layar **Setup Panel Administrator**, masukkan email & password admin (min. 8 karakter) → klik **Claim Administrator & Enter**.
3. Masuk ke menu **Admin** dan isi kolom berikut:
   - **Cloudflare Global API Key (atau Scoped API Token)**:
     - **Opsi 1 (Global API Key — paling mudah):** Buka **Cloudflare Dashboard → My Profile (ikon orang di kanan atas) → API Tokens**, lalu **scroll ke paling bawah** ke bagian **API Keys** → klik **View** pada **Global API Key**.
     - **Opsi 2 (User API Token):** Di halaman **My Profile → API Tokens** yang sama, klik **+ Create token** → **Create Custom Token** dengan izin:
       - `Account` → `Cloudflare Tunnel` → `Edit`
       - `Zone` → `Zone` → `Read`
       - `Zone` → `DNS` → `Edit`
   - **Cloudflare Email**: email akun Cloudflare kamu.
   - **Tunnel CNAME Target**: isi `<TUNNEL-ID>.cfargotunnel.com` (lihat di DNS record CNAME yang dibuat oleh route tunnel).
   - **Cloudflare Tunnel Token (Opsional)**: tempel Tunnel Token (`eyJ...`) dari Cloudflare Zero Trust → Tunnels jika memakai tunnel berbasis web dashboard.
4. Klik **Save**.
5. Pada kartu **Root Domains** di halaman **Admin**, masukkan domain root yang sudah ada di akun Cloudflare kamu (misal `cmntydev.cv` atau `cmnty.web.id`) lalu klik **Add Root**. Panel akan memverifikasi bahwa domain tersebut aktif di Cloudflare kamu dan menjadikannya pilihan subdomain gratis untuk semua user.

---

## 5. Alur User (Register, Upload/Extract Zip, & Subdomain Gratis HTTPS)

1. User buka `https://hosting.domainkamu.com` → klik **Need a client account? Register** untuk daftar atau **Sign In** untuk masuk.
2. Klik **Create Server** → pilih **Static Web Hosting** atau **Node.js Web Application** (port unik `127.0.0.1:10001+` otomatis dibuat dan langsung berjalan).
3. Buka tab **Files** (File Explorer):
   - Upload file HTML/JS/CSS atau `.zip` / `.tar.gz`, klik menu **••• → Unarchive** untuk ekstrak otomatis.
   - Klik file apa saja untuk mengedit langsung dengan CodeMirror (auto syntax highlighting + line numbers + `Ctrl+S`), atau gunakan **Create Directory**, **Rename**, **Move**, **Copy**, **Permissions (chmod)**, **Archive**, dan **Mass Actions**.
4. Buka tab **Subdomains** → klik **Add subdomain** → ketik prefix subdomain (misal `app`) lalu pilih root domain (misal `.cmntydev.cv`) dan alokasi port server → **Create Subdomain**:
   - DNS CNAME proxied dan route Cloudflare Tunnel langsung dibuat otomatis, sehingga `https://app.cmntydev.cv` langsung aktif HTTPS tanpa perlu setup manual atau kartu kredit.

---

## 6. Update Aplikasi di VPS

Jika ada pembaruan di repository Git:

```bash
cd /opt/cmnty
git pull
npm install
npm run build
systemctl restart cmnty
```
