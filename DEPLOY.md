# Triển khai Blockly trên VPS Ubuntu

| Dịch vụ | URL | Cổng trên VPS |
| --- | --- | --- |
| Studio API | https://api.blockly.skilltripx.com.vn/api/v1 | `127.0.0.1:3000` |
| Firmware API | https://firmware.blockly.skilltripx.com.vn/api/v1 | `127.0.0.1:3050` |
| Ichi IoT | https://iot.skilltripx.com.vn/api/v1/iot | `127.0.0.1:4004` |
| MQTT TLS | `mqtts://iot.skilltripx.com.vn:8883` | TCP 8883 |

Xem [triển khai Ichi IoT](deploy/ichi/DEPLOY.md) để bật profile `ichi` trên VPS.

Compose mặc định chạy hai service từ cùng checkout backend. MongoDB vẫn dùng database và collection hiện tại qua `MONGODB_URI`. Firmware chạy dưới người dùng riêng, trên bridge riêng, với firewall chặn kết nối do compiler khởi tạo tới VPS, MongoDB và Internet. Hai cổng Docker chỉ mở trên loopback. Nginx dùng HTTP Basic cho API dữ liệu và [Guest Mode](FIRMWARE-API.md) cho firmware và loại bỏ header xác thực, cookie trước khi chuyển request.

## 1. Chuẩn bị VPS và DNS

Dùng Ubuntu 24.04 LTS x86-64, ít nhất 2 vCPU, khuyến nghị 8 GiB RAM và 40 GiB trống cho Docker. Trỏ bản ghi A của cả hai domain tới VPS. Chỉ thêm bản ghi AAAA nếu VPS phục vụ được IPv6. Cho phép TCP 80 và 443 qua firewall của nhà cung cấp và VPS, đồng thời giữ quyền truy cập SSH.

```sh
sudo apt update
sudo apt install -y ca-certificates curl git nginx certbot apache2-utils nftables
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
. /etc/os-release
printf 'Types: deb\nURIs: https://download.docker.com/linux/ubuntu\nSuites: %s\nComponents: stable\nArchitectures: %s\nSigned-By: /etc/apt/keyrings/docker.asc\n' "$VERSION_CODENAME" "$(dpkg --print-architecture)" |
  sudo tee /etc/apt/sources.list.d/docker.sources >/dev/null
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo docker version
sudo docker compose version
```

