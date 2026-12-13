# cmnty – Web Hosting & Cloudflare Tunnel

Panel kontrol web hosting VPS otomatis dengan File Explorer (editor CodeMirror, upload, extract `.zip`/`.tar.gz`), real-time console output (install, build, GitHub sync, runtime), serta routing domain HTTPS real-time melalui Cloudflare Tunnel.

> **Catatan NAT VPS (port SSH khusus & port ekstra terbatas, tanpa port 80/443/8080):**
> - Aplikasi selalu listen di `0.0.0.0` (default port `3000`, bisa diubah lewat env `PORT`).
> - **Pakai Cloudflare Tunnel (Disarankan):** `cloudflared` membuka koneksi *outbound* dari dalam VPS ke Cloudflare sehingga panel dan semua domain website aktif HTTPS (port 443 di Cloudflare) **tanpa perlu membuka port 80/443** dan **tanpa memakai port ekstra NAT VPS**.
> - **Akses langsung via IP:Port Ekstra (Opsional):** Jika ingin akses langsung lewat `http://<IP_VPS>:<PORT_EKSTRA>`, assign port ekstra di panel penyedia VPS, **Reboot VPS** dari panel penyedia agar port ter-publish, buka port di firewall (`ufw allow <PORT_EKSTRA>/tcp`), lalu ubah `Environment=PORT=<PORT_EKSTRA>` pada `cmnty.service`.

---

## 1. Persiapan VPS & Clone cmnty

Login sebagai `root` di VPS Ubuntu/Debian (misalnya `ssh -p <PORT_SSH> root@<IP_VPS>`), lalu install `git`, `curl`, dan **Node.js 22 LTS** (minimal **v22.18+** agar mendukung eksekusi `server.ts` langsung tanpa error):

```bash
apt update && apt install -y curl git ca-certificates gnupg lsb-release

# Install Node.js 22.x LTS dari NodeSource
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt install -y nodejs

# Pastikan versi Node >= 22.18.0 dan lokasi binary di /usr/bin/node
node -v
which node
```

Clone repository, install dependency (jangan pakai `--omit=dev`), lalu build production. Kamu **tidak perlu membuat file `.env` secara manual** karena secret sesi dan encryption key otomatis dibuat dan disimpan di `/opt/cmnty/data/.panel_secrets.json`:

```bash
cd /opt
git clone https://github.com/Creatorsitee/server.git cmnty
cd /opt/cmnty
npm install
npm run build
```

*(Jika repository Git kamu memakai URL lain, ganti `https://github.com/Creatorsitee/server.git` dengan URL repository milikmu.)*

Uji cepat sebelum membuat service (opsional, tekan `Ctrl+C` setelah muncul `cmnty running on http://0.0.0.0:3000`):

```bash
NODE_ENV=production PORT=3000 node /opt/cmnty/server.ts
```

---

## 2. Install & Hubungkan `cloudflared` ke Domain Panel HTTPS

Pastikan domain sudah memakai nameserver Cloudflare, dan di Cloudflare Dashboard menu **SSL/TLS → Overview** pilih mode **Full** (hindari *Flexible* agar tidak redirect loop).

### Buat Tunnel di Dashboard Cloudflare

1. Buka **Cloudflare Dashboard → Zero Trust → Networks → Tunnels**.
2. Klik **Create a tunnel** → pilih **Cloudflared** → beri nama (misal `cmnty-tunnel`) → klik **Save tunnel**.
3. Salin **Tunnel Token** (string panjang berawalan `eyJ...`) yang muncul di perintah install.
4. Pada tab **Public Hostname / Routes**, klik **Add route** → pilih **Published application**:
   - **Hostname**: misalnya `panel.domainkamu.com` (atau subdomain pilihanmu)
   - **Service**: Type `HTTP`, URL `127.0.0.1:3000` *(sesuaikan port jika `PORT` diubah)*
   - Klik **Save**.

### Install & Jalankan `cloudflared` di VPS

> **Penting:** Ganti `TOKEN_TUNNEL_ANDA` dengan token asli **tanpa tanda `< >`**.

```bash
mkdir -p --mode=0755 /usr/share/keyrings
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
. /etc/os-release
echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared ${VERSION_CODENAME:-bookworm} main" | tee /etc/apt/sources.list.d/cloudflared.list
apt update && apt install -y cloudflared

# Jika sebelumnya pernah terpasang service cloudflared, hapus dulu agar tidak bentrok:
# cloudflared service uninstall || true

cloudflared service install TOKEN_TUNNEL_ANDA
systemctl enable --now cloudflared
systemctl status cloudflared --no-pager
```

