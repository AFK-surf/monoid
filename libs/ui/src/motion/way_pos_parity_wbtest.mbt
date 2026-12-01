///|
test "spring_pos_at, Spec::pos_at and Way::value_at match tuple-returning counterparts bit-for-bit" {
  // Under-damped, critically damped, and over-damped springs.
  let ratios = [0.6, 0.85, 1.0, 1.35]
  let ts = [0.0, 0.008, 0.05, 0.16, 0.4, 1.2]
  for ratio in ratios {
    for t in ts {
      assert_eq(spring_pos_at(ratio, 350.0, -42.5, 120.0, t), spring_at(ratio, 350.0, -42.5, 120.0, t).0)
    }
  }
  // Every Spec variant across before-delay, mid-flight, and past-end timestamps.
  let specs : Array[(Spec, Double, Double, Double)] = [
    (spring(ratio=0.75, stiffness=400.0, threshold=0.001, delay=20.0), 0.0, 100.0, 50.0),
    (spring(ratio=1.0, stiffness=1200.0, threshold=0.001), 10.0, -30.0, -80.0),
    (spring(ratio=1.4, stiffness=600.0, threshold=0.001), 0.0, 50.0, 0.0),
    (tween(240.0, ease=@ui.Out, delay=30.0), 0.0, 1.0, 0.0),
    (moved(points=1.0, over=120.0, delay=10.0), 0.0, 120.0, 0.0),
    (moved(points=1.0, over=120.0), 60.0, 0.0, 200.0),
    (Snap(15.0), 0.0, 1.0, 0.0),
    (inertia_to(delay=10.0), 0.0, 100.0, 400.0),
  ]
  for item in specs {
    let (spec, from, to, v0) = item
    let dur = spec.duration(from, to, v0)
    for ms in [-5.0, 0.0, 10.0, 25.0, dur * 0.5, dur, dur + 50.0] {
      assert_eq(spec.pos_at(ms, dur, from, to, v0), spec.value_at(ms, dur, from, to, v0).0)
    }
    let w = Way::new(from)
    w.go(to, spec, at=100.0, velocity=v0)
    for t in [50.0, 100.0, 115.0, 100.0 + dur * 0.5, w.end(), w.end() + 20.0] {
      assert_eq(w.value_at(t), w.at(t).0)
    }
  }
}
