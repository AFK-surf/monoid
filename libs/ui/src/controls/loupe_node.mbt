// The loupe (iOS 27's UITextLoupeSession, Android's Magnifier) as a node of the window's tree: what a finger hides as
// it drags what needs seeing where it is (@ui.finger_reads: a field's caret or the ends of what is picked by their
// handles, a long press's word slid on) shown larger over it (View::magnifies), in an iOS 27 liquid glass lens capsule
// (`droplet_role=4`, 115x85 pt, r=42.5, lifted 75 pt over the caret, 1.25x content zoom, 8% white sheen, tight outer
// elevation shadow), over all else of the window (View::over_all), taking no press nor the focus.

///|
/// The loupe over all else of the window in `root` (one of what the root holds: View::over_all), while `on` holds (else
/// nothing is read), of what the finger reads.
#callsite(autofill(loc))
pub fn loupe_node(root : @view.View, on : () -> Bool, loc~ : SourceLoc) -> Unit {
  @glass.liquid_loupe_node(
    root,
    on,
    @ui.finger_reads,
    bg=fn() { theme().p.bg },
    solid=fn() { theme().p.raised },
    shadow_color=fn() { if theme().dark { 0x00000040L } else { 0x0000001AL } },
    width=loupe_w,
    height=loupe_h,
    zoom=loupe_zoom,
    lift=loupe_lift,
    side_inset=loupe_side,
    grow=loupe_grow,
    shadow_blur=lens_shadow,
    shadow_y=lens_shadow_y,
    loc~,
  )
}

///|
/// Calibrated against real iOS 27.0 UITextLoupeSession 3x captures (`115x85 pt`, `r=42.5`, `-75 pt` lift, `1.242x`
/// caret magnification, `grow=1.0` resting scale so laid-out size and zoom are exact at rest).
let loupe_zoom : Double = 1.25

///|
let loupe_w : Double = 115.0

///|
let loupe_h : Double = 85.0

///|
let loupe_lift : Double = 75.0

///|
let loupe_side : Double = 8.0

///|
let loupe_grow : Double = 1.0

///|
/// Tight outer elevation shadow calibrated against real iOS 27 text loupe (`shR=6.7, shOff=(0, 3.67..11)`).
let lens_shadow : Double = 9.0

///|
let lens_shadow_y : Double = 5.0
