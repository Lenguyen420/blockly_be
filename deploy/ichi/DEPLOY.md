# Ichi IoT trên VPS Blockly

Chạy từ thư mục backend trên Ubuntu với Docker Compose, Nginx và Certbot đã cài theo [DEPLOY.md](../../DEPLOY.md). Dùng profile `ichi` để thêm hai service vào project `blockly`. Giữ nguyên cấu hình API và Firmware.

## Atlas và secrets

Trỏ DNS `iot.skilltripx.com.vn` về VPS. Mở TCP 80, 443 và 8883 ở firewall nhà cung cấp. Docker publish 8883 trực tiếp, nên áp dụng giới hạn truy cập tại firewall nhà cung cấp hoặc chuỗi lọc Docker. Nginx truy cập Ichi qua loopback 4004.

Trong `.env` hiện có, kiểm tra `MONGODB_URI` trỏ đến Atlas với đường dẫn `/blockly` như [.env.example](../../.env.example). Giữ nguyên `CORS_ORIGINS` của API/Firmware. Ichi mặc định dùng `ICHI_CORS_ORIGINS=https://ichi.coder.skilltripx.com.vn`. Cho phép IP egress của VPS trong Atlas. Tài khoản cần quyền đọc, ghi, tạo collection và quản lý index trên `blockly`. Ichi dùng các collection `ichi_*` hiện có và quản lý index TTL khi khởi động. Sao lưu trước khi triển khai.

Lần đầu trên hệ thống mới, tạo ba file bên ngoài repo. Các lệnh dùng UID 1000 của Node và UID 1883 của Mosquitto với Docker rootful mặc định.

```sh
sudo chmod 600 .env
sudo install -d -m 0700 /etc/blockly/ichi
sudo sh -eu <<'SH'
cd /etc/blockly/ichi
umask 077
set -C
openssl rand -hex 32 > mqtt
openssl rand -hex 32 > mqtt-admin
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=' > guest
chown 1000:1000 guest mqtt
chown 1883:1000 mqtt-admin
chmod 0640 mqtt-admin
SH
```

Khi chuyển hệ thống, khôi phục khóa Guest, hai mật khẩu MQTT và dữ liệu Dynamic Security tương ứng vào volume `blockly_ichi-mosquitto-data` trước khi khởi động. Giữ lại volume và file secret giữa các lần cập nhật. Broker chỉ dùng mật khẩu khởi tạo khi chưa có cấu hình Dynamic Security. Ichi cấu hình ACL mặc định từ chối, tạo role thiết bị và tài khoản dịch vụ khi kết nối.

## TLS và Nginx

Giữ site HTTP Blockly đã bật. Cập nhật danh sách domain cho ACME rồi cấp chứng chỉ riêng cho Ichi. Hook gia hạn cập nhật bản sao cert cho broker, gửi HUP và reload Nginx. Các lệnh dùng đường dẫn mặc định trong Compose.

```sh
sudo install -m 0644 deploy/nginx/blockly-http.conf /etc/nginx/sites-available/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot certonly --webroot -w /var/www/blockly-acme --cert-name ichi -d iot.skilltripx.com.vn
sudo install -m 0644 deploy/nginx/ichi-tls.conf /etc/nginx/sites-available/
sudo ln -sfn /etc/nginx/sites-available/ichi-tls.conf /etc/nginx/sites-enabled/ichi-tls.conf
sudo install -m 0755 deploy/ichi/renew-tls.sh /etc/letsencrypt/renewal-hooks/deploy/ichi
sudo /etc/letsencrypt/renewal-hooks/deploy/ichi
```

## Khởi động và kiểm tra

```sh
sudo docker compose --profile ichi config --quiet
sudo docker compose --profile ichi up -d --build --wait ichi-mosquitto ichi-iot
sudo docker compose --profile ichi ps
curl -fsS https://iot.skilltripx.com.vn/health
openssl s_client -connect iot.skilltripx.com.vn:8883 -servername iot.skilltripx.com.vn -verify_hostname iot.skilltripx.com.vn -verify_return_error -brief </dev/null
curl -i -X OPTIONS https://iot.skilltripx.com.vn/api/v1/iot/guest/session \
  -H 'Origin: https://ichi.coder.skilltripx.com.vn' \
  -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: X-Ichi-Guest'
curl -fsS 'https://iot.skilltripx.com.vn/api/v1/iot/socket.io/?EIO=4&transport=polling' \
  -H 'Origin: https://ichi.coder.skilltripx.com.vn'
```

Kiểm tra `mongodb` và `mqtt` đều `up`, preflight trả đúng origin và cho phép credentials, Socket.IO trả gói mở kết nối. Ichi dùng tên miền MQTT làm alias nội bộ để xác thực TLS. Thiết bị dùng `iot.skilltripx.com.vn:8883` với thông tin xác thực riêng.

FE gửi `POST /api/v1/iot/guest/session` với `X-Ichi-Guest: 1` và `credentials: "include"`. Dùng `withCredentials: true` và path `/api/v1/iot/socket.io` khi kết nối namespace /iot của Socket.IO. Kiểm tra trong trình duyệt rằng reload giữ Guest ID và kết nối WebSocket nhận HTTP 101.

Để tạm dừng riêng Ichi, chạy `sudo docker compose --profile ichi stop ichi-iot ichi-mosquitto`.
