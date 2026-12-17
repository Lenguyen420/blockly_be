export const virtualBoardIds = ["esp32-devkit-v1", "esp32-s3"];
export const boardIds = [
  ...virtualBoardIds,
  "esp32-c3",
  "yolobit",
  "yolobit-rover",
];

export const boards = [
  {
    id: "esp32-devkit-v1",
    label: "ESP32 DevKit V1",
    virtual: true,
    pins: [
      { id: "GPIO2", capabilities: ["Đầu ra số"] },
      { id: "GPIO34", capabilities: ["Đầu vào mẫu"] },
    ],
    demoMapping: { GPIO2: "LED ngoài ảo", GPIO34: "Cảm biến ánh sáng ảo" },
  },
  {
    id: "esp32-s3",
    label: "ESP32-S3",
    virtual: true,
    pins: [
      { id: "GPIO2", capabilities: ["Đầu ra số"] },
      { id: "GPIO4", capabilities: ["Đầu vào mẫu"] },
    ],
    demoMapping: { GPIO2: "LED ngoài ảo", GPIO4: "Cảm biến ánh sáng ảo" },
  },
  {
    id: "esp32-c3",
    label: "ESP32-C3",
    virtual: true,
    pins: [
      { id: "GPIO2", capabilities: ["Đầu ra số mô phỏng"] },
      { id: "GPIO4", capabilities: ["Đầu vào mẫu"] },
    ],
    demoMapping: { GPIO2: "LED ngoài ảo", GPIO4: "Cảm biến ánh sáng ảo" },
  },
  {
    id: "yolobit",
    label: "Yolo:Bit",
    virtual: false,
    pins: [],
    demoMapping: {},
    hardware: {
      transport: "Web Serial / Bluetooth",
      firmware: "MicroPython",
      baudRate: 115200,
      capabilities: ["USB", "Bluetooth", "Thư viện mở rộng"],
    },
  },
  {
    id: "yolobit-rover",
    label: "Yolo:Bit Rover",
    virtual: false,
    pins: [],
    demoMapping: {},
    hardware: {
      transport: "Web Serial",
      firmware: "MicroPython",
      baudRate: 115200,
      image: "/boards/yolobit-rover.webp",
      capabilities: [
        "USB",
        "Di chuyển và dừng",
        "Servo S1/S2",
        "LED RGB",
        "Cảm biến khoảng cách và dò đường",
      ],
    },
  },
];

export function starterWorkspace(boardId) {
  const blocks = [{ type: "kido_start", id: "start", x: 28, y: 28 }];
  if (boardId !== "yolobit" && boardId !== "yolobit-rover")
    blocks.push({ type: "kido_forever", id: "forever", x: 28, y: 135 });
  return { blocks: { languageVersion: 0, blocks } };
}

const input = (block) => ({ block });
const number = (value) => ({ type: "kido_number", fields: { VALUE: value } });
const gpio = (on, next) => ({
  type: "kido_gpio_write",
  fields: { PIN: "2" },
  inputs: {
    VALUE: input({
      type: "kido_boolean",
      fields: { VALUE: on ? "TRUE" : "FALSE" },
    }),
  },
  ...(next && { next: { block: next } }),
});
const delay = (milliseconds, next) => ({
  type: "kido_delay",
  inputs: { MS: input(number(milliseconds)) },
  ...(next && { next: { block: next } }),
});
const demoWorkspace = (loop) => ({
  blocks: {
    languageVersion: 0,
    blocks: [
      {
        type: "kido_start",
        x: 35,
        y: 35,
        inputs: {
          BODY: input({
            type: "kido_gpio_mode",
            fields: { PIN: "2", MODE: "OUTPUT" },
          }),
        },
      },
      { type: "kido_forever", x: 35, y: 175, inputs: { BODY: input(loop) } },
    ],
  },
});

