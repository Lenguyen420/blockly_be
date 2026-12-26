# Ichi Device Management

[Ichi IoT Guest Session](docs/guest-session.md) hướng dẫn cấu hình chế độ IoT thật, phân quyền, giới hạn và khôi phục phiên khách.

Trong `.env` của Ichi, đặt `ICHI_AUTH_ISSUER`, `ICHI_AUTH_AUDIENCE` và `ICHI_AUTH_JWKS_URL` theo nhà cung cấp đăng nhập. Dùng audience dành cho API Ichi. Gửi access token JWT đã ký bằng RS256 hoặc ES256 trong header `Authorization: Bearer <token>`. Ichi lấy `ownerId` từ claim `sub`. Khi chưa cấu hình nhà cung cấp, API thiết bị trả 503 và health vẫn hoạt động.

| Phương thức | URL | Hành vi |
| --- | --- | --- |
| POST | `/api/v1/iot/devices` | Cần `name` và `boardType`. Server sinh `deviceId`. |
| GET | `/api/v1/iot/devices` | Nhận `limit`, `offset`, `search`, `boardType`, `projectId`, `status`. Tìm theo tên hoặc ID trong danh sách của người dùng. |
| GET, PATCH, DELETE | `/api/v1/iot/devices/:id` | Xem, sửa hoặc xóa thiết bị của người dùng. ID không tồn tại hoặc thuộc người dùng khác trả 404. |

Các mã bo mạch gồm `esp32-devkit-v1`, `esp32`, `esp32-s3`, `esp32-c3` và `homebit-v3`. POST và PATCH cũng nhận `projectId`, `status`, `firmwareVersion` và `lastSeen`. Đặt `projectId` thành `null` để gỡ liên kết. `ownerId` và thông tin MQTT do server quản lý.

DELETE ẩn thiết bị, thu hồi quyền MQTT và dọn datastream, trạng thái, telemetry và lệnh. Nếu dọn dở, gửi lại DELETE để tiếp tục. Việc tạo thiết bị qua CRUD chưa cấp token.

Chạy `npm test` trong thư mục Ichi để kiểm thử trên MongoDB tạm.

## Device Token và MQTT

Ba endpoint dưới đây yêu cầu access token người dùng và quyền sở hữu thiết bị.

| Phương thức và đường dẫn | Kết quả |
| --- | --- |
| `POST /api/v1/iot/devices/:id/token` | Cấp token cho thiết bị chưa có token, trả 201. |
| `POST /api/v1/iot/devices/:id/token/rotate` | Ngắt phiên cũ và đổi token, trả 200. |
| `DELETE /api/v1/iot/devices/:id/token` | Xóa tài khoản MQTT của thiết bị và ngắt phiên, trả 204 khi broker xác nhận. |

Hai lệnh cấp token trả `data.deviceId`, `data.username` và `data.token` một lần. Dùng `deviceId` làm MQTT client ID và username, dùng token làm password. Tài khoản Ichi chỉ dùng nội bộ. Với prefix `ichi/devices/{deviceId}`, thiết bị publish `telemetry`, `status`, `ack` và subscribe chính xác `command`.

Chạy một instance Ichi khi dùng Dynamic Security local. Nếu broker hoặc MongoDB lỗi giữa các bước, API trả 503 và tiến trình xử lý lại việc thu hồi đang chờ khi có kết nối. Nếu Ichi mất đường quản trị tới broker nhưng thiết bị vẫn truy cập broker được, phiên cũ có thể còn hoạt động đến khi broker xác nhận thu hồi. Nếu lần cấp hoặc rotate thất bại, chờ thu hồi hoàn tất rồi cấp token mới.

Chạy `npm run test:device-auth` khi Docker Desktop ở chế độ Linux containers trên Windows, hoặc khi Docker Engine đang chạy trên Linux. Test tự tạo container Mosquitto `2.1.4-alpine`, cấp mật khẩu ngẫu nhiên, chọn cổng loopback riêng và dùng MongoDB test độc lập. Container giữ volume riêng khi thử dừng/khởi động lại, rồi dọn container và các volume của nó khi kết thúc. Test cần Docker CLI trong PATH hoặc được chỉ định qua `ICHI_DOCKER_BIN`, với Docker Engine cùng máy chạy Node.js. Broker trong Compose của ứng dụng tiếp tục chạy bên cạnh fixture.

