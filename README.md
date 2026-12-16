# Blockly Backend

API cho Kido Code Blockly với Node.js 22+, Express 5, JavaScript ES Modules, MongoDB/Mongoose và Zod. Backend lưu dự án Blockly, thiết bị mô phỏng và bảng IoT trong MongoDB.

## Kết nối MongoDB

Các lệnh bên dưới chạy trong PowerShell tại thư mục gốc dự án. Nếu chưa có `.env`, sao chép mẫu.

```powershell
npm ci
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

### MongoDB local trên Windows

Cài MongoDB Community bằng bộ cài MSI và chọn **Install MongoD as a Service**. Có thể kiểm tra bằng `Get-Service MongoDB`. [Hướng dẫn cài MongoDB Community trên Windows](https://www.mongodb.com/docs/manual/administration/install-community-windows/)

Nếu dùng Docker, có thể chạy MongoDB local từ thư mục gốc dự án.

```powershell
docker compose -f deploy/local/compose.yaml up -d
```

Trong `.env`, dùng địa chỉ local mặc định.

```dotenv
MONGODB_URI=mongodb://127.0.0.1:27017/blockly
```

### MongoDB Atlas

Trong Atlas, mở cluster muốn dùng, thêm IP hiện tại của máy chạy backend vào **IP Access List** và tạo **Database User**. Mở **Connect → Drivers**, chọn Node.js và sao chép chuỗi kết nối. Thay tên người dùng, mật khẩu và host bằng thông tin của cluster, thêm tên database `blockly` vào sau dấu `/` trước dấu `?`, rồi lưu vào `.env`. [Hướng dẫn kết nối bằng driver trên Atlas](https://www.mongodb.com/docs/atlas/driver-connection/)

```dotenv
MONGODB_URI=mongodb+srv://<user>:<password>@<cluster-host>/blockly?retryWrites=true&w=majority
```

Nếu tên người dùng hoặc mật khẩu MongoDB chứa ký tự dành riêng như `@` hoặc `#`, mã hóa phần đó theo dạng phần trăm trước khi chèn vào URI. Giữ URI chứa thông tin truy cập trong `.env`. [Cú pháp chuỗi kết nối MongoDB](https://www.mongodb.com/docs/manual/reference/connection-string-formats/)

### Khởi động và kiểm tra

```powershell
npm run dev
```

Mở PowerShell khác và gọi API.

```powershell
Invoke-RestMethod http://127.0.0.1:4001/api/v1/health
```

Kết quả thành công có `status` là `ok` và `service` là `blockly-backend`. Nếu MongoDB local chưa kết nối được, kiểm tra `Test-NetConnection 127.0.0.1 -Port 27017`. Với Atlas, kiểm tra IP được cấp quyền, database user và URI.

`npm run start:local` chạy một lần. `npm start` dùng cấu hình môi trường hiện tại. Có thể đổi `PORT` và thêm origin của frontend vào `CORS_ORIGINS`.

Nếu DNS hệ thống không phân giải được bản ghi SRV/TXT của Atlas, có thể đặt `MONGODB_DNS_SERVERS=1.1.1.1,8.8.8.8` trong `.env` rồi khởi động lại backend.

## API

Dữ liệu API dùng các kiểu của `kido_code_blockly/src/types/studio.ts`. Các yêu cầu CRUD dùng JSON và không cần tài khoản. Dữ liệu trên một instance backend được dùng chung giữa các client truy cập instance đó.

| Phương thức | Đường dẫn | Kết quả |
| --- | --- | --- |
| GET | `/livez` | Trạng thái tiến trình |
| GET | `/readyz` | Trạng thái kết nối MongoDB |
| GET | `/api/v1/health` | Trạng thái dịch vụ và kết nối MongoDB |
| GET | `/api/v1/boards`, `/api/v1/boards/:id` | Danh mục hoặc thông tin bo mạch |
| GET | `/api/v1/templates`, `/api/v1/templates/:id` | Mẫu dự án và workspace mẫu nếu có |
| GET | `/api/v1/extensions?boardId=esp32-s3` | Danh mục thư viện khối, có thể bỏ bộ lọc `boardId` |
| GET, POST | `/api/v1/projects` | Danh sách hoặc tạo dự án |
| GET, PATCH, DELETE | `/api/v1/projects/:id` | Xem, sửa hoặc xóa dự án |
| GET, POST | `/api/v1/devices` | Danh sách hoặc tạo thiết bị mô phỏng |
| GET, PATCH, DELETE | `/api/v1/devices/:id` | Xem, sửa hoặc xóa thiết bị |
| GET, POST | `/api/v1/dashboards` | Danh sách hoặc tạo bảng IoT |
| GET, PATCH, DELETE | `/api/v1/dashboards/:id` | Xem, sửa hoặc xóa bảng, widget và layout |
| GET | `/api/v1/devices/:id/history` | Lịch sử gồm `telemetry` và `commands` |
| GET, POST | `/api/v1/devices/:id/telemetry` | Đọc lịch sử hoặc gửi mẫu dữ liệu của kênh |
| GET, POST | `/api/v1/devices/:id/commands` | Đọc lịch sử hoặc gửi lệnh mô phỏng |
| POST | `/api/v1/devices/:id/snapshot` | Lấy mẫu các kênh đọc được của thiết bị đang online |
| POST | `/api/v1/firmware/compile` | Biên dịch IR Blockly thành ảnh flash ESP32 và trả nhật ký NDJSON |

