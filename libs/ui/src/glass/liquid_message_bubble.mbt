// iOS 27 Liquid Glass iMessage-style message bubble recipe and interactive node component.
// Uses single-layer `@paint.Glass::liquid` with integrated Apple C-hook SDF tail (`tail = 1` / `-1`),
// symmetric 18pt Apple G² smooth corners matching `ChatKit.framework` (grouping via `tail` + 3pt spacing),
// `InteractiveHighlight` touch-tracked GPU `spot` + elastic squeeze, and `MBUI_GLASS=solid` fallback.

///|
/// Position of a bubble inside a consecutive same-speaker message group.
#derive(Eq, Debug)
pub(all) enum BubbleGroup {
  Solo
  First
  Middle
  Last
}

///|
/// Base bubble corner radius (pt) for iMessage-style liquid glass bubbles.
pub let bubble_radius : Double = 18.0

///|
/// Computes the 4 symmetric corner radii `(tl, tr, br, bl)` for an iMessage-style bubble.
/// Matching native `ChatKit.framework`, all four corners remain symmetric `18pt` Apple G² smooth curves;
/// consecutive message grouping is expressed via `tail` (only `Solo` / `Last` carry a tail) and tight vertical spacing.
pub fn liquid_message_bubble_corners(
  outgoing~ : Bool,
  tail? : Bool = true,
  group? : BubbleGroup = Solo,
) -> (Double, Double, Double, Double) {
  let _ = (outgoing, tail, group)
  (bubble_radius, bubble_radius, bubble_radius, bubble_radius)
}

///|
/// iOS 27 Liquid Glass material recipe for an iMessage-style message bubble.
/// - `outgoing=true`: stained chromatic liquid glass matching native iOS 27 `.regular.tint()` (`clear_style=false`,
///   `alpha=0.80`) or `.clear.tint()` (`clear_style=true`, `alpha=0.54`). Default iMessage blue `#0088FF` light /
///   `#0091FF` dark; if caller passes a custom translucent `accent` (alpha < 0xFF), its alpha is preserved directly.
/// - `outgoing=false`: adaptive neutral liquid glass (`.regular` by default, or `.clear` when `clear_style=true`).
pub fn liquid_message_bubble_glass(
  outgoing~ : Bool,
  accent? : Int64 = clear,
  tail? : Bool = true,
  clear_style? : Bool = false,
  spot? : (Double, Double)? = None,
  solid? : Int64 = clear,
  sharing? : Bool = false,
  adaptive? : Bool? = None,
) -> @paint.Glass {
  let d = is_dark()
  if outgoing {
    let acc = if accent != clear {
      accent
    } else if d {
      0x0091FFFFL
    } else {
      0x0088FFFFL
    }
    let has_custom_alpha = accent != clear && (accent & 0xFFL) < 0xFFL
    let tint = if has_custom_alpha {
      acc
    } else {
      alpha(acc, if clear_style { 0.54 } else { 0.80 })
    }
    let sol = if solid != clear { solid } else { acc | 0xFFL }
    let ad = adaptive.unwrap_or(false)
    maybe_sharing(
      @paint.Glass::liquid(
        blur=if clear_style { 1.4 } else { 2.4 },
        tint~,
        solid=sol,
        saturation=1.22,
        rim=0.80,
        bezel=16.0,
        refraction=22.0,
        chroma=0.06,
        merge=0.0,
        adaptive=ad,
        spot~,
        tail=if tail { 1 } else { 0 },
      ),
      sharing,
    )
  } else {
    let sol = if solid != clear {
      solid
    } else if d {
      0x262629FFL
    } else {
      0xE9E9EBFFL
    }
    let ad = adaptive.unwrap_or(true)
    if clear_style {
      maybe_sharing(
        @paint.Glass::clear(
          blur=0.0,
          tint=0xFFFFFF1AL,
          solid=sol,
          saturation=1.0,
          rim=0.65,
          bezel=15.0,
          refraction=22.0,
          chroma=0.04,
          merge=0.0,
          adaptive=ad,
          spot~,
          tail=if tail { -1 } else { 0 },
        ),
        sharing,
      )
    } else {
      let tint = if d { 0x20202067L } else { 0xFDFCFD67L }
      maybe_sharing(
        @paint.Glass::liquid(
          blur=2.0,
          tint~,
          solid=sol,
          saturation=1.10,
          rim=0.70,
          bezel=15.0,
          refraction=22.0,
          chroma=0.06,
          merge=0.0,
          adaptive=ad,
          spot~,
          tail=if tail { -1 } else { 0 },
        ),
        sharing,
      )
    }
  }
}

