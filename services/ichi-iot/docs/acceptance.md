# Nghiệm thu Backend Ichi IoT Service

## Kiểm thử local

| Bộ kiểm thử | Kết quả |
| --- | --- |
| Models, cấu hình, Device Management và Datastream | PASS 26/26 |
| Device Token và MQTT ACL | PASS 7/7 |
| Telemetry | PASS 8/8 |
| Command và ACK | PASS 10/10 |
| Presence, heartbeat và LWT | PASS 8/8 |
| Socket.IO realtime | PASS 9/9 |
| E2E trên entry point Ichi, Mosquitto Docker, MongoDB riêng và ESP32 simulator | PASS 1/1 |
| Main API và Firmware Service | PASS 11/11 |
| Load test cách ly 10, 50 và 100 thiết bị | PASS cả ba mức |
| Docker build và Compose smoke | PASS |
| OpenAPI 3.1 và Postman Collection v2.1 | PASS, 23 thao tác REST tương ứng |

E2E tạo thiết bị, cấp token, tạo datastream, gửi heartbeat và telemetry, đọc current state và lịch sử, nhận Socket.IO realtime, gửi lệnh từ REST và xác nhận ACK thực thi từ simulator. E2E cũng xác nhận ACL chéo, token cũ mất quyền sau rotate/revoke, LWT, snapshot sau broker restart, xóa dữ liệu Ichi của thiết bị và graceful shutdown. Test đối chiếu log của backend và simulator với token đã dùng, và kiểm tra REST thông thường ẩn các trường credentials.

Docker smoke dùng project có tên riêng và cổng host động. Ichi chạy dưới user `node`, đọc secret file, đạt health HTTP 200 với MongoDB và MQTT up. Sau khi restart broker, Ichi phục hồi readiness và file Dynamic Security vẫn nằm trong volume. Fixture chỉ dọn tài nguyên test mà nó vừa tạo. Mẫu production Compose đã kiểm tra cấu hình, chưa chạy trên VPS.

## Số liệu tải giới hạn

Đo trên Windows, Node.js 24.16.0, AMD Ryzen 7 7435HS với 16 logical CPU, Mosquitto 2.1.4 Docker và MongoDB 7.0.24 test. Mỗi mức giữ đồng thời 10, 50 hoặc 100 kết nối MQTT. Sau provisioning, các client gửi ba đợt dồn, mỗi thiết bị một mẫu QoS 1 mỗi đợt. Đợt sau đợi state của đợt trước tới Socket.IO. Presence gửi một lần trong đợt đầu. Kết quả xác nhận đủ 480 mẫu và đúng một state mới nhất mỗi pin. Fixture không lấy URI của database thật.

| Thiết bị | Mẫu lưu | P50 / P95 / max từ MQTT gửi đến Socket.IO state | CPU Ichi trung bình trên 1 lõi | RSS Ichi trước / đỉnh | Telemetry ghi/giây | MongoDB insert / update |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 30 | 104 / 223 / 243 ms | 58,4% | 133,7 / 155,3 MiB | 46,8 | 30 / 70 |
| 50 | 150 | 396 / 839 / 968 ms | 47,2% | 163,2 / 169,5 MiB | 62,8 | 150 / 350 |
| 100 | 300 | 735 / 1595 / 1875 ms | 46,5% | 176,1 / 186,2 MiB | 65,6 | 300 / 700 |

CPU và RSS chỉ tính tiến trình Ichi. Số thao tác MongoDB lấy từ bộ đếm cấp instance test, gồm các cập nhật state, receipt và presence. Tốc độ ghi là số document Telemetry logic chia cho thời gian nhận đầy đủ state của ba đợt. `explain()` xác nhận truy vấn lịch sử theo thiết bị và timestamp dùng index ở cả ba mức. P95 tăng khi dồn bản tin vào một consumer tuần tự. Số liệu này là baseline của tải ngắn trên máy local.

## Rà soát và giới hạn

| Hạng mục | Kết quả |
| --- | --- |
| Xác thực và ownership | REST và Socket.IO cùng xác minh JWT, issuer, audience và thời hạn. REST kiểm tra owner. Socket.IO kiểm tra lại owner lúc gửi, dọn room mất quyền và ngắt socket hết hạn. |
| MQTT và CORS | Dynamic Security dùng account riêng theo thiết bị và ACL đúng topic. CORS lấy origin từ ENV. Mosquitto giới hạn packet 128 KiB và hàng đợi 1000 gói hoặc 8 MiB mỗi client. |
| Validation và rate limit | REST giới hạn JSON 16 KiB. MQTT kiểm tra payload, kiểu dữ liệu, hướng và khoảng pin. Telemetry mặc định 60 message/phút mỗi thiết bị, command 20 lệnh/phút và Socket.IO 24 thao tác đăng ký/hủy trong 10 giây. Các REST route còn lại dựa vào JWT và giới hạn reverse proxy nếu cần kiểm soát tốc độ toàn host. |
| MongoDB | Dùng database hiện tại và collection `ichi_*`. Device ID, pin/device và command ID dùng unique index thích hợp. Lịch sử có phân trang tối đa 100 bản ghi mỗi request, TTL cấu hình được. Telemetry ưu tiên time-series và hỗ trợ collection thường đã tồn tại. |
| Cleanup và phục hồi | Worker, MQTT handler, room, timer và Socket.IO listener có giới hạn và cleanup. Command retry theo deadline và số lần tối đa. Tests kiểm tra reconnect, ghi lại sau MongoDB lỗi và shutdown. Tải ngắn có đo đỉnh RSS. Chưa đo xu hướng heap bằng soak test dài. |
| Credentials | Device Token chỉ trả ở lúc issue/rotate. Ichi giữ hash và Mosquitto quản lý thông tin xác thực bằng Dynamic Security. API thông thường, Socket.IO và log đã kiểm thử không trả hoặc ghi token. Container hỗ trợ đọc mật khẩu và MongoDB URI từ file secret. `npm audit --omit=dev` báo 0 lỗ hổng đã biết tại thời điểm chạy. |

Mô hình hiện tại dùng một Ichi consumer và Socket.IO adapter trong process. Khi mất kết nối dài hơn giới hạn hàng đợi broker, có thể mất backlog MQTT. Snapshot và REST phục hồi dữ liệu đã lưu. Cần đo soak, ngưỡng tải VPS và kiểm tra HTTPS/MQTT TLS bằng chứng chỉ thật ở staging trước triển khai. Áp dụng [đặc tả firmware](firmware.md) khi bắt đầu phần ESP32 và kiểm chứng trên phần cứng. Prompt này chỉ kiểm thử simulator, chưa triển khai VPS hoặc build firmware mới.
