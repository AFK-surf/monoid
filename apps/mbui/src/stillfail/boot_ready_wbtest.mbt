///|
test "is_boot_ready blocks Starting and Failed states and permits SignedOut and SignedIn" {
  // Core still starting (async thread has not published accounts yet)
  assert_false(is_boot_ready(None, None))
  // Core linked but startup failed (e.g. mbc_start fatal or async init fatal before accounts)
  assert_false(is_boot_ready(None, Some("core init failed")))
  // Fatal reported even if accounts were previously populated
  assert_false(is_boot_ready(Some(Json::array([])), Some("fatal after boot")))
  // Non-array accounts payload is not ready
  assert_false(is_boot_ready(Some(Json::null()), None))
  // Healthy SignedOut launch (empty accounts array, no fatal)
  assert_true(is_boot_ready(Some(Json::array([])), None))
  // Healthy SignedIn launch (populated accounts array, no fatal)
  assert_true(is_boot_ready(Some(Json::array([Json::object({ "sub": Json::string("u-1") })])), None))
}