///|
/// Neutral liquid glass material recipe for a chat message bubble.
/// Uses `adaptive=false` with high-opacity neutral tint (`col_a >= 0.46`, `col_ch <= 0.08`)
/// so foreground text contrast remains deterministic on both light and dark surfaces.
pub fn liquid_neutral_bubble_glass(
  outgoing~ : Bool,
  tail? : Bool = true,
  spot? : (Double, Double)? = None,
  solid? : Int64 = clear,
  sharing? : Bool = false,
) -> @paint.Glass {
  let d = is_dark()
  let sol = if solid != clear {
    solid
  } else if d {
    0x2D2E32FFL
  } else {
    0xEAE8E4FFL
  }
  let tail_dir = if tail { if outgoing { 1 } else { -1 } } else { 0 }
  if @ui.glass_material() == Frosted {
    let frosted_tint = if d { 0x2E2F34D0L } else { 0xE1E0DDD7L }
    return maybe_sharing(
      @paint.Glass::frosted(
        blur=14.0,
        tint=frosted_tint,
        solid=sol,
        saturation=1.65,
        rim_edge=0.0,
        rim_lit=0.0,
        rim_back=0.0,
        tail=tail_dir,
      ),
      sharing,
    )
  }
  let tint = if d { 0x2E2F34C8L } else { 0xDFDEDAD0L }
  maybe_sharing(
    @paint.Glass::liquid(
      blur=2.0,
      tint~,
      solid=sol,
      saturation=1.12,
      rim=0.72,
      bezel=15.0,
      refraction=22.0,
      chroma=0.05,
      merge=0.0,
      adaptive=false,
      spot~,
      tail=tail_dir,
    ),
    sharing,
  )
}

///|
/// Creates a single-layer iOS 27 Liquid Glass message bubble node in `parent`.
/// Supports integrated 1-piece Euclidean C-hook SDF tail, iMessage grouping corners (`BubbleGroup`),
/// `InteractiveHighlight` touch-tracked GPU `spot` with gentle press squeeze,
/// and `MBUI_GLASS=solid` degradation. Never nest inside another `Glass::liquid` surface.
#callsite(autofill(loc))
pub fn liquid_message_bubble_node(
  parent : @view.View,
  body : (@view.View) -> Unit,
  outgoing~ : Bool,
  tail? : Bool = true,
  group? : BubbleGroup = Solo,
  accent? : Int64 = clear,
  interactive? : Bool = true,
  label? : String = "",
  on_press? : () -> Unit,
  loc~ : SourceLoc,
) -> @view.View {
  let cs = liquid_message_bubble_corners(outgoing~, tail~, group~)
  parent.box(made_for=loc, fn(b) {
    b
    .radius(Is(bubble_radius), loc~)
    .corners(Is(Some(cs)), loc~)
    .padding(Is((14.0, 9.0, 14.0, 9.0)), loc~)
    |> ignore
    if interactive {
      let ih = InteractiveHighlight::new()
      ih.attach(b)
      let track = fn(d : @view.Drag) {
        match d.kind {
          Down => ih.down(d.x, d.y, d.w, d.h)
          Moved => ih.moved(d.x, d.y)
          Up | Off => ih.up()
        }
      }
      b
      .scale(
        By(fn() {
          let p = ih.pressed(b)
          1.0 - 0.032 * p
        }),
        about=At(0.5, 0.5),
        moves_besides=false,
        loc~,
      )
      .glass(
        By(fn() {
          let spot = if !b.glass_solid() && ih.pressed(b) > 0.001 {
            let (_, _, bw, bh) = b.placed_window_now()
            if bw > 0.0 && bh > 0.0 {
              Some(ih.spot(b, bw, bh))
            } else {
              let (sw, sh) = ih.size.get()
              if sw > 0.0 && sh > 0.0 {
                Some(ih.spot(b, sw, sh))
              } else {
                None
              }
            }
          } else {
            None
          }
          Some(liquid_message_bubble_glass(outgoing~, accent~, tail~, spot~))
        }),
        loc~,
      )
      .says(Is(if label != "" { Some(@view.said(Group, label~)) } else { None }), loc~)
      .gesture(
        6.0,
        press=track,
        drag=track,
        tap=fn(_) {
          match on_press {
            Some(f) => f()
            None => ()
          }
        },
      )
      |> ignore
    } else {
      b
      .glass(
        By(fn() { Some(liquid_message_bubble_glass(outgoing~, accent~, tail~)) }),
        loc~,
      )
      |> ignore
    }
    body(b)
  })
}

///|
/// Decorates `v` as a neutral liquid glass chat message bubble surface (18pt Apple G² smooth corners,
/// optional tail, borderless Frosted mode, solid degradation, and continuous materialisation `strength`).
/// When `max_w` is provided, binds `max_width` and `glass` together in a single reactive binding.
/// Returns `v` for chaining.
pub fn liquid_neutral_bubble_decorate(
  v : @view.View,
  outgoing~ : Bool,
  tail : () -> Bool,
  sharing? : Bool = true,
  strength? : () -> Double = fn() { 1.0 },
  max_w? : () -> Double?,
) -> @view.View {
  let glass_now = fn() {
    let gl = liquid_neutral_bubble_glass(outgoing~, tail=tail(), sharing~)
    let s = strength()
    Some(if s < 0.999 { { ..gl, strength: s } } else { gl })
  }
  match max_w {
    Some(mw) =>
      v
      .radius(Is(bubble_radius))
      .sets_together(fn() { (mw(), glass_now()) }, fn(p) {
        v.max_width(Is(p.0)).glass(Is(p.1)) |> ignore
      })
    None => v.radius(Is(bubble_radius)).glass(By(glass_now))
  }
}
