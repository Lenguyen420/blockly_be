# Vận hành Ichi IoT Service

## Local development

Cần Node.js 22+, Docker Engine ở chế độ Linux containers và MongoDB hiện tại của backend. Giữ tên database trong `MONGODB_URI` của Main API. Ichi tạo thêm các collection `ichi_*` trong database đó.

1. Sao chép `.env.example` thành `.env` bên trong `services/ichi-iot`. Đặt hai mật khẩu Mosquitto riêng và cấu hình issuer, audience, JWKS cùng origin của Dashboard. Để dùng Postman hoặc Dashboard, lấy JWT từ nhà cung cấp đã cấu hình.
2. Từ thư mục gốc backend, khởi động broker Dynamic Security trên loopback.

   ```powershell
   docker compose --env-file services/ichi-iot/.env -f deploy/local/ichi-compose.yaml -f deploy/local/ichi-device-auth.compose.yaml up -d --wait
   ```

3. Chạy Ichi trên máy host. Đặt MongoDB URI trong ENV hoặc file `.env` ở gốc backend.

   ```powershell
   npm.cmd ci --prefix services/ichi-iot
   npm.cmd start --prefix services/ichi-iot
   curl.exe -fsS http://127.0.0.1:4002/api/v1/iot/health
   ```

   Trên Linux dùng `npm` và `curl`. Node bind mặc định `127.0.0.1:4002`.

4. Có thể chạy Ichi trong Docker bằng overlay `deploy/local/ichi-service.compose.yaml`. Đặt `MONGODB_URI` trong shell hoặc file truyền cho `--env-file` thành URI của database hiện có với host truy cập được từ container. Nếu MongoDB chạy trên host, dùng hostname phù hợp như `host.docker.internal` cùng kết nối MongoDB có xác thực. Dừng instance Ichi chạy trực tiếp trước khi dùng bản container.

   ```powershell
   docker compose --env-file services/ichi-iot/.env -f deploy/local/ichi-compose.yaml -f deploy/local/ichi-device-auth.compose.yaml -f deploy/local/ichi-service.compose.yaml --profile ichi-service up -d --build --wait
   ```

   Overlay service dùng `ICHI_PORT` cho cổng host và 4002 trong container. Broker bind host `127.0.0.1:1883`. Container Ichi gọi broker qua mạng Compose. Khi cần dừng, dùng `docker compose stop` với cùng bộ file. Giữ volume `ichi-mosquitto-data` khi thay container. Mật khẩu admin trong ENV dùng để bootstrap Dynamic Security lần đầu. Đổi mật khẩu account đã tồn tại qua quản trị broker rồi đồng bộ secret Ichi.

## Test và Postman

`npm run test:all` chạy model, REST, MQTT, presence, realtime và E2E. `npm run test:e2e` chạy riêng nghiệm thu. `npm run test:load` chạy các tier cố định 10, 50 và 100 thiết bị. Các fixture tự tạo Mosquitto Docker, MongoDB và JWT riêng. Chúng ghi đè URI ứng dụng bằng MongoDB tạm. Trên Windows có thể đặt `ICHI_DOCKER_BIN` nếu CLI chưa nằm trong PATH. MongoDB 7.0.24 được tải nếu chưa có cache.

Import [OpenAPI](openapi.json) vào Swagger Editor hoặc import [Postman Collection](ichi.postman_collection.json). Đặt `baseUrl` và `accessToken` trong môi trường Postman cục bộ. Chạy Create device, Issue Device Token rồi Create datastream. Collection điền `deviceId` và `commandId` từ response tạo thành công. Provision simulator với token một lần, rồi gọi state/history và command. Datastream mẫu V1 là boolean hai chiều. Để gửi mẫu nhiệt độ, tạo thêm V0 float hướng input. Các request xóa và thu hồi nằm trong thư mục Cleanup.

## Biến môi trường

