///|
test "a Windows home spelled with slashes and a trailing one is still the folder the picker shows" {
  assert_true(picker_at_home("C:\\Users\\lin", "C:/Users/lin/"))
  assert_true(picker_at_home("C:\\Users\\lin", "C:\\Users\\lin"))
  assert_false(picker_at_home("C:\\Users\\lin\\src", "C:/Users/lin/"))
  assert_false(picker_at_home("C:\\Users\\lin", ""))
}
