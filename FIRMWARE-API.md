# Guest Mode cho FE

Base URL là `https://firmware.blockly.skilltripx.com.vn/api/v1/firmware`. Nginx cũng chuyển tiếp cùng đường dẫn trên domain API. Dùng HTTPS, không gửi Basic Auth hay cookie. Origin production được phép là `https://kidocodeblockly.vercel.app`. Trình duyệt tự gửi Origin.

## Biên dịch

`POST /compile` nhận JSON tối đa 512 KiB. FE hiện tại có thể tiếp tục gửi nguyên body. Nếu thiếu `X-Guest-Token`, worker tự cấp token và trả qua header cùng tên. Không cần gọi thêm endpoint trước mỗi build.

```json
{
  "board": "esp32-devkit-v1",
  "compiler": "esp-idf",
  "program": { "version": 1, "startup": [], "forever": [] }
}
```

- Board hỗ trợ `esp32-devkit-v1`, `esp32-s3`, `esp32-c3`.
- Compiler mặc định là `esp-idf`, lựa chọn còn lại là `platformio`.
- HTTP 200 trả stream `application/x-ndjson`. Đọc từng dòng JSON, bỏ dòng trống heartbeat. Các event `timing` và `line` báo tiến độ. Stage `Cache Lookup` có trường `cache` nhận `hit`, `miss` hoặc `unavailable`.
- Chỉ coi là thành công khi nhận `{"type":"success","firmware":[...]}`. Mỗi vùng flash có `address` dạng số, `data` base64, `md5` và có thể có `chunkMd5`, `otaApplication`. Giữ nguyên địa chỉ từng vùng khi nạp.
- Mỗi kết quả thành công có một ảnh `otaApplication` chứa chương trình Blockly cùng Live Runtime và BLE OTA. Worker kiểm tra cả ảnh mới build lẫn ảnh lấy từ cache.
- Event `{"type":"error","code":"build_failed","message":"..."}` hoặc mất kết nối trước success là thất bại.

## Token tùy chọn

`POST /guest-token` không cần body. HTTP 200 trả `{"token":"...","expiresAt":1800000000}`, trong đó expiresAt là Unix timestamp theo giây. Token có hiệu lực 300 giây, gắn với IP và Origin. Worker khởi động lại sẽ làm token cũ hết hiệu lực. Token chỉ được kiểm tra lúc nhận yêu cầu, không ngắt build đang chạy.

```js
const base = "https://firmware.blockly.skilltripx.com.vn/api/v1/firmware";
let token;
async function compile(payload) {
  const send = () => fetch(base + "/compile", {
    method: "POST",
    credentials: "omit",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "X-Guest-Token": token } : {})
    },
    body: JSON.stringify(payload)
  });
  let res = await send();
  if (res.status === 401 && token) {
    token = undefined;
    res = await send();
  }
  if (!res.ok) throw new Error("Firmware HTTP " + res.status);
  token = res.headers.get("X-Guest-Token");
  return res.body; // Đưa stream vào bộ đọc NDJSON hiện có.
}
```

## Trạng thái và giới hạn

`GET https://firmware.blockly.skilltripx.com.vn/readyz` trả 200 khi compiler sẵn sàng, 503 khi chưa có toolchain. Cấp token thành công không xác nhận khả năng build.

| HTTP | Xử lý |
| --- | --- |
| 400, 413, 415 | Kiểm tra IR, dung lượng, Content-Type |
| 401 | Bỏ token cũ, thử lại một lần không kèm token |
| 403 | Kiểm tra Origin |
| 409 | Hàng đợi đầy hoặc chờ quá 120 giây |
| 429 | Vượt 10 yêu cầu/phút/IP, tính chung cấp token và compile |
| 500, 503 | Báo lỗi dịch vụ hoặc chưa sẵn sàng |

Với 409 và 429, đợi theo header `Retry-After` tính bằng giây. Worker chạy một build, tối đa bốn yêu cầu chờ. Timeout công cụ là 600 giây. FE cần tính thêm thời gian chờ hàng đợi.
