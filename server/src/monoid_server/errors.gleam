//// Honest error model for the Org control plane.
//// - `ServiceUnavailable`: request was NOT accepted (overload, DB down, port pool busy) -> 503 + Retry-After
//// - `OutcomeUnknown`: request was sent and outcome is unknown (commit disconnect, port timeout) -> 504 outcome_unknown
//// - `Internal`: internal invariant violation / unexpected failure -> 500

pub type ApiError {
  ApiError(
    status: Int,
    code: String,
    message: String,
    retry_after: Int,
  )
}

pub fn bad_request(code: String) -> ApiError {
  ApiError(status: 400, code: code, message: code, retry_after: 0)
}

pub fn unauthorized(code: String) -> ApiError {
  ApiError(status: 401, code: code, message: code, retry_after: 0)
}

pub fn forbidden(code: String) -> ApiError {
  ApiError(status: 403, code: code, message: code, retry_after: 0)
}

pub fn not_found(code: String) -> ApiError {
  ApiError(status: 404, code: code, message: code, retry_after: 0)
}

pub fn conflict(code: String) -> ApiError {
  ApiError(status: 409, code: code, message: code, retry_after: 0)
}

pub fn too_many(code: String) -> ApiError {
  ApiError(status: 429, code: code, message: code, retry_after: 1)
}

pub fn service_unavailable(code: String, retry_after_secs: Int) -> ApiError {
  let secs = case retry_after_secs > 0 {
    True -> retry_after_secs
    False -> 1
  }
  ApiError(status: 503, code: code, message: code, retry_after: secs)
}

pub fn outcome_unknown(code: String) -> ApiError {
  ApiError(status: 504, code: "outcome_unknown", message: code, retry_after: 0)
}

pub fn internal(code: String) -> ApiError {
  ApiError(status: 500, code: "internal_error", message: code, retry_after: 0)
}

pub fn from_status(status: Int, code: String) -> ApiError {
  case status {
    400 -> bad_request(code)
    401 -> unauthorized(code)
    403 -> forbidden(code)
    404 -> not_found(code)
    409 -> conflict(code)
    429 -> too_many(code)
    503 -> service_unavailable(code, 1)
    504 -> outcome_unknown(code)
    _ -> internal("internal_error")
  }
}