## Virtual Pin và Datastream

Các route Datastream dùng cùng access token và quyền sở hữu như Device Management.

| Phương thức | Đường dẫn | Hành vi |
| --- | --- | --- |
| POST | `/api/v1/iot/devices/:id/datastreams` | Tạo pin `V0`–`V255`. Gửi `virtualPin`, `name`, `dataType` và `direction`. Pin trùng trong cùng thiết bị trả 409. |
| GET | `/api/v1/iot/devices/:id/datastreams` | Nhận `limit`, `offset`, `search`, `virtualPin`, `dataType` và `direction`. Tìm theo tên hoặc mã pin. |
| GET, PATCH, DELETE | `/api/v1/iot/devices/:id/datastreams/:virtualPin` | Đọc, chỉnh cấu hình hoặc xóa pin. Thiết bị của chủ khác trả 404. |

`dataType` nhận `integer`, `float`, `boolean` và `string`. `input` cho dữ liệu từ thiết bị lên server, `output` cho lệnh từ server xuống thiết bị, còn `bidirectional` hỗ trợ cả hai. `min` và `max` chỉ áp dụng cho kiểu số. Default phải đúng kiểu và nằm trong khoảng đã đặt. Với PATCH, dùng `null` để xóa `unit`, `min`, `max` hoặc `defaultValue`. Mã pin là định danh cố định của datastream.

Khi đổi kiểu hoặc giới hạn, server giữ DeviceState còn hợp lệ và loại bỏ giá trị không còn hợp lệ. Khi xóa pin, server xóa DeviceState tương ứng. Nếu bước dọn state trả 503, gửi lại PATCH hoặc DELETE. Lịch sử Telemetry được giữ theo retention hiện có. Datastream cũ trong khoảng pin được hỗ trợ được đọc theo ánh xạ `number` → `float`, `read` → `input`, `write` → `output` và `read-write` → `bidirectional`.

Chạy `npm run test:datastreams` để kiểm thử trên MongoDB test riêng.

## MQTT Telemetry

Thiết bị publish JSON với QoS 1 tới `ichi/devices/{deviceId}/telemetry`. Ichi lấy ID từ topic và kiểm tra quyền thiết bị cùng Datastream hiện tại. `messageId` là ID duy nhất trong phạm vi thiết bị. Khi gửi lại một bản tin, giữ nguyên ID và nội dung.

Payload cho một Virtual Pin.

```json
{"messageId":"sample-001","virtualPin":"V0","value":24.5}
```

Payload cho nhiều Virtual Pin.

```json
{"messageId":"sample-002","values":[{"virtualPin":"V0","value":24.5},{"virtualPin":"V1","value":58}]}
```

`timestamp` là ISO 8601 với múi giờ. Khi bỏ trường này, Ichi dùng thời gian server nhận. Ichi lưu cả `deviceTimestamp` và `receivedAt`, dùng `timestamp` để xếp thứ tự. Mẫu đến muộn vẫn vào lịch sử trong thời hạn lưu, còn state giữ mẫu mới nhất. Batch có một giá trị sai sẽ bị từ chối toàn bộ. Mặc định Ichi nhận tối đa 8 KiB, 32 pin và 60 message mới mỗi phút trên mỗi thiết bị. Các giới hạn có trong `.env.example`.

Ichi chạy một consumer active trên mỗi broker. Khi MongoDB lỗi trước PUBACK, phiên MQTT persistent cho phép Mosquitto gửi lại message chưa xác nhận. MongoDB giữ receipt có TTL để tiếp tục một batch ghi dở và khử trùng lặp trong thời gian lưu. PUBACK gửi cho ESP32 chỉ xác nhận broker đã nhận message.