### Quy ước

- CRUD trả `{ data: ... }`. Tạo mới trả HTTP 201, xóa thành công trả 204. Lỗi trả `{ statusCode, message }`.
- API chi tiết trả phiên bản trong header `X-Studio-Revision`. Client có thể gửi lại header này khi gọi PATCH. Nếu dữ liệu đã cập nhật, API trả HTTP 412 để client đọc phiên bản mới trước khi áp dụng thay đổi.
- Danh sách dự án, thiết bị và bảng IoT nhận `limit` (mặc định 20, tối đa 100) và `offset` (mặc định 0), rồi trả `{ data, pagination: { limit, offset, hasMore } }`. Dùng `GET /api/v1/projects/:id` để lấy workspace, mã nguồn và linh kiện.
- `POST /projects` cần `name` và `boardId`. Backend cấp UUID nếu bỏ `id`, tạo workspace khởi đầu nếu bỏ `workspace` và dùng `schemaVersion: 1`. Có thể gửi toàn bộ bản ghi `Project` khi nhập dự án đã có UUID. `PATCH` thay các trường gửi lên, nên gửi đầy đủ map `editedCode` hoặc `generatedCode` khi chỉnh các trường này. `deviceId: null` gỡ liên kết. Dữ liệu dự án có giới hạn 4 MiB.
- `POST /devices` cần `name` và `boardId` (`esp32-devkit-v1` hoặc `esp32-s3`, theo trình quản lý thiết bị mô phỏng của frontend). Dùng `PATCH /devices/:id` để đổi `status` hoặc thay mảng `channels`. Xóa thiết bị cũng xóa lịch sử của thiết bị đó.
- `POST /dashboards` cần `name` và `deviceId`. Dùng `PATCH /dashboards/:id` với `widgets` hoặc `layouts` để lưu thay đổi. Gửi toàn bộ mảng hoặc map tương ứng của trường muốn sửa.
- Telemetry và lệnh nhận `{ channelId, value }`. Có thể gửi các trường của kiểu `Telemetry` hoặc `Command` để giữ ID và mốc thời gian từ client. Dùng lại `id` hoặc `commandId` với cùng dữ liệu để gửi lại an toàn trong thời gian bản ghi còn trong lịch sử. Lịch sử giữ 60 lệnh gần nhất mỗi thiết bị và 60 mẫu nhận gần nhất mỗi kênh.
- Lệnh mô phỏng trả `{ data: { commandId, status, reportedValue?, error? } }`. Lệnh hết hạn trả trạng thái `expired`.

### Biên dịch firmware ESP32 trên Windows

Đặt `blockly_be` và `kido_code_blockly` cùng cấp, cài toolchain ESP32, rồi đặt `KIDO_FIRMWARE_ENABLED=1` trong `.env` của backend. Nếu cổng mặc định đang được dùng, chọn một `PORT` khác. Thêm địa chỉ Studio local vào `CORS_ORIGINS` của backend.

Trong `kido_code_blockly/.env.development.local`, đặt `NEXT_PUBLIC_KIDO_FIRMWARE_API_URL` thành `http://127.0.0.1:<PORT>/api/v1` với cổng thực tế của backend. Nếu dùng backend local cho danh mục bo mạch và dự án, đặt `NEXT_PUBLIC_KIDO_API_URL` cùng địa chỉ. Khởi động lại backend và Studio. Cả USB và Bluetooth OTA sẽ lấy firmware từ backend local khi mở Studio ở `localhost`.

### Dịch vụ biên dịch firmware từ xa

Xem [DEPLOY.md](DEPLOY.md) để triển khai cả hai dịch vụ trên VPS Ubuntu với HTTPS và xác thực.

