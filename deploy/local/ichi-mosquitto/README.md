# Ichi MQTT trên máy local

Chạy các lệnh từ thư mục gốc backend. Nếu chưa có `services/ichi-iot/.env`, sao chép `services/ichi-iot/.env.example` thành file đó. Đặt `ICHI_MQTT_PASSWORD` thành mật khẩu local riêng. Ichi và Compose dùng cùng file này cho thông tin đăng nhập broker.

```powershell
docker compose --env-file services/ichi-iot/.env -f deploy/local/ichi-compose.yaml up -d --wait
```

Broker chỉ publish cổng trên host tại `127.0.0.1:1883`. Nếu Ichi đang chạy từ trước khi thêm username/password, khởi động lại Ichi một lần để nạp cấu hình. Khi broker dừng rồi chạy lại với cùng thông tin đăng nhập, MQTT.js tự kết nối lại. Sau khi đổi mật khẩu, chạy lại lệnh Compose với `--force-recreate` và khởi động lại Ichi.

## Kiểm tra

Lệnh ở terminal thứ nhất đăng ký nhận một bản tin và đợi tối đa 15 giây.

```powershell
docker compose --env-file services/ichi-iot/.env -f deploy/local/ichi-compose.yaml exec -T ichi-mosquitto mosquitto_sub -o /run/ichi-mosquitto/client.conf -h 127.0.0.1 -t ichi/local/smoke -q 1 -C 1 -W 15
```

Terminal thứ hai gửi bản tin và kiểm tra Ichi.

```powershell
docker compose --env-file services/ichi-iot/.env -f deploy/local/ichi-compose.yaml exec -T ichi-mosquitto mosquitto_pub -o /run/ichi-mosquitto/client.conf -h 127.0.0.1 -t ichi/local/smoke -q 1 -m ichi-ok
curl.exe -sS -i http://127.0.0.1:4002/api/v1/iot/health
```

Subscriber nhận `ichi-ok`. Ichi trả HTTP 200 khi MongoDB và MQTT đều ở trạng thái `up`. Dữ liệu broker nằm trong volume `ichi-mosquitto-data`.

## Dynamic Security cho Device Token

Thêm `ICHI_MQTT_ADMIN_PASSWORD` vào `services/ichi-iot/.env` với mật khẩu riêng, khác `ICHI_MQTT_PASSWORD`. Overlay dùng tài khoản bootstrap `admin` của Mosquitto. Khởi động broker với cả hai file Compose rồi khởi động lại một instance Ichi để Ichi cấu hình tài khoản dịch vụ và ACL thiết bị.

```powershell
docker compose --env-file services/ichi-iot/.env -f deploy/local/ichi-compose.yaml -f deploy/local/ichi-device-auth.compose.yaml up -d --wait
```

Nếu cổng 1883 đang do Mosquitto chạy trực tiếp trên Windows giữ, dừng broker đó trước khi bật overlay. Dynamic Security lưu cấu hình bền vững trong volume broker. Mật khẩu admin trong env chỉ dùng để khởi tạo file ở lần chạy đầu. Khi cần đổi mật khẩu tài khoản quản trị hoặc tài khoản dịch vụ đã tồn tại, dùng quản trị Dynamic Security và cập nhật env tương ứng.

Với overlay, chạy publish/subscribe bằng một MQTT client đã cấu hình username và password của tài khoản dịch vụ. Health check của container kiểm tra tài khoản quản trị và plugin. Ichi tự cấp role thiết bị sau khi kết nối được tới kênh điều khiển.

Listener này chỉ dùng trên loopback cho thử nghiệm local. Với MQTT TLS, bổ sung listener có certificate/key và cấu hình Ichi bằng `ICHI_MQTT_URL=mqtts://...`. Nếu dùng CA riêng, nạp CA qua `NODE_EXTRA_CA_CERTS` trước khi khởi động Node.js.