*(Opsional)* Jika kamu mengelola tunnel secara lokal lewat `/etc/cloudflared/config.yml`, validasi konfigurasi dengan `cloudflared tunnel ingress validate` lalu `systemctl restart cloudflared`. Untuk tunnel berbasis **Tunnel Token** dari dashboard Cloudflare Zero Trust, file `/etc/cloudflared/config.yml` **tidak perlu dibuat** karena panel memperbarui ingress via Cloudflare API secara otomatis sambil menjaga hostname panel tetap aman.

---

## 3. Jalankan cmnty Otomatis 24/7 (`systemd`)

Buat unit service `systemd`:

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

*(Jika `which node` di VPS kamu bukan `/usr/bin/node`, atau jika Node yang terpasang versi 20 / < 22.18, ganti `ExecStart` dengan `/opt/cmnty/node_modules/.bin/tsx /opt/cmnty/server.ts`.)*

Untuk memantau log panel secara real-time di terminal VPS:

```bash
journalctl -u cmnty -n 50 -f
```

Jika ingin mengakses panel langsung via port ekstra NAT VPS (opsional):

```bash
# Contoh port ekstra VPS = 26071:
ufw allow 26071/tcp
# Ubah Environment=PORT=26071 di /etc/systemd/system/cmnty.service, lalu:
systemctl daemon-reload
systemctl restart cmnty
```

---

## 4. Setup Admin & Cloudflare di Browser

1. Buka domain panel kamu, misalnya `https://panel.domainkamu.com` (atau `http://<IP_VPS>:<PORT_EKSTRA>`).
   > **Catatan Akses:** Panel membatasi akses hanya untuk wilayah Indonesia (`ID`), Malaysia (`MY`), dan jaringan lokal/internal. Pastikan domain panel memakai **Cloudflare Proxy (awan oranye)** agar header negara terbaca dengan benar.
2. Pada halaman **Setup Panel Administrator**, masukkan email & password admin (minimal 8 karakter) → klik **Login Admin**.
   *(Opsional: jika di `.env` kamu mengisi `ADMIN_PASSCODE=...`, kolom passcode akan tampil sebagai pengaman tambahan.)*
3. Masuk ke menu **Admin** dan isi konfigurasi **Cloudflare & Tunnel**:
   - **Cloudflare Global API Key / Token**:
     - **Opsi 1 (Global API Key — paling mudah):** Buka **Cloudflare Dashboard → My Profile → API Tokens** → scroll ke bawah ke bagian **API Keys** → klik **View** pada **Global API Key**.
     - **Opsi 2 (User API Token):** Buat **Custom Token** dengan izin:
       - `Account` → `Cloudflare Tunnel` → `Edit`
       - `Zone` → `Zone` → `Read`
       - `Zone` → `DNS` → `Edit`
   - **Cloudflare Email**: email akun Cloudflare kamu.
   - **Tunnel CNAME Target**: isi `<TUNNEL-ID>.cfargotunnel.com` (terlihat di record CNAME Cloudflare atau Tunnel ID pada dashboard).
   - **Cloudflare Tunnel Token (Opsional)**: tempel Tunnel Token (`eyJ...`) dari Cloudflare Zero Trust → Tunnels jika memakai tunnel berbasis web dashboard.
4. Klik **Save**.
5. Pada kartu **Root Domains**, masukkan domain utama yang aktif di akun Cloudflare kamu (contoh: `cmntydev.cv`) lalu klik **Add Root Domain**. Panel akan memverifikasi domain ke Cloudflare dan menjadikannya pilihan domain gratis bagi user.

---

## 5. Cara Menggunakan Panel (User & Server Hosting)

Panel mendukung hosting website **Static / SPA** serta **Node.js & Full-Stack** (Express, Next.js, Fastify, NestJS, Vite SSR, Astro, dll.) dengan port lokal otomatis `127.0.0.1:10001+`.

