// iOS 27 Liquid Glass iMessage-style message bubble recipe and interactive node component.
// Uses single-layer `@paint.Glass::liquid` with integrated Apple C-hook SDF tail (`tail = 1` / `-1`),
// symmetric 18pt Apple G² smooth corners matching `ChatKit.framework` (grouping via `tail` + 3pt spacing),
// `InteractiveHighlight` touch-tracked GPU `spot` + elastic squeeze, and `MBUI_GLASS=solid` fallback;
// the neutral chat bubble (`neutral_bubble_glass`) is an opaque ground of the same shape, no glass.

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
/// Neutral chat message bubble ground: its shape (18pt corners, its tail) drawn in one opaque neutral colour on every
/// glass material (Glass::ground), no liquid glass, frost or refraction, so its words read the same over anything.
/// The colour is neutral_bubble_ground's, in the hue of the theme the window's tree is drawn in now (read as it changes).
pub fn neutral_bubble_glass(outgoing~ : Bool, tail? : Bool = true, solid? : Int64 = clear) -> @paint.Glass {
  let sol = if solid != clear { solid } else { neutral_bubble_ground_now() }
  @paint.Glass::ground(solid=sol, tail=if tail { if outgoing { 1 } else { -1 } } else { 0 })
}

///|
/// The neutral bubble's lightness by day and by night: the warm grey #EAE8E4 the solid fallback had, and #292A2E, the
/// tone the liquid glass bubble showed over the page (words on frosted panels over it keep 4.5:1).
let neutral_bubble_day : Int64 = 0xEAE8E4FFL

///|
let neutral_bubble_night : Int64 = 0x292A2EFFL

///|
/// The neutral bubble's ground in the theme drawn now (@ui.tree_theme, light or dark as is_dark says): its lightness
/// its own, its hue and chroma those of the theme's ground (neutral_bubble_ground). A theme light or dark other than the
/// one drawn says nothing of its hue: the bubble's own colour then.
fn neutral_bubble_ground_now() -> Int64 {
  let d = is_dark()
  let t = @ui.tree_theme()
  if t.dark == d {
    neutral_bubble_ground(dark=d, bg=t.bg, surface=t.surface)
  } else if d {
    neutral_bubble_night
  } else {
    neutral_bubble_day
  }
}

///|
/// The neutral bubble's ground over a theme's grounds: its own OKLab lightness (#EAE8E4's by day, #292A2E's by night),
/// in the hue and chroma of the ground it is tinted as, the page's (`bg`) by day and what lies over it (`surface`) by
/// night, the grounds whose tint the bubble's own colour has. Over the warm paper (#F5F3EF, #26272B) it is
/// those colours exactly; over a colour theme's grounds, theirs at its lightness (blue's: #E4E9F1, #262A32); over
/// untinted grounds a grey as light. As light as it was, what is read on it reads as it did.
pub fn neutral_bubble_ground(dark~ : Bool, bg~ : Int64, surface~ : Int64) -> Int64 {
  let (l, _, _) = oklab_of(if dark { neutral_bubble_night } else { neutral_bubble_day })
  let (_, a, b) = oklab_of(if dark { surface } else { bg })
  let (r, g, bl) = srgb_of(l, a, b)
  let ch = fn(x : Double) -> Int64 { (clamp(x, 0.0, 1.0) * 255.0).round().to_int64() }
  (ch(r) << 24) | (ch(g) << 16) | (ch(bl) << 8) | 0xFFL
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
/// Decorates `v` as a neutral chat message bubble (neutral_bubble_glass: 18pt corners, optional tail, opaque on every
/// glass material) coming in by `strength` (0: none of it drawn, 1: all of it).
/// When `max_w` is provided, binds `max_width` and its ground together in a single reactive binding.
/// Returns `v` for chaining.
pub fn neutral_bubble_decorate(
  v : @view.View,
  outgoing~ : Bool,
  tail : () -> Bool,
  strength? : () -> Double = fn() { 1.0 },
  max_w? : () -> Double?,
) -> @view.View {
  let glass_now = fn() {
    let gl = neutral_bubble_glass(outgoing~, tail=tail())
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