| Biến | Mặc định hoặc phạm vi sử dụng |
| --- | --- |
| `ICHI_HOST`, `ICHI_PORT` | `127.0.0.1`, `4002` khi chạy Node. Container bind nội bộ `0.0.0.0:4002`. |
| `MONGODB_URI`, `MONGODB_URI_FILE` | Dùng database hiện có. Process ENV ưu tiên giá trị trực tiếp rồi tới file secret. Root `.env` dùng khi hai biến chưa được cấu hình. |
| `MONGODB_DNS_SERVERS` | Danh sách IP phân cách bằng dấu phẩy dùng cho URI SRV. |
| `ICHI_MQTT_URL` | `mqtt://127.0.0.1:1883`. Production dùng `mqtts://` và URI không chứa credentials. |
| `ICHI_MQTT_USERNAME`, `ICHI_MQTT_PASSWORD`, `ICHI_MQTT_PASSWORD_FILE` | Account phục vụ MQTT subscription và gửi command. Broker Compose local mặc định username `ichi-iot`. |
| `ICHI_MQTT_ADMIN_USERNAME`, `ICHI_MQTT_ADMIN_PASSWORD`, `ICHI_MQTT_ADMIN_PASSWORD_FILE` | Username mặc định `admin`. Mật khẩu riêng cho issue/rotate/revoke token. |
| `ICHI_AUTH_ISSUER`, `ICHI_AUTH_AUDIENCE`, `ICHI_AUTH_JWKS_URL` | JWT RS256/ES256 có `sub` và `exp`. Cấu hình đủ ba trường để sử dụng REST quản lý thiết bị và realtime. |
| `ICHI_CORS_ORIGINS` | Danh sách origin chính xác, phân cách bằng dấu phẩy. |
| `ICHI_TELEMETRY_MAX_BYTES`, `ICHI_TELEMETRY_MAX_PINS`, `ICHI_TELEMETRY_MESSAGES_PER_MINUTE` | 8192 bytes, 32 pin, 60 bản tin mới/phút mỗi thiết bị. |
| `ICHI_TELEMETRY_CONCURRENCY` | 4 gói QoS 1 đồng thời trên consumer, cấu hình 1–16. Dùng 1 để trở về đường nhận tuần tự của MQTT.js. |
| `ICHI_TELEMETRY_STATE_BATCH_SIZE` | 16 thao tác DeviceState mỗi bulk trong một bản tin, cấu hình 1–256. Dùng 1 để ghi từng pin. |
| `ICHI_TELEMETRY_RETENTION_DAYS`, `ICHI_COMMAND_RETENTION_DAYS` | 30 ngày theo thời điểm đo, 7 ngày sau deadline lệnh. Receipt có retention dài hơn để phục hồi QoS 1. |
| `ICHI_COMMAND_TTL_MS`, `ICHI_COMMAND_RETRY_MS`, `ICHI_COMMAND_MAX_ATTEMPTS`, `ICHI_COMMANDS_PER_MINUTE` | 30000 ms, 2500 ms, 3 lần, 20 lệnh mới/phút mỗi thiết bị. |
| `ICHI_HEARTBEAT_INTERVAL_SECONDS`, `ICHI_HEARTBEAT_TIMEOUT_SECONDS` | 30 giây cho thiết bị/simulator, 90 giây cho Ichi. Timeout lớn hơn interval. |
| `ICHI_SIMULATOR_DEVICE_ID`, `ICHI_SIMULATOR_TOKEN` | Giá trị cấp qua REST cho simulator. |
| `ICHI_SIMULATOR_PIN`, `ICHI_SIMULATOR_MESSAGES`, `ICHI_SIMULATOR_LISTEN_MS` | `V0`, 1 mẫu, 0 ms nghe lệnh. Dùng messages bằng 0 nếu chỉ nghe. |
| `ICHI_SIMULATOR_PRESENCE`, `ICHI_SIMULATOR_DISCONNECT`, `ICHI_SIMULATOR_FAIL_COMMANDS` | `0`, `graceful`, `0`. Bật presence bằng `1`, ngắt `unexpected` hoặc giả lập lệnh lỗi bằng `1`. |
| `ICHI_DOCKER_BIN` | Đường dẫn Docker CLI tùy chọn, chỉ cho fixture. |