export const templates = [
  {
    id: "led",
    name: "Đèn LED nhấp nháy",
    category: "STEM",
    description: "Bật và tắt LED ngoài ảo GPIO2 mỗi 500 ms.",
    workspace: demoWorkspace(gpio(true, delay(500, gpio(false, delay(500))))),
  },
  {
    id: "auto-light",
    name: "Đèn tự động",
    category: "STEM",
    description: "Bật đèn khi cảm biến ánh sáng ảo xuống dưới 35%.",
    workspace: demoWorkspace({
      type: "kido_if",
      inputs: {
        TEST: input({
          type: "kido_compare",
          fields: { OP: "LT" },
          inputs: { A: input({ type: "kido_sensor" }), B: input(number(35)) },
        }),
        THEN: input(gpio(true)),
        ELSE: input(gpio(false)),
      },
      next: { block: delay(125) },
    }),
  },
  {
    id: "weather",
    name: "Trạm thời tiết",
    category: "IoT",
    description: "Đọc nhiệt độ, độ ẩm và hiển thị dữ liệu.",
  },
  {
    id: "servo",
    name: "Điều khiển servo",
    category: "Robotics",
    description: "Làm quen với góc quay và tín hiệu PWM.",
  },
  {
    id: "obstacle",
    name: "Robot tránh vật cản",
    category: "Robotics",
    description: "Điều hướng theo khoảng cách đến vật cản.",
  },
  {
    id: "home",
    name: "Nhà thông minh",
    category: "IoT",
    description: "Điều khiển đèn và quạt từ bảng IoT.",
  },
];

const roverSource = {
  repository: "https://github.com/AITT-VN/yolobit_extension_rover",
  revision: "87851fccc9fe8ee5e94b3214043d8abbcf78610b",
  licenseStatus:
    "Chưa thấy giấy phép rõ ràng cho mã Rover. Tích hợp nội bộ chỉ tham chiếu API.",
};
export const extensions = [
  {
    id: "rover",
    entry: {
      id: "rover",
      label: "Thư viện Rover",
      version: "1.2.0",
      boardIds: ["yolobit-rover"],
      category: "Robot",
      tags: "di chuyển servo rgb ultrasonic dò đường hồng ngoại điều khiển từ xa",
      description:
        "Thêm một nhóm Rover với đủ khối di chuyển, servo, cảm biến, LED và điều khiển hồng ngoại.",
      capabilities: {
        simulation:
          "Mô phỏng lệnh điều khiển qua nhật ký. Cảm biến và mắt nhận hồng ngoại cần thiết bị thật.",
        hardware:
          "MicroPython qua USB. Thiết bị phải có thư viện rover và vượt qua kiểm tra API.",
      },
      upstream: roverSource,
    },
    source: { ...roverSource, version: "1.2.0" },
  },
  {
    id: "homebit-v3",
    entry: {
      id: "homebit-v3",
      label: "HOME:BIT V3",
      version: "1.0.0",
      boardIds,
      category: "Nhà thông minh",
      tags: "homebit dht20 lcd rgb quạt lửa ánh sáng chuyển động hồng ngoại",
      description:
        "Các khối cho cảm biến, LCD, đèn RGB, quạt, còi và điều khiển hồng ngoại của bộ HOME:BIT V3.",
      capabilities: {
        hardware:
          "Yolo:Bit và Rover dùng driver .py. ESP32 cấu hình GPIO và I²C.",
        exportCode:
          "MicroPython cho Yolo:Bit/Rover, ESP-IDF hoặc PlatformIO cho ESP32.",
      },
    },
  },
  ...boards
    .filter(({ id }) => virtualBoardIds.includes(id))
    .map(({ id, label }) => ({
      id,
      entry: {
        label: `Thư viện ${label}`,
        category: "Điện tử và IoT",
        boardIds: [id],
        tags: "pwm góc servo độ sáng động cơ motor wifi mạng telemetry trị tuyệt đối nhỏ nhất lớn nhất logic điều kiện phủ định",
        description:
          "Thêm các khối PWM, servo, động cơ, Wi-Fi và IoT mẫu, toán và logic mở rộng.",
        capabilities: {
          simulation: "Tính toán, logic và nhật ký Wi-Fi, IoT mẫu.",
          exportCode: "Mã Arduino hoặc MicroPython cho PWM, servo và động cơ.",
        },
      },
    })),
];