1. **Daftar / Login User:** User membuka domain panel → klik **Register** untuk membuat akun client (dibatasi 1 akun per IP publik) atau **Sign In**.
2. **Buat Server:** Klik **Create Server** → isi nama server → pilih **Static Web Hosting** atau **Node.js Web Application** → **Create Server**.
3. **Upload / Edit File (`Files`):**
   - Upload file HTML/JS/CSS/project atau arsip `.zip` / `.tar.gz`, klik menu **••• → Unarchive** untuk ekstrak langsung di server.
   - Klik file teks/kode untuk mengedit di CodeMirror (`Ctrl+S` untuk simpan), pilih banyak file lalu gunakan aksi massal (**Move**, **Archive**, **Delete**, atau tombol **X** untuk membatalkan pilihan).
4. **Konfigurasi Runtime, Build & GitHub (`Startup`):**
   - Atur **Runtime** (Node.js 22/20/18, Static Web, atau Static Web SPA), **Main File**, **Startup Command**, **Build Command** (misal `npm run build`), dan **Node Environment** (`production`/`development`).
   - Aktifkan **Auto Install Packages** (`npm install`) dan/atau **Auto Update (Git Pull)**, lalu buka **Advanced & GitHub Options** untuk mengisi **GitHub Repo URL** (`https://...`), **Git Branch**, **NPM Script Name**, **Node.js Arguments**, atau **User Uploaded Files Only**.
   - Tambahkan **Environment Variables** custom (`PORT` dan `HOST` otomatis diisi sistem).
   - Klik **Save** atau **Save & Restart**. Tombol **Delete Server** juga tersedia di bagian bawah halaman Startup.
5. **Kontrol Power & Log Real-Time (`Console`):**
   - Gunakan tombol **Start** (biru), **Restart** (kuning), dan **Stop** (merah).
   - Kolom **Output** menampilkan proses Git clone/pull, `npm install`, build, serta stdout/stderr aplikasi secara real-time.
6. **Pasang Domain HTTPS Gratis (`Domains`):**
   - Buka tab **Domains** → klik **Add Subdomains** → masukkan prefix (misal `app`), pilih root domain, pilih alokasi port → klik **Create Domain**.
   - **Proteksi Domain Otomatis:**
     - Nama terlarang/sistem (`api`, `admin`, `panel`, `hosting`, `bypass`, `www`, `auth`, dll.) diblokir otomatis.
     - Domain yang sudah dipakai user/server lain tidak dapat diklaim ulang sebelum pemiliknya menghapus domain atau server tersebut.
     - Record DNS eksternal non-tunnel (misalnya CNAME ke Vercel, record `A`, `AAAA`, atau `TXT` yang sudah ada di Cloudflare) tidak dapat ditimpa atau dihapus oleh panel.

---

## 6. Update Aplikasi di VPS

Setiap kali ada pembaruan kode di repository Git:

```bash
cd /opt/cmnty && git pull && npm install && npm run build && systemctl restart cmnty
```

> **Catatan:** Folder `data/` (berisi `panel_db.json`, `.panel_secrets.json`, dan file server user di `data/servers/`) tidak tertimpa oleh `git pull`. Setelah restart, tekan **Ctrl+Shift+R** di browser untuk memuat build frontend terbaru.

---

## 7. Troubleshooting Umum

- **`lsb_release: command not found` saat install `cloudflared`:**
  Jalankan `apt install -y lsb-release` atau gunakan variabel `VERSION_CODENAME` dari `/etc/os-release` seperti pada Bagian 2.
- **Error `ERR_UNKNOWN_FILE_EXTENSION ".ts"` saat menjalankan `cmnty.service`:**
  Pastikan `node -v` minimal **v22.18.0+**. Jika masih memakai Node versi lama, update Node 22 via NodeSource atau ubah `ExecStart` pada `cmnty.service` menjadi `/opt/cmnty/node_modules/.bin/tsx /opt/cmnty/server.ts`.
- **`502 Bad Gateway` saat membuka domain panel:**
  Cek `systemctl status cmnty` dan `journalctl -u cmnty -n 50`. Pastikan `PORT` pada `cmnty.service` sama dengan URL service di route Cloudflare Tunnel (`127.0.0.1:3000`).
- **Build aplikasi gagal di Console (`command not found` / Vite / TypeScript missing):**
  Pastikan **Auto Install Packages** dicentang di halaman **Startup** sebelum klik **Save & Restart**.
- **Domain gagal dibuat (`konflik DNS` / `nama sistem`):**
  Pastikan prefix bukan kata terlarang (`api`, `admin`, `panel`, `hosting`, `bypass`, dll.) dan belum ada record DNS lain (misal CNAME Vercel atau record `A`) di Cloudflare DNS untuk hostname tersebut.