Giá trị ENV trực tiếp không rỗng ưu tiên file `*_FILE`. File secret là văn bản một dòng. `NODE_EXTRA_CA_CERTS` có thể trỏ tới CA riêng được mount read-only trước khi khởi động Node. Compose có thêm `ICHI_LOCAL_ENV_FILE` để đổi file env local. Mẫu VPS dùng `ICHI_IMAGE`, `ICHI_PRODUCTION_ENV_FILE`, `ICHI_MONGO_SECRET`, `ICHI_MQTT_SECRET`, `ICHI_MQTT_ADMIN_SECRET`, `ICHI_CPUS` và `ICHI_MEMORY`. Ba biến secret Compose nhận đường dẫn file trên host.

## Chuẩn bị VPS, HTTPS và MQTT TLS

Mẫu [Compose production](../../../deploy/ichi/compose.production.example.yaml) và [ENV production](../../../deploy/ichi/production.env.example) dành cho bước triển khai sau. Mẫu chỉ có Ichi, kết nối MongoDB hiện tại qua mạng riêng và broker TLS đã cấu hình. Triển khai một instance Ichi cho một broker để giữ khóa per-device, persistent consumer và Socket.IO rooms nhất quán.

- Đặt HTTPS reverse proxy trước Ichi `127.0.0.1:4002`. Giữ nguyên path `/api/v1/iot/` và cho phép WebSocket upgrade cùng long polling tại `/api/v1/iot/socket.io`. Đặt proxy timeout lớn hơn tổng ping interval và ping timeout. Ví dụ location bên dưới đặt trong reverse proxy đã có TLS. [Socket.IO reverse proxy](https://socket.io/docs/v4/reverse-proxy/)

  ```nginx
  location /api/v1/iot/socket.io {
      proxy_pass http://127.0.0.1:4002;
      proxy_http_version 1.1;
      proxy_set_header Upgrade $http_upgrade;
      proxy_set_header Connection $connection_upgrade;
      proxy_set_header Host $host;
      proxy_read_timeout 75s;
  }
  location /api/v1/iot/ {
      proxy_pass http://127.0.0.1:4002;
      proxy_set_header Host $host;
      client_max_body_size 16k;
  }
  ```

  Trong khối `http` của NGINX, khai báo `map $http_upgrade $connection_upgrade { default upgrade; '' close; }`.
- Cấu hình Mosquitto TLS listener trên 8883 với chứng chỉ đúng hostname, chuỗi CA và private key riêng. Giữ `allow_anonymous false`, Dynamic Security và volume persistence. Nếu cần 1883, giới hạn vào mạng riêng. Ichi dùng `mqtts://mqtt.example.org:8883`. ESP32 xác minh CA và hostname. Kiểm tra issue token, ACL, QoS 1 và LWT ở staging. [Mosquitto listener và TLS](https://mosquitto.org/man/mosquitto-conf-5.html)
- Đặt URI MongoDB và mật khẩu broker trong file secret tách biệt. Đảm bảo user Node trong container đọc được file mount. Cấp quyền cần cho collection `ichi_*`, gồm quyền khởi tạo collection/index và `collMod` khi thay đổi TTL. Sao lưu trước khi đổi retention.
- Mẫu bắt đầu với 1 CPU và 512 MiB RAM cho Ichi. Broker local đặt 0,5 CPU và 256 MiB RAM. Bật `restart: unless-stopped`, health check và xoay log 3 file × 5 MiB. Restart policy xử lý khi process dừng. Thiết lập cảnh báo riêng cho health 503. Mẫu dùng `init` và 15 giây để Ichi đóng HTTP, MQTT, Socket.IO và MongoDB. Đo trên staging trước khi định cỡ VPS. [Docker Compose service options](https://docs.docker.com/reference/compose-file/services/)
- Sao lưu MongoDB và volume Dynamic Security theo quy trình vận hành. Khi rollback, quay về image đã kiểm định và giữ database cùng volume. Kiểm tra health, REST đã đăng nhập, Socket.IO qua HTTPS và MQTT TLS sau mỗi lần đổi cấu hình.
