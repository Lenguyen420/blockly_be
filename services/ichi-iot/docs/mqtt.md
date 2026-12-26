# Ichi MQTT protocol

Ichi dùng MQTT 5. Tài khoản thiết bị dùng `deviceId` cho client ID và username, Device Token cho password. Tạo thiết bị và cấp token qua [REST](openapi.json). Lưu token lúc cấp vì REST chỉ trả plaintext một lần. Token hết hiệu lực khi rotate, revoke hoặc xóa thiết bị. Dùng Clean Start và Session Expiry Interval bằng 0 cho client thiết bị. Tài khoản dịch vụ và quản trị Mosquitto chỉ dùng phía backend.

| Topic | Chiều | QoS | Retain |
| --- | --- | --- | --- |
| `ichi/devices/{deviceId}/status` | Thiết bị → Ichi | 1 | false |
| `ichi/devices/{deviceId}/telemetry` | Thiết bị → Ichi | 1 | false |
| `ichi/devices/{deviceId}/command` | Ichi → thiết bị | 1 | false |
| `ichi/devices/{deviceId}/ack` | Thiết bị → Ichi | 1 | false |

Thiết bị subscribe đúng topic `command` của mình. Dynamic Security từ chối kết nối anonymous, truy cập topic chéo và wildcard của thiết bị. Ichi lấy danh tính từ topic. MQTT PUBACK xác nhận ở tầng giao vận. Trạng thái thực thi command đến từ bản tin ACK ứng dụng. [OASIS MQTT 5.0](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)

## Presence và Last Will

Mỗi MQTT CONNECT dùng UUID `sessionId` mới và `startedAt` UTC tăng so với phiên trước. Đồng bộ đồng hồ trước khi kết nối. Tạo `credentialVersion` bằng SHA-256 hex chữ thường của chuỗi UTF-8 `ichi-presence:sha256:<SHA256_HEX_CỦA_DEVICE_TOKEN>`. Giá trị này ràng buộc trạng thái vào lần cấp token. Mosquitto vẫn yêu cầu token làm password.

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

Sau CONNACK, publish `online` và gửi `heartbeat` mỗi 30 giây với sequence tăng và `sentAt` mới. Khi gửi lại bản sao, giữ nguyên sequence và payload. Khai báo payload sau làm LWT trong CONNECT và gửi cùng payload khi chủ động ngắt. Với ngắt chủ động, chờ PUBACK trước DISCONNECT.

```json
{
  "status": "offline",
  "sessionId": "a07894cc-d38e-4a24-a2da-194b5a2191a0",
  "startedAt": "2026-12-21T13:00:00Z",
  "credentialVersion": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

LWT hoặc offline chủ động đóng phiên. Ichi tự đánh offline sau 90 giây theo mặc định. Heartbeat tươi có thể khôi phục phiên bị timeout. Trạng thái từ phiên hoặc lần cấp token cũ bị bỏ qua. Heartbeat và telemetry hợp lệ cập nhật `lastSeen`. Chỉ presence gia hạn online.

## Telemetry và Virtual Pin

Gửi một pin hoặc mảng `values` gồm các pin riêng biệt. Các pin hợp lệ là `V0` đến `V255`. Thiết bị chỉ gửi vào Datastream `input` hoặc `bidirectional`. Giá trị là integer, float, boolean hoặc string theo cấu hình Datastream, kèm giới hạn `min` và `max` nếu có.

```json
{"messageId":"sample-001","virtualPin":"V0","value":24.5}
```

```json
{"messageId":"sample-002","timestamp":"2026-12-21T13:00:00Z","values":[{"virtualPin":"V0","value":24.5},{"virtualPin":"V2","value":true}]}
```

`messageId` dài tối đa 128 ký tự, gồm chữ, số, dấu chấm, gạch dưới, dấu hai chấm và gạch ngang. Giữ nguyên ID và payload khi gửi lại. Ichi lưu `receivedAt`; nếu thiết bị bỏ `timestamp`, server dùng thời điểm nhận. Telemetry đến trễ có thể vẫn vào lịch sử trong thời gian lưu nhưng không ghi đè state mới hơn. Sai một giá trị làm cả batch bị bỏ qua. Mặc định tối đa 8 KiB, 32 pin và 60 bản tin mới/phút mỗi thiết bị. Dữ liệu vượt giới hạn hoặc không hợp lệ bị bỏ qua, không có ACK lỗi ứng dụng cho telemetry. Đọc state và lịch sử qua REST để kiểm chứng.

## Command và ACK

Tạo lệnh qua `POST /api/v1/iot/devices/{id}/commands`. Ichi gửi tới pin `output` hoặc `bidirectional`, QoS 1 và không retain. Ví dụ bản tin từ Ichi.

```json
{"commandId":"26d4b084-d28f-495a-91f8-d693ecbd646d","virtualPin":"V1","value":true,"expiresAt":"2026-12-21T13:00:30Z"}
```

Kiểm tra deadline trước khi thực thi. Ghi nhớ kết quả theo `commandId` đến hết hạn để retry chỉ gửi lại ACK cũ. Trả giá trị thực tế đã áp dụng, kể cả khi khác giá trị gửi xuống. `virtualPin` trong ACK là tùy chọn và phải khớp nếu có.

```json
{"commandId":"26d4b084-d28f-495a-91f8-d693ecbd646d","status":"acknowledged","value":true}
```

```json
{"commandId":"26d4b084-d28f-495a-91f8-d693ecbd646d","status":"failed","error":"Relay feedback unavailable"}
```

Ichi bỏ qua ACK sai quyền, sai pin, sai giới hạn, trùng hoặc đến sau deadline. Duration mặc định 30 giây, tối đa 3 lần thử cách nhau ít nhất 2,5 giây. Dùng cùng command ID trong tất cả retry. Ichi chỉ cập nhật DeviceState sau ACK thực thi thành công. `failed` là lỗi thực thi hoặc mất điều kiện gửi. `expired` là quá hạn mà chưa nhận ACK hợp lệ.

## Giới hạn và phục hồi

- Presence giới hạn 1024 bytes và ACK giới hạn 2048 bytes. Listener broker giới hạn packet 128 KiB, hàng đợi mỗi client tối đa 1000 bản tin hoặc 8 MiB. Khi cửa sổ hàng đợi đầy trong outage, thiết bị nên giữ số liệu quan trọng theo chính sách của mình và Frontend dùng REST để đồng bộ phần đã lưu.
- Khi đứt mạng, reconnect có backoff rồi tạo presence session mới, subscribe lại đúng topic command và tiếp tục telemetry. Token bị broker từ chối cần được cấp lại qua REST từ tài khoản chủ sở hữu.
- Khi mất MongoDB, Ichi giữ phiên consumer persistent để broker gửi lại gói QoS 1 chưa PUBACK. `messageId` và receipt chống ghi trùng trong cấu hình một Ichi consumer hoạt động.
