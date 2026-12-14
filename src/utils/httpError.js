export class HttpError extends Error {
  constructor(status, message = "Yêu cầu không hợp lệ.") {
    super(message);
    this.status = status;
  }
}
