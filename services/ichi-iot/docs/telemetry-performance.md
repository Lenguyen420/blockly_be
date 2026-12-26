# Tối ưu MQTT Telemetry sau Prompt 12

## Điểm nghẽn và giới hạn

Consumer cũ khai báo MQTT 5 Receive Maximum bằng 1. MQTT.js dùng callback của `handleMessage` để điều tiết parser và gửi PUBACK sau khi hoàn thành ghi. Luồng kiểm tra quyền, đọc Datastream/receipt, ghi lịch sử và DeviceState của một thiết bị vì vậy chặn gói của các thiết bị khác. Tăng Receive Maximum một mình vẫn để callback xử lý tuần tự. [MQTT.js MqttClient](https://github.com/mqttjs/MQTT.js/blob/v5.18.0/src/lib/client.ts)

Ichi dùng cửa sổ tối đa **4 gói QoS 1** mặc định. Các thiết bị khác nhau ghi song song. Một thiết bị chỉ chạy một thao tác nhận tại một thời điểm, gồm telemetry, presence và ACK command. Broker giữ các gói vượt cửa sổ. Ichi vẫn phát PUBACK theo thứ tự PUBLISH trên mỗi kết nối, sau khi thao tác tương ứng hoàn tất hoặc gói được xác định là không hợp lệ. Nếu ghi lỗi hoặc kết nối mất, gói chưa ACK quay lại qua phiên MQTT persistent. Công việc cũ đang ghi giữ khóa thiết bị tới khi hoàn tất và không ACK qua kết nối mới. [MQTT 5.0, mục 4.4, 4.6 và 4.9](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)

History giữ `insertMany` của từng bản tin và giữ receipt phục hồi. DeviceState dùng `bulkWrite` cho các pin riêng biệt trong **cùng bản tin**, mặc định 16 thao tác mỗi bulk. Mỗi pin giữ điều kiện cập nhật theo timestamp, receivedAt và messageId. Một bulk ghi dở có thể được phát lại mà không nhân đôi history hay ghi lùi DeviceState. Payload một pin vẫn dùng một `updateOne`. Ichi gửi ngay các batch của từng bản tin, không chờ gom thêm. [MongoDB bulkWrite](https://www.mongodb.com/docs/manual/reference/method/db.collection.bulkwrite/)

Đường PUBACK song song dùng adapter cho MQTT.js **5.18.0**, ghim đúng phiên bản đã kiểm thử. Khi nâng MQTT.js, chạy lại test thứ tự PUBACK và phục hồi trước khi bật cửa sổ song song trên phiên bản mới. Dùng cấu hình dưới đây để quay về xử lý tuần tự và ghi từng pin.

```dotenv
ICHI_TELEMETRY_CONCURRENCY=1
ICHI_TELEMETRY_STATE_BATCH_SIZE=1
```

## Đo trước và sau

Cùng workload Prompt 12 trên Windows, Node.js 24.16.0, Mosquitto 2.1.4 Docker và MongoDB 7.0.24 test. Mỗi mức gửi ba đợt dồn, một pin mỗi mẫu. Latency từ lúc thiết bị publish tới khi Socket.IO báo DeviceState đã ghi. CPU tính theo phần trăm một lõi logic của Ichi. RSS là đỉnh tiến trình quan sát được. Bảng là cặp chạy liên tiếp trên cùng bản code với profile tuần tự 1/1 và mặc định 4/16.

| Thiết bị | Mẫu lưu sau | P95 trước → sau | CPU trước → sau | RSS trước → sau | Telemetry ghi/giây trước → sau |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 30/30 | 335 → 215 ms | 75,7 → 99,5% | 149,7 → 155,7 MiB | 34,7 → 54,6 |
| 50 | 150/150 | 1121 → 609 ms | 62,3 → 89,2% | 169,6 → 174,7 MiB | 47,5 → 83,9 |
| 100 | 300/300 | 2034 → 1200 ms | 52,8 → 83,6% | 185,5 → 249,7 MiB | 50,4 → 85,9 |

Ở 100 thiết bị, P95 giảm 41% và throughput tăng 70% trong cặp đo. So với mốc Prompt 12 (1595 ms và 65,6 mẫu/giây), lượt cuối giảm P95 khoảng 25% và tăng throughput khoảng 31%. Một lượt thăm dò 4/16 trước đó đạt P95 835 ms, 119,8 mẫu/giây, CPU 91,1% và RSS 198,7 MiB. Lượt thăm dò 8/16 đạt 778 ms, 150,8 mẫu/giây, CPU 105,2% và RSS 230,7 MiB. Chọn 4/16 để giới hạn tải đồng thời lên MongoDB và giữ mức CPU trung bình dưới một lõi trong các lượt thử. RSS đỉnh thay đổi theo lượt đo. Lượt đo dùng một pin nên mức cải thiện trong bảng đến từ cửa sổ nhận song song. Test nhiều pin kiểm chứng riêng tính đúng đắn và phục hồi của bulk.

Kiểm thử hồi quy PASS 71/71 cho Ichi, gồm telemetry 10/10, và 11/11 cho Main API cùng Firmware Service. Test Mosquitto thực xác nhận xử lý song song giữa thiết bị, thứ tự PUBACK, dữ liệu cũ không ghi lùi state và phục hồi một bulk dở cùng bản tin của thiết bị khác đã ghi nhưng chưa ACK. Cả hai profile của cặp đo lưu đủ 480 mẫu.

Để đo lại ở PowerShell từ gốc backend, đặt profile trước mỗi lượt chạy độc lập. Fixture luôn tạo broker và database test riêng.

```powershell
$env:ICHI_TELEMETRY_CONCURRENCY = "4"
$env:ICHI_TELEMETRY_STATE_BATCH_SIZE = "16"
npm.cmd run test:load --prefix services/ichi-iot
```

Tiếp tục dùng một Ichi consumer trên broker. Khi broker hết dung lượng hàng đợi trong outage dài, giới hạn mất backlog vẫn theo [MQTT protocol](mqtt.md).
