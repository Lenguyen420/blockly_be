# Tích hợp ESP-IDF 5.5.4 và PlatformIO

Đây là đặc tả cho firmware sẽ triển khai sau. Dùng [MQTT protocol Ichi](mqtt.md) làm hợp đồng payload. Repo đang ghim image build trực tiếp `espressif/idf:v5.5.4`. Luồng PlatformIO hiện dùng Core `6.1.19`, `platform = espressif32 @ 9.0.0` và `framework = espidf`. Release PlatformIO 9.0.0 công bố ESP-IDF 6.1.1, nên xác nhận SDK và phiên bản ESP-MQTT thực tế từ log từng luồng trước khi chọn API firmware. Giữ pin compiler, profile board, partition cùng cấu hình USB, BLE và OTA của repo. [PlatformIO espressif32 9.0.0](https://github.com/platformio/platform-espressif32/releases/tag/v9.0.0), [ESP-IDF 5.5.4 ESP-MQTT](https://docs.espressif.com/projects/esp-idf/en/v5.5.4/esp32/api-reference/protocols/mqtt.html)

| Board ID trong Ichi | Target ESP-IDF | Profile PlatformIO hiện có |
| --- | --- | --- |
| `esp32`, `esp32-devkit-v1` | `esp32` | `esp32dev` |
| `esp32-s3` | `esp32s3` | `esp32-s3-devkitm-1` |
| `esp32-c3` | `esp32c3` | `esp32-c3-devkitm-1` |
| `homebit-v3` | Theo BSP của HOME:BIT v3 | Chọn profile phù hợp với phần cứng khi tích hợp. |

## Trình tự runtime

1. Provision `deviceId`, Device Token, broker URI và CA tin cậy qua kênh cấu hình dự án. Giữ token trong vùng lưu trữ bảo mật sẵn có của thiết bị. Với `mqtts://`, bật xác minh CA và hostname. Đồng bộ giờ trước khi khai báo presence.
2. Tạo đối tượng ESP-MQTT MQTT 5 với client ID và username bằng `deviceId`. Đặt clean start, session expiry 0, Last Will offline QoS 1 và retain false. Mỗi CONNECT tạo lại dữ liệu phiên, kể cả khi reconnect. Firmware có thể tự quản lý reconnect có backoff để cấu hình lại LWT và session ID trước khi CONNECT mới. [ESP-MQTT MQTT 5 API](https://docs.espressif.com/projects/esp-idf/en/v5.5.4/esp32/api-reference/protocols/mqtt.html)
3. Khi nhận `MQTT_EVENT_CONNECTED`, subscribe topic command đầy đủ rồi publish online. Dùng timer riêng gửi heartbeat 30 giây, sequence tăng trong phiên. Publish telemetry QoS 1 từ task ứng dụng theo Datastream, giữ message ID khi retry. Cắt payload theo giới hạn và coalesce cảm biến có tần suất cao.
4. Khi nhận `MQTT_EVENT_DATA`, kiểm tra topic, độ dài và ghép các fragment theo offset/total length trước khi parse JSON. Chuyển yêu cầu tới task điều khiển. Kiểm tra deadline và tra cache `commandId` trước khi thao tác phần cứng. Sau khi xác nhận đầu ra thực tế, publish ACK QoS 1 hoặc mã lỗi mô tả ngắn. Không dùng `MQTT_EVENT_PUBLISHED` làm xác nhận actuator.
5. Khi ngắt chủ động, publish offline rồi đợi PUBACK và DISCONNECT. Khi mất kết nối đột ngột, dùng LWT từ broker. Khi token bị từ chối, yêu cầu luồng provisioning làm mới thông tin xác thực.

Đối chiếu bằng `npm run test:e2e` và simulator trước khi cho ESP32 thật kết nối. Sau khi triển khai firmware, kiểm thử lại mất nguồn, reconnect TLS, đồng hồ sai, ACK sau deadline, và hành vi USB/BLE/OTA trên phần cứng.