Dùng Docker Engine 28 trở lên và Compose 2.17 trở lên. Nếu VPS đã chạy Docker, kiểm tra phiên bản và cấu hình hiện có trước khi thay gói. Các lệnh triển khai dùng `sudo docker`. [Docker Engine trên Ubuntu](https://docs.docker.com/engine/install/ubuntu/) · [Cơ chế publish cổng](https://docs.docker.com/engine/network/port-publishing/)

## 2. Checkout và cấu hình

```sh
sudo install -d -o "$(id -u)" -g "$(id -g)" /opt/blockly
cd /opt/blockly
git clone https://github.com/Lenguyen420/blockly_be.git
git clone https://github.com/Lenguyen420/kido_code_blockly.git
# Checkout revision Studio đã kiểm thử có firmware/esp32/main/kido_live_runtime.hpp.
# git -C kido_code_blockly checkout --detach REVISION_STUDIO_DA_KIEM_THU
test -f kido_code_blockly/firmware/esp32/main/kido_live_runtime.hpp
cd blockly_be
umask 077
install -m 600 .env.example .env
nano .env
```

Chạy bước tạo `.env` khi thiết lập lần đầu. Dùng revision backend chứa file triển khai này. Build context `studio` cung cấp generator IR, compiler và template ESP32 có Live Runtime và BLE OTA. Khi đổi revision Studio, cần build lại image `firmware`. Cấu hình tối thiểu trong `.env` trên VPS như sau.

```dotenv
MONGODB_URI='mongodb+srv://USER:PASSWORD@CLUSTER/blockly?retryWrites=true&w=majority'
CORS_ORIGINS=https://kidocodeblockly.vercel.app
```

Dùng URI thật của database production, với tài khoản chỉ có quyền cần thiết trên database đó. Với Atlas, cấp quyền mạng cho IP egress của VPS. Với MongoDB hiện có trên VPS, dùng địa chỉ private mà container API truy cập được và giới hạn truy cập theo firewall. `127.0.0.1` trong container trỏ về container đó. Thêm origin frontend thực tế vào `CORS_ORIGINS` nếu có, phân tách bằng dấu phẩy và bỏ dấu `/` ở cuối. Compose đọc `.env` để nội suy từng biến. API và Ichi IoT dùng chung URI MongoDB khi bật profile ichi. Tên người dùng và mật khẩu HTTP Basic nằm trên VPS.

## 3. Firewall compiler và Docker Compose

Chạy trước khi khởi động firmware. Unit được gắn với Docker để nạp luật trước khi Docker khởi động lại container sau reboot. Giữ tên interface trong Compose khớp với file nftables. Nếu VPS dùng trình quản lý firewall có thao tác flush toàn bộ ruleset, nạp lại unit sau thao tác đó và kiểm tra bảng trước khi mở firmware cho người dùng.

```sh
sudo install -m 0644 deploy/security/blockly-firmware.nft /etc/blockly-firmware.nft
sudo install -m 0644 deploy/security/blockly-firmware-firewall.service /etc/systemd/system/
sudo nft -c -f /etc/blockly-firmware.nft
sudo systemctl daemon-reload
sudo systemctl enable --now blockly-firmware-firewall.service
sudo nft list table inet blockly_firmware

sudo docker compose config --quiet
sudo docker compose build --pull
sudo docker compose up -d --wait
sudo docker compose ps
curl -fsS http://127.0.0.1:3000/readyz
curl -fsS http://127.0.0.1:3050/readyz
```

Kiểm tra biến nhạy cảm và kết nối egress từ firmware. Lệnh thứ hai thử cả địa chỉ gateway của bridge và một địa chỉ Internet. Nó phải in hai dòng `blocked`.

```sh
sudo docker compose exec -T firmware node -e 'if (Object.hasOwn(process.env, "MONGODB_URI")) process.exit(1)'
gateway=$(sudo docker network inspect blockly_firmware --format '{{(index .IPAM.Config 0).Gateway}}')
sudo docker compose exec -T firmware node -e '
const { connect } = require("node:net");
for (const [host, port] of [[process.argv[1], 3000], ["1.1.1.1", 443]]) {
  const s = connect({host, port});
  s.setTimeout(3000, () => s.destroy(new Error("timeout")));
  s.on("error", () => console.log("blocked", host));
  s.on("connect", () => { console.error("reachable", host); process.exitCode = 1; s.destroy(); });
}' "$gateway"
```

Firmware chạy một build tại một thời điểm và mặc định có 4 vị trí đợi FIFO. Quá tải hoặc đợi quá 120 giây trả HTTP 409 và `Retry-After`. Ngắt kết nối khi đang đợi giải phóng vị trí. Build đã chạy giữ khóa thư mục cho tới khi kết thúc hoặc timeout. Toolchain có thời hạn mặc định 600 giây. Cache hiện có xác thực checksum, lưu tối đa 24 kết quả cùng thư mục build tăng dần theo target. Cache tồn tại qua `restart` và được tạo lại khi thay container. Chạy một replica firmware trên VPS. Theo dõi dung lượng Docker với `sudo docker system df -v`.

Giới hạn mặc định của firmware là 2 CPU, affinity `0-1`, 4 GiB RAM và 256 PID. Đặt `FIRMWARE_CPUSET` theo CPU VPS cho phép nếu cần. API dùng 1 CPU, 512 MiB RAM và 128 PID. Rate limit theo IP mặc định là 120 request/phút cho API và 10 cho firmware. Nếu đặt thêm CDN hoặc proxy trước Nginx, cấu hình Nginx Real IP chỉ tin dải IP của proxy do bạn quản lý. Node tin một hop từ Nginx. [Nginx proxy module](https://nginx.org/en/docs/http/ngx_http_proxy_module.html)

## 4. Nginx, HTTPS và tài khoản

`blockly-http.conf` đặt `server_names_hash_bucket_size 64` trong context `http`. Nếu Nginx trên VPS đã đặt directive này, giữ một khai báo với giá trị tối thiểu 64 trong cấu hình được nạp.

```sh
sudo install -d -m 0755 /var/www/blockly-acme
sudo install -m 0644 deploy/nginx/blockly-http.conf /etc/nginx/sites-available/blockly-http.conf
sudo ln -sfn /etc/nginx/sites-available/blockly-http.conf /etc/nginx/sites-enabled/blockly-http.conf
sudo nginx -t && sudo systemctl reload nginx

sudo certbot certonly --webroot -w /var/www/blockly-acme --cert-name blockly \
  -d api.blockly.skilltripx.com.vn -d firmware.blockly.skilltripx.com.vn

sudo htpasswd -cB /etc/nginx/blockly.htpasswd studio
sudo chown root:www-data /etc/nginx/blockly.htpasswd
sudo chmod 0640 /etc/nginx/blockly.htpasswd
sudo install -m 0644 deploy/nginx/blockly-proxy.conf /etc/nginx/snippets/
sudo install -m 0644 deploy/nginx/blockly-tls.conf /etc/nginx/sites-available/blockly-tls.conf
sudo ln -sfn /etc/nginx/sites-available/blockly-tls.conf /etc/nginx/sites-enabled/blockly-tls.conf
sudo nginx -t && sudo systemctl reload nginx

sudo install -d /etc/letsencrypt/renewal-hooks/deploy
printf '#!/bin/sh\nnginx -t && systemctl reload nginx\n' |
  sudo tee /etc/letsencrypt/renewal-hooks/deploy/blockly-nginx >/dev/null
sudo chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/blockly-nginx
sudo systemctl enable --now certbot.timer
sudo certbot renew --dry-run
```

Dùng `htpasswd -B` khi thêm hoặc đổi tài khoản sau lần tạo file đầu tiên. Các health endpoint công khai trả trạng thái dịch vụ. Các đường dẫn dữ liệu yêu cầu xác thực. Firmware tự cấp guest token. Preflight CORS `OPTIONS` đi qua để Express có thể trả header theo allowlist. [HTTPS trên Ubuntu](https://ubuntu.com/os/docs/latest/how-to/security/certificates/obtain-tls-certificates/)

## 5. Kết nối Studio và kiểm tra

Frontend hiện dùng `fetch` mặc định. Để dùng nguyên luồng USB và Bluetooth với HTTP Basic, phục vụ Studio qua HTTPS cùng origin với các đường dẫn proxy dưới đây. Cài snippet vào Nginx trên VPS, thêm dòng `include /etc/nginx/snippets/blockly-frontend.conf;` vào server block HTTPS của Studio và bảo vệ trang Studio bằng cùng realm `Blockly` và file mật khẩu. Trình duyệt yêu cầu đăng nhập khi mở Studio và tái sử dụng phiên HTTP Basic cho các request cùng origin.

```sh
sudo install -m 0644 deploy/nginx/blockly-frontend.conf /etc/nginx/snippets/
sudo nginx -t && sudo systemctl reload nginx
```

Đặt các biến build của frontend rồi triển khai lại. Thêm origin HTTPS của Studio vào `CORS_ORIGINS` phía backend.

```dotenv
NEXT_PUBLIC_KIDO_API_URL=/blockly-api/api/v1
NEXT_PUBLIC_KIDO_FIRMWARE_API_URL=/blockly-firmware/api/v1
```

Nếu Studio tiếp tục được host trên Vercel, có thể dùng ngay domain API làm origin trình duyệt. Trong server block TLS của **API**, thêm dòng include trên, đổi `location /` hiện có thành `location /api/v1/` để giữ các đường dẫn API và thêm location sau cho trang Studio. Thêm `https://api.blockly.skilltripx.com.vn` vào `CORS_ORIGINS`, rồi mở Studio qua domain API sau khi build lại frontend với hai biến đường dẫn tương đối.

```nginx
location / {
    auth_basic "Blockly";
    auth_basic_user_file /etc/nginx/blockly.htpasswd;
    proxy_set_header Host kidocodeblockly.vercel.app;
    proxy_set_header Authorization "";
    proxy_set_header Cookie "";
    proxy_ssl_server_name on;
    proxy_ssl_verify on;
    proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;
    proxy_pass https://kidocodeblockly.vercel.app;
}
```

Nếu frontend gọi trực tiếp hai domain API từ origin khác, frontend cần tích hợp xác thực cho request cross-origin. Giữ mật khẩu và token máy chủ ngoài biến `NEXT_PUBLIC_*` và ngoài bundle frontend. Chỉ API dữ liệu dùng HTTP Basic. Xem [contract Guest Mode](FIRMWARE-API.md).

```sh
origin=https://kidocodeblockly.vercel.app
curl -fsS https://api.blockly.skilltripx.com.vn/api/v1/health
curl -fsS https://firmware.blockly.skilltripx.com.vn/api/v1/health
curl -sS -o /dev/null -w '%{http_code}\n' https://api.blockly.skilltripx.com.vn/api/v1/projects
curl -fsS -u studio https://api.blockly.skilltripx.com.vn/api/v1/projects
curl -i -X OPTIONS https://firmware.blockly.skilltripx.com.vn/api/v1/firmware/compile \
  -H "Origin: $origin" -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: authorization,content-type'
```

Request dự án chưa xác thực phải trả 401. Preflight từ origin đã khai báo phải trả header `Access-Control-Allow-Origin` đúng origin.

### Build thật trong container Linux

Chạy sau mỗi lần đổi image. Script gửi IR mới, yêu cầu cache miss rồi hit cho từng toolchain, kiểm tra địa chỉ flash, MD5 và xác nhận chương trình trong ảnh OTA chứa marker vừa gửi. Chạy cả ba loại bo để kiểm tra ESP-IDF và PlatformIO trên đúng image production.

```sh
(
  set -e
  for board in esp32-devkit-v1 esp32-s3 esp32-c3; do
    sudo docker compose exec -T \
      -e SMOKE_FIRMWARE_URL=http://127.0.0.1:4001/api/v1 \
      -e SMOKE_FIRMWARE_BOARD="$board" firmware \
      node --input-type=module < scripts/smoke-firmware.mjs
  done
)
```

Kiểm tra thêm guest token và streaming NDJSON qua HTTPS từ máy có Node.js 22. Sau đó mở Studio trên trình duyệt có quyền Web Serial/Web Bluetooth và thử nạp USB và Bluetooth OTA trên bo mạch thật trước khi chuyển client production.

```bash
SMOKE_ORIGIN=https://kidocodeblockly.vercel.app \
SMOKE_FIRMWARE_URL=https://firmware.blockly.skilltripx.com.vn/api/v1 \
node scripts/smoke-firmware.mjs
```

## 6. Cập nhật và quay lui

Lưu hai revision trước khi cập nhật và dùng revision Studio đã được kiểm thử với backend. Backup MongoDB theo quy trình của database hiện có trước khi chuyển phiên bản production. Khi image firmware được thay, các request đang chạy có thể bị ngắt và client có thể gửi lại.

```sh
cd /opt/blockly/blockly_be
git rev-parse HEAD
git -C ../kido_code_blockly rev-parse HEAD
git pull --ff-only
git -C ../kido_code_blockly fetch origin
# Khi đổi revision Studio:
# git -C ../kido_code_blockly checkout --detach REVISION_STUDIO_DA_KIEM_THU
sudo docker compose config --quiet
sudo docker compose build --pull
sudo docker compose up -d --wait
sudo docker compose logs --tail=100 api firmware
```

Chạy lại kiểm tra health, egress và build thật ở trên. Khi chỉnh file Nginx hoặc firewall, cài lại các file tương ứng ở bước 3 và 4, chạy `sudo systemctl restart blockly-firmware-firewall.service` hoặc `sudo nginx -t && sudo systemctl reload nginx`.

Nếu bản cũ báo Git `dubious ownership` trong SDK ESP-IDF, build lại riêng firmware image và tạo lại container bằng `sudo docker compose build firmware` rồi `sudo docker compose up -d --no-deps firmware`. Image đã đăng ký các repository SDK cho user `kido`.

Để quay lui, checkout hai revision đã lưu, giữ `.env`, sau đó chạy `sudo docker compose build` và `sudo docker compose up -d --wait`. Nếu đã thay cấu hình Nginx hoặc firewall, cài lại file từ revision tương ứng và kiểm tra trước khi mở lưu lượng.

## Chạy tạm khi chưa có toolchain

Chỉ dùng khi chưa thể build image compiler. Compose 2.24.4 trở lên hỗ trợ file override này. Worker trả 503 cho readyz và compile, vẫn cấp token để kiểm tra tích hợp FE.

```sh
docker compose -f docker-compose.yml -f deploy/firmware/guest-only.yml up -d --build --no-deps firmware
```

Khi đã đủ dung lượng và firewall hoạt động, chuyển sang image đầy đủ bằng lệnh sau.

```sh
docker compose up -d --build --no-deps firmware
```