| Endpoint | Kết quả |
| --- | --- |
| `GET /api/v1/iot/devices/:id/state` | Giá trị mới nhất trên các pin đã báo cáo. |
| `GET /api/v1/iot/devices/:id/state/:virtualPin` | Giá trị mới nhất của một pin. |
| `GET /api/v1/iot/devices/:id/telemetry` | Lịch sử từ mới nhất, hỗ trợ `virtualPin`, `from`, `to`, `limit` và `offset`. Khoảng `from`–`to` gồm cả hai đầu. |

Các endpoint yêu cầu access token của chủ thiết bị. Để chạy simulator, cấu hình pin `V0` kiểu `float`, hướng `input` hoặc `bidirectional`, với khoảng cho phép 20–31.9. Cấp token cho thiết bị và đặt `ICHI_SIMULATOR_DEVICE_ID`, `ICHI_SIMULATOR_TOKEN` trong biến môi trường của terminal. Có thể đổi pin bằng `ICHI_SIMULATOR_PIN` và số lượng mẫu bằng `ICHI_SIMULATOR_MESSAGES`.

```powershell
npm run simulate:esp32
npm run test:telemetry
```

Test chạy Mosquitto Docker thật và MongoDB test riêng, sử dụng cùng fixture Docker với Device Auth.

## Device Command và MQTT ACK

