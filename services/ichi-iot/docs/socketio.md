# Socket.IO realtime cho Ichi Dashboard

Kết nối namespace `/iot` qua Engine.IO path `/api/v1/iot/socket.io` trên cùng host và port với REST API. Client Bearer truyền access token người dùng của REST trong `auth.token` khi bắt tay. Frontend Guest dùng JWT từ cookie `ichi_guest_access` hoặc `__Host-ichi_guest_access` trong WebSocket Upgrade cùng origin và để trống `auth.token`. Origin của Guest phải nằm trong `ICHI_CORS_ORIGINS`. Thêm origin của Dashboard vào `ICHI_CORS_ORIGINS`. Ichi kiểm tra origin ở cả transport polling và WebSocket. [Socket.IO authentication middleware](https://socket.io/docs/v4/middlewares/#sending-credentials), [Socket.IO CORS](https://socket.io/docs/v4/handling-cors/)

Sau mỗi lần kết nối, kể cả reconnect, đăng ký lại các thiết bị cần theo dõi. Chờ `device:snapshot` để thay trạng thái cục bộ trước khi áp dụng các bản cập nhật tiếp theo. Ichi kiểm tra lại quyền và gửi snapshot bao gồm presence, state hiện tại và tối đa 20 command gần nhất. Dùng REST để tải lịch sử đầy đủ, đọc chi tiết lỗi lệnh và gửi command mới.

```js
import { io } from "socket.io-client";

const socket = io(`${ichiBaseUrl}/iot`, {
  path: "/api/v1/iot/socket.io",
  auth: (send) => send({ token: getIchiAccessToken() }),
});

socket.on("device:snapshot", replaceDeviceSnapshot);
socket.on("connect", async () => {
  for (const deviceId of selectedDeviceIds) {
    try {
      const result = await socket.timeout(5000).emitWithAck("device:subscribe", { deviceId });
      if (!result.ok) showSubscriptionError(deviceId, result);
    } catch {
      showSubscriptionError(deviceId, { message: "Ichi did not confirm the subscription." });
    }
  }
});
```

| Event | Chiều | Payload |
| --- | --- | --- |
| `device:subscribe` | Client → Ichi | `{ deviceId }`. Thành công gửi snapshot rồi ACK `{ ok: true, deviceId, streamId, revision }`. Gọi lại để lấy snapshot mới. |
| `device:unsubscribe` | Hai chiều | Client gửi `{ deviceId }`, nhận ACK `{ ok: true, deviceId }`. Khi mất quyền, Ichi gửi `{ deviceId, reason: "access-revoked" }` và rời room. Dashboard xóa dữ liệu đã lưu cho thiết bị đó. |
| `device:snapshot` | Ichi → Client | `data` gồm `status` (`deviceId`, `status`, `lastSeen`), `states[]` và `commands[]`. |
| `device:status` | Ichi → Client | `data` gồm `status`, `lastSeen` và `reason` khi presence đổi. |
| `device:telemetry` | Ichi → Client | `data` gồm `messageId`, `timestamp`, `deviceTimestamp`, `receivedAt` và `values[]` của batch đã lưu. |
| `device:datastream` | Ichi → Client | `data` gồm `virtualPin` và `action` (`created`, `updated`, `deleted`). Tải lại cấu hình Datastream để đồng bộ các tiện ích đang gắn với pin. |
| `device:state` | Ichi → Client | `data.states[]` là giá trị hiện tại đã ghi. `data.removedPins[]` có mặt khi một state bị xóa do đổi cấu hình hoặc xóa Datastream. |
| `device:command` | Ichi → Client | `data` là command đã lưu, gồm `commandId`, Virtual Pin, giá trị và trạng thái vòng đời. |
| `device:ack` | Ichi → Client | `data` là command sau ACK thực thi. `status` là `acknowledged` hoặc `failed`. ACK thành công có `actualValue`. |
| `device:deleted` | Ichi → Client | `data` là `{}`. Xóa thiết bị khỏi Dashboard và danh sách đăng ký lại. |

Snapshot và sự kiện dữ liệu dùng envelope `{ deviceId, streamId, revision, data }`. Dashboard giữ revision đã áp dụng theo thiết bị và stream, bỏ bản tin cập nhật có revision cũ hoặc trùng. Snapshot thay toàn bộ trạng thái cục bộ kể cả khi revision bằng lần trước. Revision tăng theo tiến trình Ichi và có thể nhảy số giữa các thiết bị. Khi stream đổi, lấy snapshot mới. Telemetry đến muộn có thể xuất hiện trong biểu đồ. Dùng `device:state` cho giá trị hiện tại và `commandId` để gộp sự kiện command với ACK. Trạng thái command đã kết thúc được ưu tiên khi gộp dữ liệu từ REST, snapshot và realtime. Socket.IO truyền theo thứ tự trên kết nối đang mở. Ichi dùng snapshot và REST để đồng bộ lại các cập nhật lỡ trong lúc mất kết nối. [Socket.IO delivery guarantees](https://socket.io/docs/v4/delivery-guarantees/)

ACK lỗi đăng ký hoặc hủy đăng ký có dạng `{ ok: false, status, message }`. Mã `404` dùng cho thiết bị không tồn tại hoặc ngoài quyền sở hữu, `409` cho thao tác đang bận, và `429` khi chạm giới hạn. Ichi giới hạn 16 device room trên mỗi socket và 24 thao tác đăng ký/hủy trong 10 giây. Khi token hết hạn, socket bị ngắt. Frontend Guest dùng `POST /guest/session/refresh` để làm mới cookie rồi gọi `socket.connect()`. Cửa sổ làm mới sớm là 5 giây. Client Bearer lấy token mới rồi gọi `socket.connect()`. Nếu Ichi ngắt kết nối do client nhận chậm, kết nối lại rồi lấy snapshot. Handshake bị từ chối trả mã ở `connect_error.data.status` khi lỗi đến từ xác thực namespace.

Chạy `npm run test:realtime` trong thư mục Ichi. Test khởi động Ichi trên cổng local riêng và dùng Socket.IO client, Mosquitto Docker và MongoDB test riêng.
