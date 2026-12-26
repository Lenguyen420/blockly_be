# Tích hợp Next.js Dashboard

Frontend Ichi IoT dùng [Guest Session](guest-session.md) qua proxy cùng origin của Next.js. Cấu hình `ICHI_IOT_BACKEND_URL` ở Frontend và `ICHI_CORS_ORIGINS` ở Ichi Backend. Guest dùng cookie HttpOnly để tạo thiết bị, Datastream, Dashboard, gửi lệnh và đọc ACK. Chế độ Demo dùng dữ liệu mô phỏng của Studio.

## Tích hợp Bearer JWT hiện có

Import [OpenAPI](openapi.json) để sinh REST client hoặc kiểu dữ liệu và dùng [Socket.IO protocol](socketio.md) cho cập nhật realtime. Đặt `NEXT_PUBLIC_ICHI_API_URL` thành origin của Ichi, chẳng hạn `http://127.0.0.1:4002`. Thêm origin của Next.js vào `ICHI_CORS_ORIGINS`. `NEXT_PUBLIC_ICHI_API_URL` chỉ chứa URL. JWKS, audience và access token dùng cùng cấu hình xác thực của REST.

1. Dùng access token người dùng trong `Authorization: Bearer <token>` cho REST. Tải danh sách và summary, sau đó tải state, telemetry và command history của thiết bị đang mở. Nếu REST được gọi từ Server Component hoặc Route Handler, lấy token từ phiên đăng nhập phía server và tránh cache dữ liệu của từng người dùng.
2. Tạo một Socket.IO client cho Dashboard trong Client Component bằng `useEffect` hoặc provider. Đăng ký listener trước khi connect. Gỡ listener và disconnect khi provider bị hủy. Truyền token người dùng qua callback `auth` để lần bắt tay mới luôn dùng token hiện tại. [Next.js Client Components](https://nextjs.org/docs/app/api-reference/directives/use-client), [Socket.IO client auth](https://socket.io/docs/v4/client-options/#auth)
3. Sau mỗi lần connect, subscribe tuần tự thiết bị đang hiển thị. Áp dụng snapshot trước dữ liệu realtime. Khi chuyển thiết bị hoặc rời màn hình, gửi unsubscribe. Nếu Ichi ngắt vì token hết hạn, cập nhật phiên đăng nhập rồi gọi `socket.connect()`.
4. Gửi lệnh qua REST POST `/api/v1/iot/devices/{id}/commands`. Hiện trạng thái chờ sau HTTP 202. Đối chiếu `commandId` với `device:command` và `device:ack`. Dùng GET command khi reconnect, mất sự kiện hoặc cần nội dung lỗi. Lấy giá trị hiển thị của pin từ `device:state`.
5. Khi mất quyền hoặc nhận `device:deleted`, xóa snapshot, chart và cache liên quan khỏi màn hình. Với dữ liệu đến muộn, sắp xếp điểm biểu đồ theo `timestamp`, khử trùng theo `deviceId + messageId + virtualPin` và dùng state do backend phát để cập nhật giá trị hiện hành.

Chỉ luồng provisioning mới cần hiển thị Device Token trả về một lần. Chuyển trực tiếp vào kênh cấu hình thiết bị của người dùng. Giữ token ngoài storage của Dashboard, analytics, URL và console. Giữ toàn bộ MQTT service/admin credentials phía backend.