| Endpoint                                          | Kết quả                                                                                                                                                                        |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /api/v1/iot/devices/:id/commands`           | Kiểm tra quyền sở hữu, token đang có hiệu lực, kiểu, hướng và giới hạn của pin. Trả `202 Accepted`, `data.commandId` và header `Location`.                                     |
| `GET /api/v1/iot/devices/:id/commands`            | Lịch sử mới nhất trước. Hỗ trợ `virtualPin`, `status`, `from`, `to`, `limit` (1–100) và `offset`. Khoảng thời gian ISO 8601 có múi giờ lọc theo `createdAt` và gồm cả hai đầu. |
| `GET /api/v1/iot/devices/:id/commands/:commandId` | Trạng thái, số lần thử gửi, thời hạn, lỗi và `actualValue` nếu thực thi thành công.                                                                                            |

Gửi access token của chủ thiết bị trong header `Authorization`. POST nhận JSON như bên dưới. Có thể bỏ `ttlMs` để dùng giá trị mặc định hoặc gửi `expiresAt` dạng ISO 8601 để chỉ định thời hạn tuyệt đối trong 120 giây tới. Chỉ các pin `output` hoặc `bidirectional` nhận lệnh.

```json
{ "virtualPin": "V1", "value": 5, "ttlMs": 30000 }
```

Ichi publish JSON tới `ichi/devices/{deviceId}/command` với MQTT 5, QoS 1 và `retain=false`. Các lần thử lại mang cùng ID, dữ liệu và thời hạn.

```json
{
  "commandId": "a07894cc-d38e-4a24-a2da-194b5a2191a0",
  "virtualPin": "V1",
  "value": 5,
  "expiresAt": "2026-12-21T10:00:30+07:00"
}
```

Thiết bị dùng phiên MQTT sạch (Clean Start và Session Expiry Interval bằng 0), bỏ qua lệnh sau `expiresAt`, lưu kết quả thực thi theo `commandId` cho tới hết hạn, và gửi lại cùng ACK nếu nhận bản sao. Thiết bị publish ACK JSON tới `ichi/devices/{deviceId}/ack` với QoS 1 và `retain=false`. ACK thành công cần `value` là giá trị thiết bị thực sự áp dụng, kể cả khi khác giá trị yêu cầu. `virtualPin` trong ACK là tùy chọn và phải khớp với lệnh nếu có.

```json
{
  "commandId": "a07894cc-d38e-4a24-a2da-194b5a2191a0",
  "virtualPin": "V1",
  "status": "acknowledged",
  "value": 4
}
```

```json
{
  "commandId": "a07894cc-d38e-4a24-a2da-194b5a2191a0",
  "virtualPin": "V1",
  "status": "failed",
  "error": "Actuator jammed."
}
```

- `pending` là lệnh đã lưu. `sent` ghi nhận PUBACK thành công từ broker có subscription khớp. Chỉ ACK thực thi hợp lệ mới đưa lệnh tới `acknowledged` và ghi DeviceState. ACK có thể tới trước PUBACK và hoàn tất lệnh trực tiếp từ `pending`.
- `failed` ghi nhận ACK lỗi hoặc lệnh mất quyền gửi do thay đổi token hay Datastream. `expired` ghi nhận lệnh hết hạn khi server chưa nhận ACK hợp lệ. ACK đến sau hạn hoặc trùng lặp không đổi kết quả đã ghi.
- Ichi mặc định chờ 30 giây, thử tối đa 3 lần, cách nhau ít nhất 2,5 giây và nhận tối đa 20 lệnh mới trong 60 giây cho mỗi thiết bị. Vượt giới hạn trả HTTP 429. Biến cấu hình tương ứng là `ICHI_COMMAND_TTL_MS`, `ICHI_COMMAND_MAX_ATTEMPTS`, `ICHI_COMMAND_RETRY_MS` và `ICHI_COMMANDS_PER_MINUTE`. Lịch sử được dọn theo `ICHI_COMMAND_RETENTION_DAYS`.
- Khi broker mất kết nối, worker đợi subscription ACK hoạt động trở lại trước khi gửi. Nếu MongoDB ngắt sau khi lưu ACK thành công, worker tiếp tục ghi DeviceState khi kết nối phục hồi. Lệnh sử dụng cơ chế chạy một instance Ichi như Device Token và Telemetry.

Để simulator chỉ nhận lệnh, đặt `ICHI_SIMULATOR_MESSAGES=0` và `ICHI_SIMULATOR_LISTEN_MS` lớn hơn 0. Đặt `ICHI_SIMULATOR_FAIL_COMMANDS=1` để giả lập lỗi actuator. Simulator dùng cùng biến ID, token và URL MQTT như Telemetry.

```powershell
$env:ICHI_SIMULATOR_MESSAGES = "0"
$env:ICHI_SIMULATOR_LISTEN_MS = "60000"
npm run simulate:esp32
```

Chạy `npm run test:commands` trong thư mục Ichi khi Docker Engine chạy Linux containers. Bộ test tự khởi động Mosquitto Docker và MongoDB test riêng.

## Device Presence, heartbeat và LWT

| Endpoint | Kết quả |
| --- | --- |
| `GET /api/v1/iot/devices/:id/status` | Trả `data.deviceId`, `data.status` và `data.lastSeen` cho chủ thiết bị. |
| `GET /api/v1/iot/devices/summary` | Trả `data.total`, `data.online` và `data.offline` trong phạm vi người dùng đã đăng nhập. |
| `GET /api/v1/iot/devices?status=online` | Lọc danh sách theo trạng thái hiện tại. Dùng `status=offline` để lọc thiết bị offline. |

`status` và `lastSeen` do Ichi quản lý. POST và PATCH Device Management vẫn chấp nhận hai trường cũ nhưng bỏ qua giá trị do client gửi. Thiết bị cũ được tính là offline cho đến khi gửi status hợp lệ, kể cả khi trước đó đã đặt online bằng REST.

Thiết bị dùng `deviceId` làm MQTT client ID và username, và Device Token làm password. Với mỗi lần MQTT CONNECT, tạo `sessionId` UUID mới và `startedAt` ISO 8601 tăng so với phiên trước. Đồng bộ đồng hồ UTC trước khi kết nối. `credentialVersion` là SHA-256 dạng hex chữ thường của chuỗi UTF-8 `ichi-presence:sha256:<SHA256_HEX_CỦA_DEVICE_TOKEN>`. Trường này ràng buộc bản tin đã xếp hàng vào lần cấp token hiện tại. Broker tiếp tục xác thực bằng Device Token. Giữ token ngoài payload MQTT và logs.

Khai báo LWT với payload offline ngay trong MQTT CONNECT. Dùng QoS 1, `retain=false` và topic `ichi/devices/{deviceId}/status` cho LWT và mọi gói presence. Sau CONNACK, publish `online` rồi gửi `heartbeat` mỗi 30 giây theo mặc định. `sentAt` là thời điểm gửi theo ISO 8601 có múi giờ. Tăng `sequence` sau mỗi lần publish mới trong phiên và giữ nguyên khi gửi bản sao. [MQTT 5.0, mục CONNECT và Will Message](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)

```json
{
  "status": "online",
  "sessionId": "a07894cc-d38e-4a24-a2da-194b5a2191a0",
  "startedAt": "2026-12-21T13:00:00Z",
  "credentialVersion": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "sequence": 0,
  "sentAt": "2026-12-21T13:00:00Z"
}
```

Heartbeat có cùng cấu trúc với `status: "heartbeat"`, `sequence` tiếp theo và `sentAt` mới. Khi chủ động ngắt, publish payload offline, chờ PUBACK rồi gửi MQTT DISCONNECT. Khi kết nối bị mất đột ngột, broker dùng chính payload offline đã đăng ký làm LWT.

```json
{
  "status": "offline",
  "sessionId": "a07894cc-d38e-4a24-a2da-194b5a2191a0",
  "startedAt": "2026-12-21T13:00:00Z",
  "credentialVersion": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

- Ichi lấy ID từ topic, bỏ qua status retained, status hết hạn, sequence cũ và bản tin thuộc phiên hoặc lần cấp token cũ. Offline đóng phiên. Sau khi offline do timeout, heartbeat mới của cùng phiên có thể đưa thiết bị trở lại online.
- Cấu hình chu kỳ khuyến nghị cho thiết bị và simulator qua `ICHI_HEARTBEAT_INTERVAL_SECONDS` (30 giây) và thời hạn tại Ichi qua `ICHI_HEARTBEAT_TIMEOUT_SECONDS` (90 giây). Đặt timeout lớn hơn chu kỳ heartbeat. Nếu broker dừng và LWT không tới được, Ichi dùng thời hạn đã lưu trong MongoDB. Khi Ichi khởi động lại, thời hạn chưa hết vẫn có hiệu lực.
- Heartbeat và telemetry hợp lệ cập nhật `lastSeen` theo thời điểm server nhận. Ichi gộp các cập nhật telemetry gần nhau trong cửa sổ tối đa 5 giây để giảm ghi MongoDB. Chỉ bản tin presence gia hạn online. Command vẫn chờ ACK thực thi.
- Sự kiện nội bộ `device.status.changed` chứa `deviceId`, `ownerId`, `status`, `lastSeen` và `reason` cho listener ở Prompt 11. Sự kiện phát khi trạng thái lưu thay đổi và hiện chưa phát ra Socket.IO.

Để chạy simulator chỉ với presence, thiết lập ID và token như phần Telemetry rồi chạy các lệnh dưới đây. Simulator dùng graceful disconnect theo mặc định. Đặt `ICHI_SIMULATOR_DISCONNECT=unexpected` để đóng kết nối và kiểm tra LWT.

```powershell
$env:ICHI_SIMULATOR_PRESENCE = "1"
$env:ICHI_SIMULATOR_MESSAGES = "0"
$env:ICHI_SIMULATOR_LISTEN_MS = "120000"
npm run simulate:esp32
npm run test:presence
```

`test:presence` khởi động Mosquitto Docker thật, cấp tài khoản MQTT riêng và dùng database MongoDB test riêng.

## Tài liệu tích hợp

- [REST API OpenAPI 3.1](docs/openapi.json) và [Postman Collection](docs/ichi.postman_collection.json).
- [MQTT protocol](docs/mqtt.md) và [Socket.IO protocol](docs/socketio.md).
- [Tích hợp Next.js](docs/frontend.md) và [tích hợp ESP-IDF 5.5.4 / PlatformIO](docs/firmware.md).
- [ENV, chạy local và chuẩn bị deploy VPS](docs/operations.md).
- [Nghiệm thu, rà soát và số liệu tải local](docs/acceptance.md).
- [Tối ưu MQTT Telemetry và đo trước/sau](docs/telemetry-performance.md).

## Socket.IO realtime cho Ichi Dashboard

Xem [hợp đồng Socket.IO](docs/socketio.md) cho xác thực, snapshot, reconnect và toàn bộ sự kiện của namespace `/iot`.

