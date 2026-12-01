///|
test "the same digits on every machine and target: fdlibm's, as MoonBit core's examples have them" {
  inspect(@dmath.sin(2.0), content="0.9092974268256817")
  inspect(@dmath.sin(-5.0), content="0.9589242746631385")
  inspect(@dmath.cos(2.5), content="-0.8011436155469337")
  inspect(@dmath.cos(-5.0), content="0.28366218546322625")
  inspect(@dmath.sin(31415926535897.9323846), content="0.0012091232715481885")
  inspect(@dmath.cos(31415926535897.9323846), content="0.9999992690101899")
  inspect(@dmath.tan(4.0), content="1.1578212823495777")
  inspect(@dmath.exp(1.0), content="2.718281828459045")
  inspect(@dmath.ln(10.0), content="2.302585092994046")
  inspect(@dmath.pow(2.0, 0.5), content="1.4142135623730951")
  inspect(@dmath.atan2(1.0, 1.0), content="0.7853981633974483")
}

///|
test "sin/cos/tan/atan scratch reuse keeps exact values across all quadrants and special inputs" {
  // Small angles (|x| <= pi/4), medium angles (pi/4 < |x| < 3pi/4 and > 3pi/4), large angles, negative, and NaN/Inf.
  let xs = [0.0, -0.0, 0.25, -0.5, 0.7853981633974483, 1.2, -2.1, 3.141592653589793, 100.5, -1000.25, 1.0e8]
  for x in xs {
    let s1 = @dmath.sin(x)
    let c1 = @dmath.cos(x)
    let t1 = @dmath.tan(x)
    // Interleave a different quadrant before repeating the same x to prove shared scratch `sincos_y` never leaks.
    ignore(@dmath.sin(x + 17.3))
    ignore(@dmath.cos(x - 42.7))
    ignore(@dmath.tan(x + 3.1))
    assert_eq(@dmath.sin(x), s1)
    assert_eq(@dmath.cos(x), c1)
    assert_eq(@dmath.tan(x), t1)
  }
  assert_true(@dmath.sin(@double.not_a_number).is_nan())
  assert_true(@dmath.cos(@double.infinity).is_nan())
  assert_true(@dmath.tan(-@double.infinity).is_nan())
  assert_eq(@dmath.atan(0.0), 0.0)
  assert_true(@dmath.atan(@double.not_a_number).is_nan())
  assert_eq(@dmath.atan(1.0), @dmath.atan2(1.0, 1.0))
  assert_eq(@dmath.atan(-1.0), -@dmath.atan(1.0))
}

///|
test "exp scalar-constant path matches fdlibm across tiny, medium, large, subnormal, Inf, and NaN" {
  inspect(@dmath.exp(0.0), content="1")
  inspect(@dmath.exp(-0.0), content="1")
  inspect(@dmath.exp(1.0), content="2.718281828459045")
  inspect(@dmath.exp(-1.0), content="0.36787944117144233")
  inspect(@dmath.exp(0.5), content="1.6487212707001282")
  inspect(@dmath.exp(-0.5), content="0.6065306597126334")
  inspect(@dmath.exp(-7.4), content="0.0006112527611295723")
  inspect(@dmath.exp(10.0), content="22026.465794806718")
  inspect(@dmath.exp(-10.0), content="0.00004539992976248485")
  inspect(@dmath.exp(1.0e-10), content="1.0000000001")
  inspect(@dmath.exp(-1.0e-10), content="0.9999999999")
  inspect(@dmath.exp(709.0), content="8.218407461554972e+307")
  inspect(@dmath.exp(-710.0), content="4.47628622567513e-309")
  assert_eq(@dmath.exp(1000.0), @double.infinity)
  assert_eq(@dmath.exp(-1000.0), 0.0)
  assert_eq(@dmath.exp(@double.infinity), @double.infinity)
  assert_eq(@dmath.exp(-@double.infinity), 0.0)
  assert_true(@dmath.exp(@double.not_a_number).is_nan())
  // Round-trip consistency with ln across positive/negative values.
  for x in [-12.5, -2.3, -0.4, -0.01, 0.01, 0.4, 2.3, 12.5] {
    let e = @dmath.exp(x)
    assert_true((@dmath.ln(e) - x).abs() < 1.0e-12)
  }
}