API Studio hiện tại trên Vercel tiếp tục phục vụ dữ liệu MongoDB. Dịch vụ biên dịch là container riêng, có ESP-IDF 5.5.4 và PlatformIO Core. Container chỉ nhận IR Blockly và không yêu cầu `MONGODB_URI`.

Đặt hai checkout `blockly_be` và `kido_code_blockly` cùng cấp trên máy chủ hoặc trong pipeline xây dựng image. Từ checkout backend:

```sh
docker buildx build --load --build-context studio=../kido_code_blockly \
  -f deploy/firmware/Dockerfile -t blockly-firmware .
docker run -d --name blockly-firmware --restart unless-stopped \
  -e CORS_ORIGINS=https://kidocodeblockly.vercel.app \
  -p 127.0.0.1:4001:4001 blockly-firmware
```

Trỏ reverse proxy HTTPS trên máy chủ tới cổng container. Có thể triển khai cùng image lên một dịch vụ container có URL HTTPS. Đặt `PORT` theo yêu cầu của nơi triển khai và dùng một replica cho mỗi vùng lưu thư mục build. `GET /api/v1/health` của container phải trả `service: blockly-firmware`. Dùng `CORS_ORIGINS` để khai báo origin frontend và `KIDO_FIRMWARE_TIMEOUT_MS` nếu cần chỉnh thời hạn build. Container có giới hạn mặc định 10 yêu cầu biên dịch mỗi phút theo IP. Chỉ đặt `TRUST_PROXY_HOPS` theo số hop của reverse proxy do bạn kiểm soát.

Trên project frontend, lưu kiểu **Config** cho hai biến rồi redeploy:

```dotenv
NEXT_PUBLIC_KIDO_API_URL=https://blocklybe.vercel.app/api/v1
NEXT_PUBLIC_KIDO_FIRMWARE_API_URL=https://<tên-miền-dịch-vụ-biên-dịch>/api/v1
```

`POST /api/v1/firmware/compile` nhận JSON `{ board, compiler, program }`. Bo mạch hợp lệ gồm `esp32-devkit-v1`, `esp32-s3` và `esp32-c3`. Trình biên dịch gồm `esp-idf` (mặc định) hoặc `platformio`. `program` là IR Blockly phiên bản 1. Giới hạn request là 512 KiB. Backend chạy một lượt build tại một thời điểm và trả 409 khi trình biên dịch đang bận.

Phản hồi `application/x-ndjson` gửi các sự kiện `timing` và `line`, kết thúc bằng `success` chứa mảng ảnh firmware hoặc `error` chứa mã và thông báo lỗi. Mỗi ảnh có địa chỉ flash, dữ liệu Base64 và mã kiểm tra. Trình duyệt dùng ảnh này để nạp USB hoặc Bluetooth OTA. Reverse proxy phải chuyển luồng NDJSON và cho phép thời gian phản hồi phù hợp với thời hạn biên dịch.

### Thử tạo dự án

```powershell
$api = 'http://127.0.0.1:4001/api/v1'
$body = @{name = 'LED test'; boardId = 'esp32-devkit-v1'} | ConvertTo-Json
$project = (Invoke-RestMethod "$api/projects" -Method Post -ContentType 'application/json' -Body $body).data
Invoke-RestMethod "$api/projects/$($project.id)"
```

## Cấu trúc

```text
src/
  main.js       Khởi tạo Express, MongoDB và HTTP server
  index.js      Entry point cho Vercel
  config/       Biến môi trường, CORS, MongoDB và danh mục Studio
  routers/      Định tuyến API
  controllers/  Xử lý request và response
  dto/          Schema Zod cho dữ liệu Blockly và IoT
  models/       Collection Mongoose
  services/     Lưu dự án, bảng điều khiển và dữ liệu IoT mô phỏng
  middlewares/  Giới hạn tần suất và xử lý lỗi
  resilience/   Cấu hình giới hạn và nhận diện MongoDB mất kết nối
  utils/        Lỗi HTTP
scripts/        Khởi động local và kiểm tra cú pháp
test/           Kiểm thử tích hợp
deploy/local/   Cấu hình MongoDB local
```

`npm test` kiểm tra cú pháp và chạy kiểm thử tích hợp với một MongoDB tạm thời. Lần đầu có thể cần tải MongoDB binary. `npm run format:check` kiểm tra định dạng mã nguồn.

`Dockerfile` đóng gói API, còn `vercel.json` cấu hình entry point serverless. Khi triển khai, đặt `MONGODB_URI` và `CORS_ORIGINS` trong cấu hình của nền tảng.
