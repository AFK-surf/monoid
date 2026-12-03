// A view made once (the model; the way there's 2). Each node is made when it first shows and stays
// until what holds it lets it go; what of it changes is a binding of one property (one a property: bound again, the
// one before is let go), marked as what it read changes and worked out again as the next frame begins (Tree::queued:
// however often it changed meanwhile, once; nothing is laid out or drawn as a value is set), and that property alone
// is set again, and only if it came out otherwise: a layout property marks the node (and what
// holds it) to be laid out, a paint property the node's instance to be made again, a place property (how far it is
// drawn off, how opaque) its instance and those of what it holds. What comes and goes is a node of its own (`show`,
// `pick`, `each`), whose nodes it makes, keeps and lets go. Acting is a callback run outside any tracking. Time is a
// signal (Tree::drawn_at: what is drawn by the clock samples it), read where it is used.
//
// Each node owns what it is made with: its making runs in a scope of its own (a node's, owned by nothing else), so what
// it makes there (its bindings, any effect, effect_cleanup or effect of its own, what it says to let go with it:
// View::owns) is stopped as the node is let go, its cleanups run once; a binding set on it later is made in that scope
// too. The scope of a node made by a structure's binding (what `show` shows) is its own, not that binding's: the
// binding running again leaves it be.
//
// Nodes are a pool by index (no pointer cycles under reference counting): a node holds what holds it and
// what it holds as indexes, and a `View` is a handle (the tree, the index, the node's making there). A handle on a node
// let go does nothing (View::live, where every handle's use begins): its index made again since is another node.
//
// A frame (Tree::frame) does what was marked and nothing else: runs the bindings told, lays out the nodes marked
// (flex's reuse) and visits the nodes it laid out again and what they hold, a node whose place or look changed alone.
// What a node draws (Content) is kept where it is its own and made again only as its look or size changes; where it is
// in what holds it and how opaque are its composition, set again alone as it moves or fades, what it holds left as it
// is; the window's places are worked out as the scene is gone through (Tree::each_drawn), for drawing and hitting
// alike. What a frame changed (Tree::changed, Tree::composed) is for the host to take.
//
// What this package is not yet (the way there's 3): its words are measured by a function given to it, its instances
// are `Drawn` records the host turns into its own.

///|
/// A property's value: set once (`Is`), or worked out (`By`), tracked, and set again as what it read changes.
pub(all) enum Live[T] {
  Is(T)
  By(() -> T)
}

///|
/// Who a node is: its index and its making there (an index made again is another node).
#derive(Eq, Debug)
pub(all) struct NodeId {
  at : Int
  gen : Int
}

///|
pub impl Hash for NodeId with hash_combine(self, hasher) { // det-ok(builtin-hash): deterministic integer key for insertion-ordered Map/Set[NodeId] (avoids Hasher::new per lookup)
  hasher.combine_int(self.at)
  hasher.combine_int(self.gen)
}

///|
pub impl Hash for NodeId with hash(self) { // det-ok(builtin-hash): deterministic seed-free integer mix for insertion-ordered Map/Set[NodeId] keys (avoids Hasher::new per lookup)
  let mut h = (self.at * 0x9e3779b1) ^ (self.gen * 0x85ebca6b)
  h = (h ^ (h.reinterpret_as_uint() >> 16).reinterpret_as_int()) * 0x45d9f3b
  h ^ (h.reinterpret_as_uint() >> 16).reinterpret_as_int()
}

///|
/// What a node is drawn as, kept by the node: its ground (0: none), its words and their ink, how opaque, and how far it
/// is drawn off where it is laid out (what it holds drawn off with it).
#derive(Eq, Debug)
pub(all) struct Look {
  mut ground : Int64
  /// what is composited directly over `ground` on the same surface (hover, press, flash wash): View::ground_over
  mut ground_over : Int64
  mut ink : Int64
  mut words : String
  /// what is drawn of its words where they have not the room on their line and it says shorter ones (View::shorter;
  /// None: its words): read out, found and measured as its words, drawn as this
  mut words_drawn : String?
  /// how its words are set (View::words: their size, weight, line and whether they wrap)
  mut words_look : WordsLook
  /// its words in pieces set their own way (View::words_runs: a run's own look; none: all of them as words_look says)
  mut runs : Array[@text.Run]
  /// how its pieces are set where they say nothing of it themselves (View::runs_look: a link's ink, code's, faces)
  mut runs_look : RunsLook
  /// the link of its pieces held, by its first piece (-1 none): its pressed ground under it (View::runs_pressed)
  mut runs_pressed : Int
  /// what of its words is picked with the pointer, from until (none: the same): its pieces' (View::runs_picked)
  mut runs_picked : (Int, Int)
  /// what of its words is marked under them, each part its own way (View::runs_marks: what is found, what is gone to)
  mut runs_marks : Array[RunsMark]
  /// the shadow it casts under its ground (blur, how far down, colour; 0 blur: none): View::shadow
  mut shadow : (Double, Double, Int64)
  /// the halo its words are drawn on, under them (its blur's sigma in points, its colour; 0 blur: none): View::words_halo
  mut halo : (Double, Int64)
  /// the rounded rectangles it draws over its ground, under its shapes: View::rects
  mut rects : Array[@paint.Rect]
  /// the shapes it draws over its ground (their outlines, as said: what they come to drawn kept by them), and the one
  /// colour they are drawn in where it is not 0 (their own where it is): View::shapes, View::tint
  mut shapes : Array[@paint.Shape]
  mut tint : Int64
  /// the lines it draws over its shapes (round-capped strokes through points, each in its own colour): View::lines
  mut lines : Array[@paint.Line]
  /// the edge drawn round its ground, inside it (how wide, its colour; 0 wide: none): View::edge
  mut edge : (Double, Int64)
  /// an outer concentric ring round the node, drawn after what it holds and outside its clip (width, gap, colour): View::ring
  mut ring : (Double, Double, Int64)
  /// the concentric ring shown while the keyboard's focus is on the node (width < 0: theme default): View::focus_ring
  mut focus_ring : (Double, Double, Int64)?
  /// the picture it shows over its ground, all of it filled (its source as what hosts the tree keeps pictures by, what
  /// stands in for it till it is decoded at the size it is drawn ("" none), the most pixels it is asked at), drawn as
  /// what hosts the tree draws one (None: none): View::image
  mut image : (String, String, Int)?
  /// the room its picture is judged ready for (its whole picture shown, not what stands in for it, once decoded for
  /// that room; (0, 0): where it is drawn), as what a picture on its way somewhere is judged by where it goes:
  /// View::image_for
  mut image_for : (Double, Double)
  /// its picture covering it, cut where it is not as wide for as tall (View::image_covers); else filling it
  mut image_cover : Bool
  /// its picture contained in it, all of it shown as wide for as tall as it is, in its middle (View::image_contains);
  /// else filling it (covering it said, covering it)
  mut image_contain : Bool
  /// its picture covering it from where it says, across and down (0 its start, 1 its end): cut where it is not as wide
  /// for as tall, as much of it as shows taken from there (View::image_covers_at); None as image_cover says
  mut image_cover_at : (Double, Double)?
  /// its picture fading in as it is decoded (View::image_fades); else there at once
  mut image_fade : Bool
  /// where in it its picture lies (x, y, w, h, in its own terms) and the matte filling the rest of it, drawn with the
  /// picture in one (its edge cut once, its corners its own): View::image_in; None, the picture fills it
  mut image_in : ((Double, Double, Double, Double), Int64)?
  /// how round its corners are (its ground's, its glass's), and the glass it is drawn as under what it draws (None: none):
  /// View::radius, View::glass
  mut radius : Double
  /// its corners each (top left, then round it), where it says them, in its radius's place (None: all as its radius):
  /// View::corners
  mut corners : (Double, Double, Double, Double)?
  mut glass : @paint.Glass?
  /// whether bare text in this subtree adapts its ink luminance to the backdrop behind it without a glass capsule: View::adaptive_ink
  mut adaptive_ink : Bool
  /// foreground optical lens applied to this node's children (offscreen Gaussian defocus + spherical bevel refraction +
  /// SDF clipping; none when resting): View::content_lens
  mut content_lens : @paint.ContentLens
  mut alpha : Double
  mut dx : Double
  mut dy : Double
  /// and how far besides, in its own widths and heights as it is laid out (a page slid off by its width)
  mut sx : Double
  mut sy : Double
  /// how big it is drawn, what it holds with it (1: as laid out), about which point of it (shares of its width and
  /// height): View::scale
  mut scale : Double
  mut pivot : Pivot
  /// how far its farthest corner may stand off where it is laid out for its scale (points; 0: as far as it goes), and
  /// the widest it has swung from 1 under that binding: View::scale's max_shift (Node::scaled_at)
  mut scale_shift : Double
  mut scale_peak : Double
  /// whether this node's scale moves popovers placed beside it or its descendants (View::scale's `moves_besides`: false
  /// for transient press feedback so a clicked button's bounce never drifts an opening menu's laid-out origin)
  mut scale_for_beside : Bool
  /// how far what it draws itself is turned (radians; not what it holds), and whether about the middle of what it draws
  /// (else its own): View::turn
  mut turn : Double
  mut turn_drawn : Bool
  /// how far before its edges what it holds fades out towards them (start, top, end, foot; 0 none): View::fades
  mut fades : (Double, Double, Double, Double)
  /// Android's stretch of what it holds (View::stretches): from its top positive, from its foot negative; 0 none
  mut stretch : Double
  /// how far it and what it holds are drawn off where they are laid out, drawn only (View::drawn_off); how far its own
  /// ground is drawn off and how much bigger than it is laid out, and how round (View::ground_drawn)
  mut drawn_off : (Double, Double)
  /// whether that is drawn off exactly as far as said, by parts of a pixel (View::drawn_off's `exact`), not by whole ones
  mut drawn_exact : Bool
  mut ground_drawn : GroundShape
  /// whether what it holds past its edges fades out towards them softly, by how far it reaches past (View::cuts_softly)
  mut cut_soft : Bool
  /// what it draws called by name, as what finds it on screen calls it (an icon's: View::drawn_as)
  mut drawn_as : String
  /// whether what it holds is cut to it, its corners round as its own (View::clips)
  mut clips : Bool
  /// how far past its foot that cut reaches (View::clips_past: a block of a page's list closing, cut as tall as it is
  /// drawn, not as it rests)
  mut clips_past : Double
  /// what it stands at the foot of, and how far past that one's foot its cut reaches while it does (View::fades_past)
  mut fades_past_in : NodeId?
  mut fades_past : Double
  /// whether its words' lines each stand in the middle of its width (View::words_centered)
  mut words_center : Bool
  /// whether its words, not wrapped, keep their line breaks, each line as it is (View::words_breaks)
  mut words_breaks : Bool
  /// whether single-line words are optically centered vertically within their line box (View::words_optical)
  mut words_optical : Bool
  /// whether its words shape digits all one width (View::words_tabular; None follows theme)
  mut words_tabular : Bool?
  /// how many times what its glyphs are drawn by was said (View::glyphs_by): its words drawn again as it is
  mut glyphs_said : Int
  /// whether its words' ellipsis, one line cut short past it, is drawn past its box (View::ellipsis_past)
  mut ellipsis_past : Bool
  /// the picture it draws as wide as it is laid out, its curves cut for the pixels it is drawn at (View::picture)
  mut picture : @pixels.Vector?
}

///|
/// What a node draws, where it is its own (its origin its top left, as opaque as itself): which node, how big, its
/// ground, its words. Made again only as one of these changes; where it is and how opaque it is drawn are its place's
/// and its holders' (composed as the scene is gone through: Tree::each_drawn).
#derive(Eq, Debug)
pub(all) struct Content {
  id : NodeId
  w : Double
  h : Double
  ground : Int64
  ink : Int64
  words : String
  /// what is drawn of its words (Look's words_drawn: shorter ones in their place; None: its words)
  words_drawn : String?
  words_look : WordsLook
  runs : Array[@text.Run]
  runs_look : RunsLook
  runs_pressed : Int
  runs_picked : (Int, Int)
  runs_marks : Array[RunsMark]
  shadow : (Double, Double, Int64)
  /// the halo its words are drawn on (View::words_halo)
  halo : (Double, Int64)
  rects : Array[@paint.Rect]
  shapes : Array[@paint.Shape]
  lines : Array[@paint.Line]
  tint : Int64
  radius : Double
  /// its corners each, where it says them (View::corners)
  corners : (Double, Double, Double, Double)?
  /// the edge round its ground (View::edge)
  edge : (Double, Int64)
  /// the outer concentric ring round it (width, gap, colour; width < 0: theme focus default): View::ring, View::focus_ring
  ring : (Double, Double, Int64)
  /// the picture it shows, all of it filled (View::image)
  image : (String, String, Int)?
  /// the room its picture is judged ready for (View::image_for)
  image_for : (Double, Double)
  /// its picture covering it, not stretched to it (View::image_covers)
  image_cover : Bool
  /// its picture contained in it, not stretched to it (View::image_contains)
  image_contain : Bool
  /// its picture covering it from where it says, across and down (View::image_covers_at)
  image_cover_at : (Double, Double)?
  /// its picture fading in as it is decoded (View::image_fades)
  image_fade : Bool
  /// where in it its picture lies and the matte round it (View::image_in)
  image_in : ((Double, Double, Double, Double), Int64)?
  glass : @paint.Glass?
  /// whether bare text in this subtree adapts its ink luminance to the backdrop behind it (View::adaptive_ink)
  adaptive_ink : Bool
  /// drawn by what hosts it (View::hosted: the old view, built its own way, in its place)
  hosted : Bool
  /// what it holds cut to it, its corners round as its own (View::clips)
  clips : Bool
  /// on its way in or out (View::comes), cut to itself as well: its own words drawn within it, not past it over what
  /// is beside it, as what it holds is (clips with it, its way's while it goes)
  clips_self : Bool
  /// where cut to itself on its way (clips_self), or where it says it clips, which of its sides cut it: 0 all four (what
  /// said it clips: View::clips, but `down`);
  /// 1 its top and its foot, down a column; 2 its two ends, along a row. A way goes down its column or along its row:
  /// what it holds is cut where the way has got, never across, where nothing goes (a pick's what fades as wide as it
  /// was over a narrower place it left, drawn whole: pick_leave.mbt; the user, 2026-11-17)
  clips_way : Int
  /// its words' lines each in the middle of its width (View::words_centered)
  words_center : Bool
  /// its words, not wrapped, on their lines as written (View::words_breaks)
  words_breaks : Bool
  /// its single-line words optically centered vertically within their line box (View::words_optical)
  words_optical : Bool
  /// whether its words shape digits all one width (View::words_tabular; None follows theme)
  words_tabular : Bool?
  /// how many times what its glyphs are drawn by was said (View::glyphs_by; Tree::glyphs_of)
  glyphs_said : Int
  /// its words' ellipsis drawn past its box where it has not the room for it (View::ellipsis_past)
  ellipsis_past : Bool
  /// the picture it draws as wide as it is (View::picture)
  picture : @pixels.Vector?
  /// what it is drawn in as its bones, its own or what holds it's (View::bones): 0 none
  bones : Int64
  /// in its bones, how: drawn as its words, shapes and grounds are (0), one piece of its own box (1: View::bone_whole),
  /// or nothing, in one drawn whole (2)
  bone_as : Int
  /// whether it draws anything of its own (Content::draws) or words of its own (its runs, what is drawn of its words),
  /// worked out once as it is made: what a walk of the scene asks of each in the order (ui's view_draws)
  draws_any : Bool
}

///|
/// Whether it draws anything of its own: a ground, words, shapes, lines, a picture, glass, or what hosts it (the one place that says what
/// a node draws, for what asks whether it draws nothing: Tree::alone).
pub fn Content::draws(self : Content) -> Bool {
  // (a ground of no opacity draws nothing: ui's paint of it, an old view's box's grounded)
  (self.ground & 0xFFL) != 0L ||
  (self.edge.0 > 0.0 && (self.edge.1 & 0xFFL) != 0L) ||
  self.ring.0 < 0.0 ||
  (self.ring.0 > 0.0 && (self.ring.2 & 0xFFL) != 0L) ||
  self.image is Some(_) ||
  self.words != "" ||
  !self.rects.is_empty() ||
  !self.shapes.is_empty() ||
  !self.lines.is_empty() ||
  self.picture is Some(_) ||
  self.glass is Some(_) ||
  self.shadow.0 > 0.0 ||
  self.hosted
}

///|
/// Whether what a node looks as draws anything of its own, as its content says it (Content::draws), or words of its own (its
/// runs, what is drawn of its words): Content's `draws_any`.
fn look_draws_any(l : Look, hosted : Bool, ring : (Double, Double, Int64)) -> Bool {
  (l.ground & 0xFFL) != 0L ||
  (l.ground_over & 0xFFL) != 0L ||
  (l.edge.0 > 0.0 && (l.edge.1 & 0xFFL) != 0L) ||
  ring.0 < 0.0 ||
  (ring.0 > 0.0 && (ring.2 & 0xFFL) != 0L) ||
  l.image is Some(_) ||
  l.words != "" ||
  !l.rects.is_empty() ||
  !l.shapes.is_empty() ||
  !l.lines.is_empty() ||
  l.picture is Some(_) ||
  l.glass is Some(_) ||
  l.shadow.0 > 0.0 ||
  hosted ||
  !l.runs.is_empty() ||
  l.words_drawn is Some(_)
}

///|
/// A node's content unfolded where the window draws it (what holds it drawn off and faded with it): for a test, or a
/// host that takes the window whole.
#derive(Eq, Debug)
pub(all) struct Drawn {
  id : NodeId
  x : Double
  y : Double
  w : Double
  h : Double
  alpha : Double
  ground : Int64
  ink : Int64
  words : String
  words_look : WordsLook
  runs : Array[@text.Run]
  runs_look : RunsLook
  runs_pressed : Int
  runs_picked : (Int, Int)
  runs_marks : Array[RunsMark]
  shadow : (Double, Double, Int64)
  /// the halo its words are drawn on (View::words_halo)
  halo : (Double, Int64)
  rects : Array[@paint.Rect]
  shapes : Array[@paint.Shape]
  lines : Array[@paint.Line]
  tint : Int64
  radius : Double
  /// its corners each, where it says them (View::corners)
  corners : (Double, Double, Double, Double)?
  /// the edge round its ground (View::edge)
  edge : (Double, Int64)
  /// the outer concentric ring round it (width, gap, colour; width < 0: theme focus default): View::ring, View::focus_ring
  ring : (Double, Double, Int64)
  /// the picture it shows, all of it filled (View::image)
  image : (String, String, Int)?
  /// the room its picture is judged ready for (View::image_for)
  image_for : (Double, Double)
  /// its picture covering it, not stretched to it (View::image_covers)
  image_cover : Bool
  /// its picture contained in it, not stretched to it (View::image_contains)
  image_contain : Bool
  /// its picture covering it from where it says, across and down (View::image_covers_at)
  image_cover_at : (Double, Double)?
  /// its picture fading in as it is decoded (View::image_fades)
  image_fade : Bool
  /// where in it its picture lies and the matte round it (View::image_in)
  image_in : ((Double, Double, Double, Double), Int64)?
  glass : @paint.Glass?
  /// whether bare text in this subtree adapts its ink luminance to the backdrop behind it (View::adaptive_ink)
  adaptive_ink : Bool
  /// drawn by what hosts it (View::hosted: the old view, built its own way, in its place)
  hosted : Bool
  /// what it holds cut to it, its corners round as its own (View::clips)
  clips : Bool
  /// on its way in or out (View::comes), cut to itself as well: its own words drawn within it, not past it over what
  /// is beside it, as what it holds is (clips with it, its way's while it goes)
  clips_self : Bool
  /// where cut to itself on its way (clips_self), or where it says it clips, which of its sides cut it: 0 all four (what
  /// said it clips: View::clips, but `down`);
  /// 1 its top and its foot, down a column; 2 its two ends, along a row. A way goes down its column or along its row:
  /// what it holds is cut where the way has got, never across, where nothing goes (a pick's what fades as wide as it
  /// was over a narrower place it left, drawn whole: pick_leave.mbt; the user, 2026-11-17)
  clips_way : Int
  /// its words' lines each in the middle of its width (View::words_centered)
  words_center : Bool
  /// its words, not wrapped, on their lines as written (View::words_breaks)
  words_breaks : Bool
  /// its single-line words optically centered vertically within their line box (View::words_optical)
  words_optical : Bool
  /// whether its words shape digits all one width (View::words_tabular; None follows theme)
  words_tabular : Bool?
  /// how many times what its glyphs are drawn by was said (View::glyphs_by; Tree::glyphs_of)
  glyphs_said : Int
  /// its words' ellipsis drawn past its box where it has not the room for it (View::ellipsis_past)
  ellipsis_past : Bool
  /// the picture it draws as wide as it is (View::picture)
  picture : @pixels.Vector?
  /// what it is drawn in as its bones (Content's): 0 none; nothing of its words found as words then
  bones : Int64
  /// in its bones, how (Content's)
  bone_as : Int
}

///|
/// What the tree did, counted from its making: nodes made and let go; bindings run, and of them those whose value came
/// out the same (nothing set, nothing marked); computes of the layout and nodes it laid out again; nodes a frame visited
/// (laid out, placed, looked at); words measured; instances made again; instances handed to the host as changed;
/// orders made again; structure bindings run (show, pick, each). For a test to say what work a change did, not how long
/// it took.
#derive(Eq, Debug)
pub(all) struct Work {
  /// what goes beside another placed by it (View::beside: each worked out)
  mut besides : Int
  mut made : Int
  mut let_go : Int
  mut bound : Int
  mut same : Int
  mut computes : Int
  mut laid : Int
  mut visited : Int
  mut measured : Int
  mut instances : Int
  mut composed : Int
  mut changes : Int
  mut orders : Int
  /// nodes visited while putting a holder's boxes again in order (Tree::boxes)
  mut boxes_walked : Int
  mut structure : Int
  /// bindings looked at as something asked at once (Tree::pull): those marked, each once
  mut pulled : Int
  /// the boxes round what a node and what it holds draw worked out afresh (View::scale's Drawn: Tree::drawn_box_of)
  mut drawn_boxes : Int
  /// where things stand laid out and placed once a change was told whole (Tree::settle_now: View::laid_before_causes)
  mut settles : Int
  /// nodes a search for what a point is for went through (Tree::target_at's walk)
  mut found_walked : Int
  /// of them, those drawn smaller than a press's room near the point, kept to ask whether it reaches them (reach.mbt)
  mut near_kept : Int
  /// nodes told whether they take input, as what takes input is told anew (Tree::inputs_down, inputs_each)
  mut inputs_walked : Int
  /// entries of the drawing order put in it again as a run of it is made again, kept or worked out (Tree::order_from)
  mut order_copied : Int
  /// layout passes run (Tree::laid_out, each that laid out or placed something), and of them those run again inside
  /// one for what it told as it ended, by what told it (`again_names`' order): for a hang's report to say whether a pass
  /// is done over and over and for what
  mut passes : Int
  again : FixedArray[Int]
  /// the tree's bindings run (Tree::queued's, each read again as it is due or pulled, and the first as it is made):
  /// what a hang's frame calls its tree bindings, counted (a change no binding of what shows reads runs none)
  mut bindings_run : Int
}

///|
/// What a layout pass is run again inside one for (Work's `again`, in its order): bindings told as it was laid out,
/// what rows left out, sizes followed, what waited on it laid out, what is brought into sight, what the focus holds in
/// sight, what is under the pointer, the column's bar the pointer is along.
pub let again_names : FixedArray[String] = ["told", "outs", "sizes", "waits", "shows", "holds", "withins", "bars"]

///|
/// A node of the pool.
// state_rev is never read: Tree::said_pass does not go through a node again for its state
#warnings("-unused_field")
struct Node {
  /// which making of this index it is (a handle on an earlier one finds it let go)
  mut gen : Int
  mut live : Bool
  flex : @flex.Node
  look : Look
  mut parent : Int
  /// A last-resort ellipsis in its own words was deliberately allowed, without changing their sizing.
  mut allow_ellipsis : Bool
  /// Single-line words truncate in the middle (preserving file extensions and trailing grapheme clusters) when laid out
  /// narrower than their full width, computed from actual laid-out width (`Tree::shorter_in`).
  mut cut_middle : Bool
  /// Whether `View::offset_snapped` snaps `look.dx`/`look.dy` onto `Tree::pixel_grid` (half-up) in `Tree::place`.
  mut offset_snap : Bool
  /// its words, and all made in it, at the size they are said, whatever the system's size of words (View::box's
  /// `words_as_said`, taken from what it is made in as it is made: View::words_scale answers 1)
  mut words_as_said : Bool
  kids : Array[Int]
  /// its scope (what it was made with, and what is set on it, owned), and what stops it
  mut owner : @signals.ReactiveNode?
  mut stop : (() -> Unit)?
  /// what else goes with it (View::owns, its structure's binding), each by its key, run once as it is let go: a few,
  /// most of them none (an array: no map made for each node, nor its values copied as it goes)
  drops : Array[(Int, () -> Unit)]
  /// the key the next of them is kept by
  mut drop_next : Int
  /// what it said to do as it starts leaving (View::on_leaving) and as it comes back from leaving (View::on_back), and
  /// whether its starting to leave has been told (Tree::tell_leaving: once, told anew once it has come back)
  leavings : Array[() -> Unit]
  backs : Array[() -> Unit]
  mut leave_told : Bool
  /// its properties' bindings, by property (Prop::ord): what stops each (Node::prop_set; a few, as `drops`)
  props : Array[(Int, () -> Unit)]
  mut on_press : (() -> Unit)?
  /// what the second of two presses of it does in place of its press (View::on_double_press)
  mut on_double_press : (() -> Unit)?
  /// what a step up (1) or down (-1) asked of it does (View::on_step: a slider's, as a screen reader moves it)
  mut on_step : ((Int) -> Unit)?
  /// whether it is a top row of the app's own (View::moves_window: a press on it its own), and whether a press on it
  /// moves the window now
  mut top_row : Bool
  mut moves_window : Bool
  /// what the pointer's secondary button pressed on it asks for (View::on_menu)
  mut on_menu : ((Menu) -> Unit)?
  /// what a wheel turned over it does (View::on_wheel, View::on_wheel_moves): true where it took it
  mut on_wheel : ((Wheel) -> Bool)?
  /// how many times what a wheel does to it was said: a wheel asked of it as it was said then, asked only while it
  /// still is so (Tree::wheel_at)
  mut wheel_said : Int
  // (what is in it moving by no wheel, the wheel goes on to what is drawn under it: View::wheel_passes)
  mut wheel_passes : Bool
  /// what a key does to it (View::on_key): true where it took the key
  mut on_key : ((Key) -> Bool)?
  /// how many times what a key does to it was said (View::on_key): a key asked of it as it was said then, asked only
  /// while it still is so (Tree::key_at)
  mut key_said : Int
  /// what back does to it, once done (View::takes_back) or step by step (View::follows_back), and how many times it
  /// was said (a gesture held by one saying of it goes to that one alone: Tree::back_step)
  mut on_back : (() -> Unit)?
  mut on_back_step : ((BackStep) -> Unit)?
  mut back_said : Int
  /// what forward does to it, once done (View::takes_forward) or step by step (View::follows_forward), and how many
  /// times it was said (a gesture held by one saying of it goes to that one alone: Tree::forward_step)
  mut on_forward : (() -> Unit)?
  mut on_forward_step : ((BackStep) -> Unit)?
  mut forward_when : (() -> Bool)?
  mut forward_said : Int
  /// whether it is held, and pointed at, as what reads it reads it (View::pressed, View::pointed): made as first read,
  /// let go with it
  mut pressed_cell : @signals.Signal[Bool]?
  mut pointed_cell : @signals.Signal[Bool]?
  /// where the tree keeps sources (a Tester's: source.mbt) and its ground (View::ground) is bound, what its ground, as
  /// last worked out, read of what shows it (ground_read_*: the hand on a node, the keyboard's focus): a ground seen in
  /// a state it is not in now, which the corner rule holds at rest as shown (ui's corners.mbt, Node::lit_ground). None
  /// kept elsewhere
  mut ground_read : Int
  mut ground_over_read : Int
  /// what it does as the pointer moves onto it or over it (View::on_pointer_moved): the pointer's own moving, not a
  /// layout putting it under a still pointer
  mut on_pointer_moved : (() -> Unit)?
  /// whether what the pointer is over is it or held by it, made as first read (View::pointed_in)
  mut pointed_in_cell : @signals.Signal[Bool]?
  /// whether the pointer is within it as it was last placed, made as first read (View::pointer_within)
  mut within_cell : @signals.Signal[Bool]?
  /// which piece of it the pointer is over, by what says it from where the pointer is in its own terms, made as first read
  /// (View::pointer_piece)
  mut piece_cell : (@signals.Signal[Int], (Double, Double) -> Int)?
  /// how many times how its words are set was said (their words, pieces, look: View::words_said), made as first read
  mut said_cell : @signals.Signal[Int]?
  /// a row of a list made by its key (View::each; a page's list's slot and block, View::scrolls_window): the same while
  /// its key is there, whatever is made in it anew (read by View::row_place alone)
  mut each_row : Bool
  /// a box made by a structure (View::show, pick, each) to hold its callback's content, whether the callback set
  /// properties on it directly, and whether it currently mirrors a single child's row-shrink contract
  mut structure_box : Bool
  mut structure_own : Bool
  mut structure_synced : Bool
  /// whether it takes input now as what reads it reads it (View::takes_input): made as first read, let go with it
  mut input_cell : @signals.Signal[Bool]?
  /// whether it can take the keyboard's focus, which of Enter (1) and Space (2) press it as it has it (View::focusable;
  /// none: it takes the focus all the same, pressed by no key), and its cells of whether it has it and it shows (View::focused, View::focus_shown): made as first read, let go
  /// with it
  mut focusable : Bool
  /// the pointer's shape over it, said (View::cursor; none: as it is shown without being told, Tree::cursor_of)
  mut cursor : Cursor?
  /// whether it is a ground, no control (View::as_ground): no room of its own to be pressed in, none it cuts
  mut as_ground : Bool
  /// what it is placed beside (View::beside: its anchor, the side, how along it), placed so as the tree is placed
  mut beside : Beside?
  /// the side it went on beside its anchor, as it was last placed there (none: not placed beside one yet)
  mut went : Side?
  /// where it was last placed beside its anchor (its place in what holds it, and the point it is drawn bigger or
  /// smaller about): where it stays once it is leaving or its anchor is drawn nowhere (View::beside)
  mut beside_last : (Double, Double, Double, Double)?
  /// optional slide interpolation `(x_from, y_from, w_to, h_to, sp)` for a menu sliding levels beside its anchor
  mut beside_slide : (() -> (Double, Double, Double, Double, Double)?)?
  /// whether it is hidden because it goes beside an anchor that has not been placeable yet (beside_last is None)
  mut beside_unplaced : Bool
  /// the point of its anchor the pointer was last at, in the anchor's own terms (View::beside's `at_pointer`)
  mut beside_point : (Double, Double)?
  /// the piece of its anchor it goes beside (View::beside's `piece`: asked as it is placed, given how big the anchor is
  /// laid out; none: all of it)
  mut beside_piece : ((Double, Double) -> (Double, Double, Double, Double)?)?
  /// whether Enter that nothing with the focus takes presses it, in its layer (View::default_press)
  mut default_press : Bool
  mut focus_keys : Int
  /// whether Tab stops on it as it takes the focus (View::focusable's `tab`)
  mut focus_tab : Bool
  /// whether Tab's stop on it is said by View::tab_stop (the last saying of it), not by View::focusable's `tab`
  mut tab_by_stop : Bool
  mut focused_cell : @signals.Signal[Bool]?
  /// whether it lays what it holds across, told as View::row changes it (View::in_row); made as first read
  mut row_cell : @signals.Signal[Bool]?
  /// whether how much of the room left it takes was ever said (View::grow): what View::by_room grows of its own
  /// (what it holds filling its box) left to that from then
  mut grow_said : Bool
  /// how big it was laid out, told once all of the layout is done (View::laid_size_told: none till then); made as
  /// first read
  mut size_cell : @signals.Signal[(Double, Double)?]?
  mut size_seen : Bool
  /// what it holds is found by a finger or the pointer within it alone (View::bounds_input)
  mut bounds_input : Bool
  /// tucked over the top of what scrolls it (Scroll::tucks): that node, and how far down its top what covers it reaches
  /// (a bar): what of it lies there is out of sight, found by no finger nor pointer
  mut tucked_under : (Int, () -> Double)?
  /// what it and what it holds are drawn clear of the fading and stretching of (View::drawn_clear_of)
  mut drawn_clear : NodeId?
  /// how far in from its right edge the pointer brings its bar out (View::bar_near; 0 none), and whether it does now
  mut bar_near : Double
  /// whether its bar is along its foot (View::bar_near's `across`: a row that scrolls sideways), not its right
  mut bar_across : Bool
  /// whether the pointer over it, or over what it holds that takes it not, is over it (View::points): pointed at,
  /// never pressed nor held
  mut points : Bool
  /// whether View::points was said of it at all: said false, it is pointed at as it takes a press only, read as
  /// pointed at or not (Node::points_alone)
  mut points_said : Bool
  /// whether it still takes presses and pointer hover when drawn completely unseen (composed opacity <= 0.001)
  mut takes_unseen : Bool
  /// whether its last `View::alpha` binding read the animation clock (mid-fade, not at rest)
  mut alpha_animating : Bool
  mut bar_near_cell : @signals.Signal[Bool]?
  /// whether it takes a finger or the pointer some way (pressed, held, hosting the old view, a top row, pointed at,
  /// taking holds over: Tree::inputs_own_said), and how many of what it holds, it with them, do: what finds what
  /// takes a point passes over what holds none (Tree::each_drawn_in_order's `inputs_only`)
  mut inputs_own : Bool
  mut inputs_in : Int
  /// what brings a part of what it holds into its sight (View::shows): given where that is in its own terms (its top,
  /// its foot), how far it moved what it holds to
  mut shows : ((Double, Double) -> Double)?
  /// whether what it brings into sight it brings across (View::shows' `across`): a row that scrolls sideways
  mut shows_across : Bool
  /// down a column, the room it shows what it holds in, as it is now (View::shows' `room`): how tall it is, and how
  /// much of that what lies over its top and its foot covers
  mut shows_room : (() -> (Double, Double, Double))?
  /// whether it takes over a hold that began on what it holds, moved so far from where it went down (View::claims)
  mut claims : ((Double, Double) -> Bool)?
  /// where a hold it takes over may have gone down, in its own terms (View::claims' `from`): none, anywhere
  mut claims_from : ((Double, Double) -> Bool)?
  /// how many times it was said to take over holds (View::claims): a hold asks it as it was said as it went down
  mut claims_said : Int
  /// a hold on it is one what holds it may take over as it moves (View::claims), the hold not its own yet: a gesture
  /// waiting on a tap, a hold of the finger or its own slop (View::gesture)
  mut yields : Bool
  /// a gesture that answers a hold alone (its moment, its slop: View::gesture): no target of a press or a drag of its
  /// own, held long the finger its (hold_in.mbt)
  mut hold_only : (Double, Double)?
  /// how far apart the lines of a row that wraps are laid out (View::wraps; None: as its gap says, or none wraps)
  mut line_gap : Double?
  /// what it says in place of its words, in order, where they have not the room on their line (View::shorter; none:
  /// none)
  mut shorter : Array[String]
  /// how much it gives way and how narrow it may be as said of it (View::shrink, View::min_width; None: not said, as
  /// what it is makes them: Tree::give_way_applied)
  mut shrink_said : Double?
  mut min_w_said : Double??
  /// how wide it may be at most as said of it (View::max_width; None: not said, as what it is makes it:
  /// Tree::capped_applied)
  mut max_w_said : Double??
  /// whether what is said of how narrow and how wide it may be is no more than the width what holds it gives it
  /// (View::min_width's and View::max_width's `within`)
  mut min_w_within : Bool
  mut max_w_within : Bool
  /// what it takes over holds for is scrolling what it holds (View::claims' `scrolls`)
  mut claims_scroll : Bool
  /// what holds the field whose choices it scrolls (View::claims' `for_in`): a finger scrolling it keeps that field's
  /// keyboard
  mut claims_for : NodeId?
  /// where it scrolls what it holds up and down (View::scrolls): the node holding that, whose height less its own is how
  /// far it can go (Scroll's room); -1 for one that does not
  mut scroll_held : Int
  /// the tree's count of changes as it or anything it holds last changed how it is drawn in its place (Tree::touched):
  /// what is drawn of all of it is what it was then, wherever it is moved
  mut drawn_rev : Int
  /// the tree's count of what is read out as it, or anything it holds, last changed in any way (`said`), in its words or what
  /// says itself in it (`words`), in what of it is read out in what holds it (`kids`: the nearest that is read out, or
  /// the root, marked), and as it changed itself (`own`; `state`: whether it takes presses, what it is said to be):
  /// what is read out of it gone through again only where these are past the last pass (Tree::said_pass)
  mut said_rev : Int
  mut words_rev : Int
  mut kids_rev : Int
  mut own_rev : Int
  mut state_rev : Int
  /// whether what it scrolls it scrolls across (View::scrolls with Scroll::across): which way Tree::scrolls_now asks
  /// whether it can go
  mut scroll_across : Bool
  /// how far it is drawn off where it is placed by how far a column scrolls it at a moment (a page's list's held, a
  /// bar's thumb: View::scrolls), read at that moment as it is drawn, found or read out, never followed: no place of it
  /// or of what it holds changes as the column scrolls, what it holds drawn as it was, moved (none: nothing)
  mut scroll_off : ((Double) -> (Double, Double))?
  /// where a page's list's held was drawn off by its column as it was last laid out and placed (Tree::scrolls_shown_at):
  /// what was placed under it stood there, whatever the column was told since (none: not laid out yet)
  mut scroll_shown : (Double, Double)?
  /// the node that scrolls it so (-1: none)
  mut scroll_by : Int
  /// whether it holds a page's list's rows (Scroll::list's, up and down): on a host that sets them on its pixels
  /// (Tree::set_rows_grid), each laid out as tall as whole pixels (@flex.Style's rows_grid) and all moved alike so the
  /// first one's top is on one, as an old view's list's are (ui's Ctx::row_slot, Ctx::rows_on_pixels)
  mut list_rows : Bool
  mut focus_shown_cell : @signals.Signal[Bool]?
  /// what a finger or the pointer held on it does as it goes (View::on_drag)
  mut on_drag : ((Drag) -> Unit)?
  /// how many fingers held on it at once it takes (View::on_drag's `fingers`): one more calls the hold off
  mut fingers : Int
  /// whether a drag anywhere on it is its own, whole (View::on_drag's `whole`): nothing drawn over it reached from round
  /// where it is drawn by a press on it (reach.mbt)
  mut drags_whole : Bool
  /// whether, held, it alone is pointed at (View::on_drag's `captures`: a slider's or a scrollbar's thumb, as a captured
  /// pointer's on the web): what the pointer passes over meanwhile is not (Tree::pointed_of)
  mut drag_captures : Bool
  /// which saying of its on_drag it is (each said anew, or let go, another): what was told by one is that one's alone
  mut drag_said : Int
  /// where in it a finger is taken at a moment (View::takes, View::hosted_takes; none: all of it)
  mut takes : Takes?
  /// what reads where it takes a finger (View::takes) for what asks, one for each size and moment asked of: each worked
  /// out again as what it read changes, following nothing once nothing follows it (let go as another is asked for), all
  /// let go as it is said anew or let go (Tree::takes_rects); what asks follows them, never what they read
  mut takes_units : Array[(@signals.Computed[Array[(Double, Double, Double, Double)]], Double, Double, Double)]
  /// told as where it takes a finger is said anew or it is let go: what asks follows it too
  mut takes_ver : @signals.Signal[Int]?
  /// what ends what its on_drag set going (a gesture's: its hold's moment, its dispatch), as it is said anew or let go
  mut drag_end : (() -> Unit)?
  /// a slot (show, pick, each): no box of its own, what it holds laid out as its holder's own
  mut slot : Bool
  /// a slot whose structure said `along_row`: what it makes or lets go along the row laying it out makes its way
  /// across (View::comes, Tree::makes_way)
  mut along_row : Bool
  /// as big as what holds it says, whatever it holds (View::lays_out_alone): what changes under it laid out again from
  /// it alone, nothing above it
  mut alone : Bool
  /// its boxes to be put again in order as the change being made ends (Tree::boxes_held, View::boxes_again)
  mut boxes_due : Bool
  /// a boundary's (View::boundary): told of a fault under it
  mut fault_to : ((String) -> Unit)?
  /// drawn by what hosts the tree (View::hosted)
  mut hosted : Bool
  /// what it says it is, read out (View::says); None nothing
  mut said : Said?
  /// what it and all it holds are kept from what is read out (View::hides)
  mut said_hidden : Bool
  /// it and all it holds not in use, behind what is (View::in_use): the keyboard's focus none of theirs
  mut behind : Bool
  /// ambient cycles under this node do not wake the host while it stays drawn (View::quiet_cycles)
  mut quiet_cycles : Bool
  /// it and all it holds move only for a cause said (@view.transition, View::transitions_only): what changes outside
  /// one is there at once
  mut transitions_only : Bool
  /// what it and all it holds are drawn in, as their bones (View::bones): 0 none
  mut bones : Int64
  /// drawn in its bones as one piece of its own box, nothing in it drawn (View::bone_whole)
  mut bone_whole : Bool
  /// its words cut short across where what holds it has not the room (View::cuts)
  mut cut : Bool
  /// its instance to be made again (its look changed); its place (and what it holds) to be worked out again
  mut look_due : Bool
  mut place_due : Bool
  /// where it is in what holds it (its layout's place and its own offset), how opaque of itself, how big: worked out
  /// once it is placed
  mut placed : Bool
  mut unwalked_from : Int
  /// left out of its row as it was last laid out (View::drops): laid out nowhere, what it holds with it; none of it drawn,
  /// pressed or read out
  mut out : Bool
  mut lx : Double
  mut ly : Double
  mut la : Double
  mut lw : Double
  mut lh : Double
  /// how big it is drawn, about which point of it (in points, where it is its own)
  mut ls : Double
  mut lpx : Double
  mut lpy : Double
  /// the box round what it and what it holds draw, where it is its own (View::scale's Drawn): worked out again once
  /// something of it changed (`drawn_stale`: what draws, where, how big), kept while nothing did
  mut drawn_box : (Double, Double, Double, Double)
  /// the side what does not fill across in it, else its widest words, say it is laid from, as that box was worked out
  /// (Pivot's DrawnSide: 0 neither, 1 its start, 2 its middle, 3 its end: Tree::drawn_box_of's `words`, Tree::drawn_side_of_box)
  mut drawn_words : Int
  mut drawn_stale : Bool
  /// whether it draws, and where it is drawn off (its offset and shift), as last told: what the box round what draws in
  /// each that holds it changes by (Tree::drawn_box_of), nothing else of it
  mut drew : Bool
  mut drawn_off : (Double, Double, Double, Double)
  /// what moves it off where it is laid out from how big it is laid out (View::moved_by), and how far that last
  /// came to (as it was placed, or as what it reads changed)
  /// what each glyph of its words is drawn by, as its state is said now (View::glyphs_by)
  mut glyphs_fn : ((GlyphAt) -> GlyphLook)?
  mut moved_by : ((Double, Double, Double) -> (Double, Double))?
  mut moved : (Double, Double)
  /// how it is drawn as what holds it in a block of a page's list said `flips` changes inside it, as that list's way
  /// goes (View::flip_in): how far down off where it is laid out (against what holds it), how much shorter its own
  /// ground is drawn, how big it is drawn from its top (1 whole), how opaque of that
  mut flip_in : (Double, Double, Double, Double)
  /// and across, as that way goes (where the block holding it is laid out as wide as it was: what changes in it moving
  /// along a row or growing across, a pill opened): how far across off where it is laid out (against what holds it), how
  /// much narrower its own ground is drawn; and its ground's corners as drawn on that way, none as said
  mut flip_across : (Double, Double)
  mut flip_round : (Double, Double, Double, Double)?
  /// a page's list's row: how far the last walk of the drawn put it to be on the host's grid (Tree::each_drawn_in_order),
  /// taken back from what in it is drawn grown from its top on a way (flip_in's), which is on no grid
  mut grid_put : Double
  /// a page's list's row on its way within a pixel of where it rests, drawn there (its list's, `flips`): how far off it
  /// its way has it, kept for what in it grows from its top on the same way (grid_put)
  mut near_rest : Double
  /// when that move is over at the size it is laid out, where it holds what is leaving that holds it till then
  /// (View::moved_by's `holds_leaving`)
  mut moved_holds : ((Double, Double) -> Double)?
  /// when that move is over at a size (View::moved_by's `ends`), for View::moved_end
  mut moved_ends : ((Double, Double) -> Double)?
  /// what it draws, as last made
  mut content : Content?
  /// leaving (View::going): since when it goes as from its start (-1: not leaving), how long all of it takes; coming
  /// back (shown again as it left): since when, from how far gone (-1: not coming back); what reads how far it is gone
  /// told as either starts or ends
  mut left_at : Double
  mut span : Double
  mut back_at : Double
  mut back_from : Double
  mut going : @signals.Signal[Int]?
  /// making its way in or out of its column (View::comes: laid out as the clock goes, cut at its edges), told to what
  /// lays it out so as that starts or ends; when it is there called off; what it and what it holds bind woken, where
  /// they rest as it leaves so (none: none)
  mut coming : Bool
  mut come_said : @signals.Signal[Int]?
  mut come_off : () -> Unit
  mut come_wake : (() -> Unit)?
  mut before_let_go : (() -> Unit)?
  /// whether it is said to cut what it draws at its edges (View::clips), as it is cut too while it makes its way
  mut clips_said : Bool
  /// where it says it cuts (clips_said), only its top and its foot, open across (View::clips' `down`)
  mut clips_down : Bool
  /// on its way whole (a page's list's key said `comes_whole`, View::scrolls_window): not cut to its room as it makes
  /// its way, nor what it holds; cut as what holds it cuts it
  mut come_uncut : Bool
  /// on its way down its column, cut at its animated foot alone and open across and above its top (View::resizes'
  /// `open_top`: a quote room whose ✕ hangs above its top edge)
  mut come_open_top : Bool
  // (on a way its list's page said of its key, View::scrolls_window `comes_way`: a flight in to it goes with it,
  // shared.mbt's Tree::rides_said_way; let go with the way)
  mut list_key_way : Bool
  /// it, and what it holds, take no press (View::presses)
  mut inert : Bool
  /// it is a modal layer while this holds (View::modal): what it does not hold takes no input
  mut modal : Bool
  /// as a modal layer, a back gesture under way as it comes over what holds it goes on to that (View::held_back_goes_on)
  mut back_goes_on : Bool
  /// as a modal layer, what is typed still the field of an old view under it that has the focus as it comes over it
  /// (View::leaves_typing)
  mut leaves_typing : Bool
  /// it, and what it holds, are over all else of the window while this holds (View::over_all)
  mut over_all : Bool
  /// drawn, with what it holds, over the scrim of a modal layer of the old frame's up (View::over_scrim)
  mut over_scrim : Bool
  /// its ground a modal layer's scrim: what of the tree is drawn over a scrim drawn over it, under what it holds
  /// (View::scrim_under)
  mut scrim : Bool
  /// where it is in the window's stack of layers, the old frame's among them (View::stacked); -1 none
  mut stack : Int
  /// where in the source it was made and its properties said, where the tree keeps that (Tree::new's `sources`;
  /// None: it does not)
  mut source : Source?
  /// the id it is one thing by with another, and how it flies from that one (View::shared: shared.mbt); none, not
  mut share : String?
  mut share_flight : Flight?
  /// how a flight between it and the end of its id that stays goes (View::shared's `route`)
  mut share_route : FlightRoute?
  /// how it flies in from what is none of the tree's (View::flies_in), apart from how it flies with another of its id
  /// (View::shared): a thumbnail sent from here flies in from the composer on the send's way, and later its picture's
  /// viewer back into it on its own
  mut in_flight : Flight?
  /// the end of a flight that stays where it is (View::shared's `stays`: a thumbnail), drawn nowhere while one of its
  /// id that moves lives
  mut share_stays : Bool
  /// one that moves that flies only from or to one of its id that stays (View::shared's `with_stays`)
  mut share_with_stays : Bool
  /// what is told as a flight between it and the end of its id that stays sets out (View::shared's `told`)
  mut share_told : ((Double, Double, (Double) -> Double) -> Unit)?
  /// a mark over what holds it (View::flight_mark): on that one's flight's way, carried at its own size by its nearest
  /// corner, gone as the way is halfway from the end it lies at
  mut flight_mark : Bool
  /// what flies between two places both within it is drawn within it as it goes (View::flights_within)
  mut flights_within : Bool
  /// on a flight's way, drawn over the rest of its layer where the flight has it (shared.mbt); none, where it is
  mut lift : Lift?
}

///|
/// The nodes made once of a window, its clock and what it did.
pub struct Tree {
  /// the moment what is drawn is drawn at (a frame's, to be shown then), a signal a look follows (Tree::drawn_at); the
  /// logic follows no clock (its moment `logic`, what is due on its timeline said once: Tree::advance)
  clock : @signals.Signal[Double]
  /// the moment the last frame is drawn at (Tree::at), where the clock stands but while it is set to a change's
  /// moment and back (Tree::measured_now, a settling): what makes its way follows this one alone (View::comes)
  mut frame_ms : Double
  /// the same moment, for what draws a wait by it (a cycle: View::cycle): what never ends, read apart from what moves
  beat : @signals.Signal[Double]
  /// the same moment on the resident clock's steps (resident_step_ms): for an endless decoration drawn by it
  /// (View::cycle_resident), told only as a step is passed
  resident : @signals.Signal[Double]
  /// the nodes that read it (View::cycle_resident), each with its making and the step it last read: one reading it now
  /// has read the step it is on (each reading it is worked out again as it passes a step); its steps woken for only
  /// while one such is drawn within the visible window and clip bounds
  resident_readers : Map[Int, (Int, Double)]
  /// its keymap, the contexts and actions its nodes say, and a sequence of keys under way (keymap.mbt)
  keyed : KeyBook
  /// told each time what the root holds is put at another place in the window's stack of layers (View::stacked,
  /// View::over_all): what orders things by those places as it is built (an old frame's layers opened in its nodes:
  /// Tree::places_read) built again
  places : @signals.Signal[Int]
  /// the time now, as a change is told (the host's: an event's moment, before a frame takes it); none: the clock's
  time : (() -> Double)?
  /// the moment the change a queued binding works out was told, while it is (-1: none)
  mut cause_at : Double
  /// how words are measured: (words, how they are set, width offered, the size of words they are at: their node's,
  /// Tree::words_scale_at) -> (width, height)
  measure : (String, WordsLook, Double, Double) -> (Double, Double)
  /// and words in pieces set their own way (View::words_runs): (the pieces, how the words are set, width offered, the
  /// size of words)
  measure_runs : (Array[@text.Run], WordsLook, RunsLook, Double, Double) -> (Double, Double)
  /// how wide words too wide for a width on one line are drawn where they say shorter ways (View::shorter): the first of
  /// those that fits, else the last cut with an ellipsis, as the host lays them out (at the size of words given last)
  measure_shorter : (String, Array[String], WordsLook, Double, Double) -> Double
  /// and words not wrapped that keep their line breaks (View::words_breaks), as `measure` and `measure_runs` take
  /// theirs (the same two where none is given)
  measure_kept : (String, WordsLook, Double, Double) -> (Double, Double)
  measure_runs_kept : (Array[@text.Run], WordsLook, RunsLook, Double, Double) -> (Double, Double)
  /// how narrow words in pieces may be laid out wrapped (the widest of what lies between two places a line may break:
  /// a browser's min-content), at a size of words: what a table's columns are sized by (View::tracks)
  measure_runs_least : (Array[@text.Run], WordsLook, RunsLook, Double) -> Double
  /// `words_tabular` override of the node currently being measured (Tree::measuring_tabular)
  mut measuring_tabular : Bool?
  /// estimated horizontal origin (points) of the node currently being measured (Tree::measuring_origin_x)
  mut measuring_origin_x : Double
  /// whether `measuring_origin_x` is a real estimated node origin (false outside `View::words` measure callbacks)
  mut measuring_origin_known : Bool
  /// whether each node keeps where in the source it was made and its properties said (source.mbt): a Tester's tree
  sources : Bool
  mut nodes : Array[Node]
  mut free : Array[Int]
  /// what a frame is to do: the nodes whose look changed, those whose place changed; whether any is to be laid out,
  /// whether the order is to be made again; whether any of it is (what hosts it told as it first is)
  looks_due : Array[Int]
  places_due : Array[Int]
  /// whether any pending entry in `places_due` can move hit bounds (Offset/Shift/MovedBy/Scale/etc., not Alpha/Turn)
  mut hits_place_due : Bool
  /// what is due at a moment of its own, in the order told (Tree::advance): a node leaving or coming back ending, a
  /// step of what goes by steps (View::steps); and how many were ever told (each one's place among those due together)
  timeline : Array[Due]
  mut told : Int
  /// the moment the last of what is said `later` came due (View::at_moment's, View::holds_for's end): what only the
  /// clock brought while it is seen, no cause's (Tree::clock_brought)
  mut clock_came_at : Double
  /// the nodes whose move holds what is leaving that holds them till it is over (View::moved_by's `holds_leaving`)
  leave_holders : Array[NodeId]
  /// what a show set making or closing its way down a column at the moment of the change being made (View::arrives,
  /// View::goes): one coming where another goes in the same column at the same moment is in its place (View::swapped)
  priv swaps : Array[Swap]
  /// what comes or goes down a column at one moment, with what was on its way there then: one way for all of it
  /// (flex's ComeGroup), and the nodes in it (Tree::come_group_join), by the column
  priv come_groups : Map[Int, (@flex.ComeGroup, Array[View])]
  /// the held columns of the page's lists, each with whether its blocks' insides make their way in the list's one way
  /// (View::scrolls_window, not said at once) and what in its blocks was set coming or going since: what is on its way
  /// in them as the list's group is said (Tree::come_group_settle), and how long what a press there set off goes
  /// (press_stays.mbt), none of their subtrees walked
  priv list_inner : Map[Int, (Bool, Array[View])]
  /// the places of picks said to leave (pick_leave.mbt) whose way, said in the change being made, may wait for what
  /// fades over them, each with the moment it waits till: left out of their column's one way of that moment
  /// (Tree::come_group_settle) where it goes to a smaller place from rest; noted only till the pick's change is made
  priv pick_waits : Map[Int, Double]
  // (a list key's way its page said (View::scrolls_window `comes_way`), by its node, till the each sets it off in the same
  // change (View::comes); and those set off so, till their group is said (Tree::come_group_settle): its way the group's)
  priv come_ways_said : Map[Int, (Double, (Double) -> Double)]
  priv come_ways_lead : Map[Int, (Double, (Double) -> Double)]
  // (the keys of a page's list coming by data in the change committed now, by their rows' nodes: what that list does
  // as one of them is found carried by a flight in from outside the tree (View::flies_in), given the flight's way)
  priv carried_rows : Map[Int, ((Double, (Double) -> Double)) -> Unit]
  // (the same for a page's list said `flips`, by its blocks' slots while they are: told whichever change it is, the
  // list taking it only for a key come by its change)
  priv flip_rows : Map[Int, ((Double, (Double) -> Double)) -> Unit]
  // (and how far the list's way has gone where each such block is drawn, 0 to 1, read by the clock where it is drawn
  // (`View::drawn_while`): what a pick leaving in the block is held by, pick_leave.mbt's head)
  priv flip_gone : Map[Int, (View) -> Double]
  // (the page's lists said `flips`, by their nodes: told as what one of their blocks holds comes or goes, at its cause)
  priv flip_lists : Map[Int, (Int) -> Unit]
  /// the places of the page's lists' feet (View::scrolls_window's `foot`, pinned on the list's own node, not under
  /// its held column), each with the held column whose one way what comes or goes or resizes in it goes in
  /// (Tree::come_group_join), where the list's blocks' insides join it
  priv list_feet : Map[Int, Int]
  /// each page's list's blocks drawn over the rest of its list (its keys under them, its pinned foot) while they make
  /// their way whole (View::scrolls_window's `comes_whole`), every one on its way, by the list's node:
  /// Tree::raised_blocks, the paint's alone
  priv list_raised : Map[Int, Array[NodeId]]
  /// how many builds of the old views hosted in the tree have begun and how many are done (Tree::old_views_building,
  /// old_views_built), and what waits for the next done (a page's list's set-out from what its foot gave back, where an
  /// old view in that foot lays its height only as it is built: View::scrolls_window)
  mut old_builds_begun : Int
  mut old_builds : Int
  priv old_built_waits : Array[(Bool) -> Unit]
  /// the nodes whose ground is drawn by how tall another shows (View::shown_by), each with that one and how; and for
  /// each so followed, those that follow it: placed again as it is laid out on its way
  priv shown_bys : Map[Int, (NodeId, (Double) -> GroundShape)]
  priv shown_followers : Map[Int, Array[Int]]
  /// for each node whose boxes are followed so, the nodes whose ground is drawn by where those boxes are drawn
  /// (View::ground_by_placed): drawn again as any of them is placed or drawn off anew
  priv placed_followers : Map[Int, Array[Int]]
  /// what is due being done (Tree::advance)
  mut advancing : Bool
  /// where its logic stands: what is due by then done (Tree::advance), what is said from then on said as of then at the
  /// earliest
  mut logic : Double
  /// the bindings whose reads changed, to run as the frame begins (Tree::queued)
  bindings_due : Array[Bound]
  /// work queued while draining structure/flush to run right after `bindings_due` finishes draining (each_kept.mbt)
  after_bindings : Array[() -> Unit]
  /// how deep the passes given to the bindings a layout told are, one inside another (Tree::laid_out: at most
  /// `told_passes_most`)
  mut told_passes : Int
  /// how deep nested `Tree::laid_out` calls currently are (0 outside `Tree::laid_out`)
  mut laid_depth : Int
  /// how many post-layout re-entry passes (`outs_told`, `sizes_told`, `laid_waits`, `shown_now`, `holds_now`) have run
  /// during the current outermost `Tree::laid_out` call (at most `laid_passes_most`)
  mut laid_passes : Int
  /// where the tree keeps sources (a Tester's): each layout pass since the log was last taken, what ran it again inside
  /// another (`again_names`' index; -1 none: a pass of its own), the node whose layout was first marked for it and the
  /// node whose binding was first due in it (-1: none), for what says a frame's passes by their causes (passes.mbt)
  pass_log : Array[PassSaid]
  /// what the next pass is run again inside another for (`again_names`' index, -1 none), and the node whose layout was
  /// first marked since the last pass (-1 none): kept only where the tree keeps sources
  mut pass_again : Int
  mut layout_first : Int
  /// what laid it out outside any pass (`pass_vias`' index: a frame, an input brought to its moment, where things are
  /// as of now, settled after a change, what is under the pointer): kept only where the tree keeps sources
  mut pass_via : Int
  /// the passes run in the events taken whole since they were last asked (Tree::event_said's, outside any other), all
  /// of them and the most one of them ran (Tree::event_passes_taken)
  mut event_passes : Int
  mut event_passes_most : Int
  /// how deep in events taken whole it is (Tree::event_said's, outside any other), and, where the tree keeps sources,
  /// the passes run outside them by the moment each was laid out as of, since they were last asked
  /// (Tree::moment_passes_taken)
  mut in_events : Int
  /// what the changes of the moment its logic is at owe of what is under the pointer, owed (Tree::withins_settled)
  mut withins_owed : Bool
  /// whether an immediate layout inside advance_loop restored the drawn clock and deferred withins_restored until it ends
  mut withins_restore_due : Bool
  moment_passes : Array[(Double, Int)]
  /// how many runs through `bindings_due` are under way (Tree::laid_out, Tree::measured_now): while one is, a room's
  /// layout come of a binding it ran leaves the queue as it stands (Tree::room_bindings_run)
  mut draining : Int
  /// how many bindings it holds, while they live (let go as each stops)
  mut bindings : Int
  /// those marked as what they read changed, since they last ran: what is asked at once (View::laid_size,
  /// Tree::bring_to) pulls those whose reads changed by then, told or not (Tree::pull)
  pulls_marked : Array[Bound]
  mut layout_due : Bool
  mut order_due : Bool
  /// where what is held changed since the order was last worked out (Tree::order_marked_in): the order made again from
  /// what holds each there, the rest of it as it was; none, or `order_whole`, all of it (Tree::order_again)
  order_in : Array[Int]
  /// what the checks of what is kept against what is worked out whole (kept_checks.mbt) last saw of the work: the
  /// order made again, the structure changed (as the boxes', the order's and the inputs' looks each last saw it), what
  /// takes input told; and how many looks in a row found the order still due, and what takes input
  mut kept_seen : (Int, Int, Int, Int, Int)
  mut kept_waits : Int
  mut kept_inputs_waits : Int
  /// nodes made since the order was last worked out to be put in it by their own runs (Tree::order_put_in), each with
  /// what lays it out; and those let go to be taken out of it so, each with its making and what held it
  /// (Tree::order_taken_out): the rest of the order as it was, where nothing else changed in it (Tree::order_spliced)
  order_ins : Array[(Int, Int)]
  order_outs : Array[(Int, Int, Int)]
  /// the nodes being let go as they let go of what they hold (View::let_go): one held by them goes out of the order with
  /// them; anything else let go meanwhile (what one's scope owned, in another layer: a tip, View::lives_with) by itself
  letting : Array[Int]
  mut order_whole : Bool
  mut due : Bool
  /// the host is being told that a frame is due (Tree::marked)
  mut telling_due : Bool
  /// the host took a frame while being told (Tree::frame)
  mut due_frame_taken : Bool
  mut last_w : Double
  mut last_h : Double
  /// the window's size, as its frames give it: what is laid out by it (which frame a window's width calls for) follows it
  room_w : @signals.Signal[Double]
  room_h : @signals.Signal[Double]
  /// how far in from the window's top, right, foot and left the system's bars reach (Tree::clear_of): what goes beside
  /// another (View::beside) and what is laid out over the window (View::clear) keeps clear of it
  clear : @signals.Signal[(Double, Double, Double, Double)]
  /// a box of the window's own over all else of it (x, y, w, h: its own buttons, Tree::keeps_away): what goes beside
  /// another (View::beside) goes round it rather than under it
  mut away : (Double, Double, Double, Double)?
  /// reactive signal mirroring `away` for layout bindings that depend on window-keys geometry (`Tree::kept_away_now`)
  away_sig : @signals.Signal[(Double, Double, Double, Double)?]
  /// the node owning the `away` overlay subtree (Tree::keeps_away `owner`), excluded from overlap audits
  mut away_owner : NodeId?
  /// whether `away` occupies a dedicated top band across the whole window (Small layout)
  mut away_band : Bool
  /// Each window press, with its number and window coordinates (Tree::went_down).
  pressed_anywhere : @signals.Signal[(Int, Double, Double)]
  /// Whether a finger or a button is down anywhere in the window now (Tree::went_down, Tree::went_up).
  held_anywhere : @signals.Signal[Bool]
  /// how many taps there have been anywhere in the window, as the host tells each (Tree::tapped): what a tap anywhere
  /// lets go of follows it
  tapped_anywhere : @signals.Signal[Int]
  /// how many times its words were measured anew for all of them (Tree::words_again: the system's size of words)
  words_redone : @signals.Signal[Int]
  /// per-slot revision counters for surgical preview-face invalidation (Tree::words_again_for_face), without bumping global words_redone
  face_redone : FixedArray[@signals.Signal[Int]]
  /// how many times what its rows left out changed, as it was laid out (View::left_out)
  outs_said : @signals.Signal[Int]
  /// what its rows left out changed in this layout, to be told as it is done
  mut outs_changed : Bool
  /// the nodes whose size is followed (View::laid_size_told), told as all of the layout is done
  sized : Array[Int]
  /// whether a size followed may have come out otherwise since they were last told: something laid out or placed, one
  /// asked anew (Tree::sizes_told; nothing looked at where nothing was)
  mut sizes_due : Bool
  /// what is to be brought into sight once laid out (Tree::show_in_sight): a node, and where in it (its own terms, asked
  /// then; none: all of it)
  shows_due : Array[(NodeId, () -> (Double, Double)?, (() -> Bool)?)]
  /// what each column (its node) keeps in sight for the focus as its room changes (Tree::holds_now), since it brought
  /// it into sight for the focus
  focus_holds : Map[Int, (NodeId, () -> (Double, Double)?, () -> Bool, Ref[(Double, Double, Double)])]
  /// the nodes left out in this layout or back in, as it is done: what those left out held, their focus and their back
  /// let go of; whether what each holds takes input told anew
  outs_gone : Array[Int]
  /// the nodes drawn, in the order they are drawn (no slot), and where in it what holds each is (-1: the window)
  order : Array[Int]
  order_holder : Array[Int]
  /// where in the order what each holds ends (the next not in it): a node left out passed over whole
  order_end : Array[Int]
  /// by each node's index, where it is in the order as that was last worked out (-1: not in it): what holds what
  /// read there (Tree::holds_drawn_in)
  order_of : Array[Int]
  /// by each node's index, the node of the root's it is in as the order was last worked out (Tree::top_of's; -2: not
  /// known then): read while the order is not due again
  tops : Array[Int]
  /// by each node's index, which making of it the order last put in it (its `gen` then): what of the order is kept as it
  /// was, a run of it moved whole, is that node's, not one made at its index since (Tree::order_from)
  order_gen : Array[Int]
  /// by each node's index, where it was in the run of the order being made again (Tree::order_from), and whether
  /// something it holds changed in what it holds since (`order_stamp` as of the last change worked out: Tree::order_again).
  /// Note: `Tree::order_holders` also borrows `order_changed` with a temporary `order_stamp` increment to memoize
  /// ancestor walks; `Tree::order_again` always increments `order_stamp` again before populating `order_changed` for
  /// `ordered_keeping`, so do not read `order_changed` between `order_holders` and `order_again`'s next stamp bump.
  priv order_was : Array[Int]
  priv order_changed : Array[Int]
  priv mut order_stamp : Int
  /// a run of the order made again aside before it is put in its place (Tree::order_from), kept for the next
  priv order_new : Array[Int]
  priv order_new_holder : Array[Int]
  priv order_new_end : Array[Int]
  /// what each walk of the scene keeps as it goes, kept for the next (Tree::each_drawn_in_order), and how many walk now
  priv mut walks : Array[Walk]
  priv mut walking : Int
  /// how many times the order or a node's content changed; and how many times the order changed or a node came to
  /// draw something of its own or nothing (its content's `draws_any`, what a walk's `drawing` reads of the tree), and,
  /// as a walk last worked them out, the next in the order that draws from each on (Walk's `next_drawn`): kept with
  /// the count it was for and the walker's own (`drawing_rev`), not worked out again while neither changed
  priv mut draws_rev : Int
  priv mut draws_any_rev : Int
  priv mut drawn_next : FixedArray[Int]
  priv mut drawn_next_for : (Int, Int, Int)
  /// the way up from a node to the root's, in the order, kept for the next (Tree::drawn_one: worked out top down)
  priv drawn_path : Array[Int]
  /// the node hosting the old view, if any (View::hosted)
  mut hosting : Int
  /// where in the window's stack of layers the topmost modal layer of what hosts it is (an old frame's: Tree::hold_under;
  /// -1 in none of it, over only what is in none), -2 none: what of it is not over that takes no input; as told each
  /// frame (what is told to follow it), and as it is as asked (`held_under_of`: Tree::held_under_by)
  mut held_under : Int
  mut held_under_of : (() -> Int)?
  /// the nodes said to be modal layers (View::modal, on), living: which is topmost asked of where each is among what
  /// holds it (Tree::modal_top)
  modals : Array[Int]
  /// the living nodes that take back (View::takes_back, View::follows_back): which takes it asked of those alone
  /// (Tree::back_taker), no walk of the tree
  backs : Array[Int]
  /// the living nodes that take forward (View::takes_forward, View::follows_forward): which takes it asked of those
  /// alone (Tree::forward_taker), no walk of the tree
  forwards : Array[Int]
  /// how deep in a change being committed (Tree::at_cause, an event) it is now, and whether what a modal layer said is to
  /// be told as all of it is committed (Tree::modals_told): what a change does in between (a row put after the rest,
  /// then put in its place) never seen half done
  mut committing : Int
  // what is to be done once the event being taken is committed whole (Tree::after_event), in order
  afters : Array[() -> Unit]
  mut modals_due : Bool
  /// the node a finger is held on (View::on_drag), from its down till it is let go, called off or the node goes
  mut held : NodeId?
  mut drag_destination : NodeId?
  /// whether a gesture's finger let go was its tap (View::gesture: not moved past its slop, not held, not called off),
  /// as the event being taken told it: the host's, to tell the window's taps by (Tree::tapped)
  mut gesture_tapped : Bool
  /// each finger holding what is held, by its own id: where it went across and down by its own events' times (Drag's
  /// `vx`, `vy`)
  held_tracks : Map[Int, (Tracker, Tracker)]
  /// a finger held on a node a still hold of which is what lies under it's (View::holds_through): what lies there, as it
  /// was found as the finger went down, its hold's moment set going
  mut through : Through?
  /// the node a finger is held on whose still hold is what lies under it's (View::gesture's `through`), as the finger
  /// went down on it: what a host's own hold on words under it asks (Tree::hold_goes_through)
  mut through_cover : NodeId?
  /// a hold waited for on a gesture that answers a hold alone, the finger another's till then (hold_in.mbt), and how
  /// its moment is called off
  mut hold_in : HoldIn?
  mut hold_in_off : () -> Unit
  /// what hosts the tree told of a hold handed to what it hosts (Tree::on_through), and asked whether what it hosts
  /// takes a press at a point (Tree::hosts_at)
  mut on_through : (Target, Double, Double, Double, Handed) -> Unit
  mut hosts_at : (NodeId, Double, Double) -> Int?
  /// what the host says takes a finger at a point instead of what the tree found there (Tree::on_target), given what
  /// takes it there in the order they are drawn
  mut retarget : (Target, Array[Target], Double, Double) -> Target
  /// what hosts the tree is told as a column it holds glides on by itself, let go (Tree::on_glides): which column and
  /// when its glide ends as it is asked (none: at rest); and as that column is let go
  mut glides : (Int, () -> Double?) -> Unit
  mut glides_gone : (Int) -> Unit
  /// what hosts the tree is told as a node says something of it moves (View::said_moving): its key, what it is, and
  /// when it is at rest as of a moment (Tree::on_moves)
  mut moves : (String, String, (Double) -> Double) -> Unit
  /// told as a column moves what it scrolls by its offset alone (Node's scroll_off: a page's list, its bar's thumb),
  /// which column: nothing placed or drawn anew for it, what hosts it moves what it drew (Tree::on_offset)
  mut offset_moved : (NodeId) -> Unit
  /// how a page's list moves where it is drawn, and how many pixels a point is there (Tree::lists_feel)
  mut list_feel : () -> (ListFeel, Double)
  /// whether the pointer now drags what scrolls up or down as a finger does (Tree::pointer_drags_scroll)
  mut drags_scroll : () -> Bool
  /// whether motion is reduced where what hosts the tree draws it (Tree::reduces_motion): what comes or goes there at
  /// once (View::comes)
  mut motion_reduced : () -> Bool
  /// how far across each way the room a press has is at least where what hosts the tree draws it (Tree::press_least):
  /// what is drawn smaller is reached from round it (reach.mbt)
  mut press_least : () -> Double
  /// how soon (ms) and how near (points) a press let go after one of the same node's is its second, by the hand as it
  /// is now (Tree::twice_within); and the last press let go that may be a first: its node, moment and place in the
  /// window's terms (twice.mbt)
  mut twice_feel : () -> (Double, Double)
  mut last_press : (NodeId, Double, Double, Double)?
  /// what its host tells its nodes of where they are drawn (env.mbt: Tree::drawn_by)
  env : Env
  /// what waits on all of it laid out as it is next, whatever came out otherwise (Tree::once_laid_out)
  laid_waits : Array[() -> Unit]
  /// the node a finger or the pointer is held on, and the one the pointer is over (of those that take a press): each
  /// node's own cell told as it comes or goes (View::pressed, View::pointed)
  mut pressing : NodeId?
  mut pointed : NodeId?
  /// every node read as pointed at and pressed (Tree::lit_all), for what measures what the hand changes, at the moment
  /// of the frame before it (ui's hand_moves.mbt): not the hand's, nothing of it changed
  mut lit_every : Bool
  // where the pointer is in the window, as it is said (Tree::point_at; (-1, -1) none): what goes beside it is placed
  // by (View::beside's `at_pointer`)
  mut pointer_xy : (Double, Double)
  /// whether an old view's list is under the pointer as a column's key comes, the focus in none of the tree's: the key
  /// that list's, as ever (Tree::on_old_scroll, scroll_keys.mbt)
  mut old_scroll_here : () -> Bool
  /// where the pointer, a mouse's or a finger's, last was (Tree::key_point_is; (-1, -1) none): where a column's key
  /// goes where nothing is hovered (a finger's), scroll_keys.mbt
  mut key_point : (Double, Double)
  /// whether the old view hosted in a node has something of its own at a point of the window (ui's old_wheel_there):
  /// one with nothing there passed, to what is under it, as a wheel passes it (scroll_keys.mbt)
  mut old_there : (NodeId, Double, Double) -> Bool
  /// what the pointer is over of what says it is pointed at alone (View::points), where that is over all that takes
  /// it there (Tree::points_over)
  mut points_hover : NodeId?
  /// what scrolls in each node that does (View::scrolls), by the node: what it holds finds it (View::scroll_holding)
  scrolls_at : Map[Int, Scroll]
  /// a page's list's blocks put by and taken for another key (View::scrolls_window's `reused`), by the block's node:
  /// what its parts keep of each key (reused_state.mbt)
  priv reused_slots : Map[Int, ReusedSlot]
  /// the columns that scroll whose bars come out where the pointer is along their edge (View::bar_near), and which
  /// the pointer is along now (told as withins are: Tree::bars_near_told)
  bar_cols : Array[(Int, Int)]
  /// what follows whether what is drawn is drawn at or past a moment (View::drawn_past): its node, the moment, and
  /// what is told as that comes to be so or not
  drawn_marks : Array[(NodeId, Double, @signals.Signal[Bool])]
  /// a column's bar said anew to come out or not (View::bar_near): which the pointer is along to be told anew
  mut bars_due : Bool
  /// the node with the keyboard's focus, and whether it shows (it came by the keyboard): its cells told as it comes or
  /// goes (View::focused); what hosts the tree told as it is let go of at a cause (the node let go, leaving, taking
  /// no press, under a modal layer: Tree::on_focus_lost)
  /// the node a back gesture is held by, as it said it then (Tree::back_step): from its start till it is let go,
  /// called off or the node goes
  mut backing : (NodeId, Int)?
  /// the node a forward gesture is held by, as it said it then (Tree::forward_step): from its start till it is let go,
  /// called off or the node goes
  mut forwarding : (NodeId, Int)?
  mut focused : NodeId?
  mut focus_visible : Bool
  /// the page's list (View::scrolls_window) one of whose rows holds the node with the focus (none: in no row, a list's
  /// head or foot being in none), found as the focus is set (Tree::focus_set), and how many times the focus has come
  /// into a row so: what a list's fill holds what shows by while it is noted, a list with none noted paying a comparison
  /// (Tree::row_focus_holds)
  mut focus_row_list : NodeId?
  mut focus_row_n : Int
  /// the node that had the focus as it was laid out nowhere (and whether it showed), given it back as it is laid out again
  /// where nothing has taken it meanwhile (Tree::outs_told), as an old view's focus waits for its node
  mut focus_parked : (NodeId, Bool)?
  mut on_focus_lost : (NodeId) -> Unit
  /// what hosts it told as what its rows left out is told (Tree::outs_told), within that change: what of its own it
  /// keeps the focus in (an old view's field) let go of and given back as the tree's own is (Tree::on_outs)
  mut on_outs : () -> Unit
  /// what hosts it gives a node of its asking for the focus (Tree::on_focus_asked: its own focus moved there, told
  /// back), none where nothing hosts it (View::ask_focus: the tree's alone)
  mut on_focus_asked : ((NodeId, Bool) -> Unit)?
  /// the layers that give the focus as they open (View::focus_opens) opened and gone since what a modal layer said was
  /// last told (Tree::modals_now), each with the node it gives it to; and what hosts the tree is told of them
  /// (Tree::on_layers_focus)
  focus_opened : Array[(NodeId, NodeId?)]
  focus_gone : Array[NodeId]
  /// the layers that give the focus to the first of what they hold that takes it as they open (View::focus_opens_first)
  focus_firsts : Set[NodeId]
  /// of those, the ones that give it only to the first of them that says what `takes` holds (View::focus_opens_first's
  /// `takes`)
  focus_first_takes : Map[NodeId, (Said) -> Bool]
  /// what opened the layers in a node (View::opened_by), by that node: what they give the focus back to as they go
  layer_openers : Map[NodeId, Opener]
  mut on_layers_focus : (Array[NodeId], Array[(NodeId, NodeId?)]) -> Unit
  /// what follows what is under the pointer, while it is over the window (Tree::point_at)
  mut point_stop : (() -> Unit)?
  /// let go (Tree::dispose): what is made for it after stops at once
  mut gone : Bool
  /// the nodes said to go beside another (View::beside), as said (each let go is passed over, and dropped as placed)
  besides_at : Array[Int]
  /// Floating margin items grouped by the view that owns the column.
  priv margin_items : Map[NodeId, MarginItem]
  /// how wide each of them that is as wide as its anchor was made, by its index (View::beside's `Anchor`:
  /// Tree::beside_widened): the layout's own, never read by a binding; only those so in it
  beside_widths : Map[Int, Double]
  /// the nodes whose being under the pointer is read (View::pointer_within: their cells), each as it was made (its
  /// index and generation), told again as the pointer moves and as what is placed changes
  withins_at : Array[(Int, Int)]
  /// whether a frame's laying out is telling what is under the pointer (Tree::laid_out): what it lays out then not again
  mut withins_passing : Bool
  /// the pointer observations left by an oscillating layout; tried again once they change
  priv mut pointer_still : PointerStill?
  priv mut pointer_again : Bool
  /// the current pass telling pointer observations, for bindings it marks
  priv mut pointer_pass : Int
  /// the nodes whose taking input is read (View::takes_input), as first read
  inputs_at : Array[Int]
  /// what is to be told whether each node in it takes input as the change is committed (Tree::inputs_told): the nodes
  /// what changed is in, each with all it holds (`inputs_whole`: all of the tree's, a modal layer said, a layer's place
  /// in the stack or another's modal layer changed)
  inputs_in : Array[Int]
  mut inputs_whole : Bool
  /// which following of the point is the one now (Tree::follow_point): each said, and each let go, another
  mut point_said : Int
  /// how many times what a point would hit may have changed (a layout, a place, the order, a node made or let go, what
  /// takes presses or holds a layer): what is pointed at worked out again only past one (Tree::hits_said)
  mut hits : Int
  /// the clock being set (Tree::clock_to, a frame's beat): what it tells is told by the clock, not by a change
  mut ticking : Bool
  /// a frame's (or an input's) laying out and placing under way (Tree::laid_out): what that tells (sizes laid out, what
  /// is in view) is the frame's, as the clock's is, not a change
  mut laying : Bool
  /// bindings running now, one inside another (Tree::queued's run)
  mut binding_running : Int
  /// the binding running now was told by the clock (Bound's `by_clock`)
  mut bound_by_clock : Bool
  /// what a point hits changed in a change, or a way that may have moved something under it ended, and at which
  /// moment, not yet told to what follows the hand (Tree::on_hand); and that being told now
  mut hand_owed : Bool
  mut hand_owed_at : Double
  /// the page's lists telling handlers what they have in sight (ListPlace::on_sight), by the list's node, each there
  /// only once one is told it (none listening: nothing of it worked out or owed); owed to be told at the moments the hand is (list_sight.mbt): at the change of an input
  /// or of data as it is told whole, at a way's end, the window given another size, its first layout
  sight_tellers : Map[Int, () -> Unit]
  mut sight_owed : Bool
  mut sight_owed_at : Double
  mut sights_telling : Bool
  mut handing : Bool
  mut hand_at : Double
  /// the moments a way that may move something ends, each told once (Tree::hand_at_end)
  hand_ends : Set[Double]
  /// the latest of those moments done: an end at it or before is past, told already (a binding read again on the
  /// timeline's way, before its logic stands there, said it again: a loop at that moment)
  mut hand_ends_done : Double
  /// the binding running now sets how something looks alone (Prop::moves_hits not): a way it reads as it goes says no
  /// end of the hand's (View::hand_at_end)
  mut looks_reading : Bool
  mut hand : (Double) -> Unit
  /// how many of its nodes are drawn in their bones themselves (Node's `bones` not 0): none, and no node is in them,
  /// nothing walked to its root to learn it (Tree::bones_of_at)
  mut bones_set : Int
  /// how many nodes are said not in use (View::in_use): none, that not asked of what holds a node
  mut behind_set : Int
  /// how many nodes are said to move only in a transition (View::transitions_only): none, none walked to learn it
  mut transitions_only_set : Int
  /// whether the currently evaluating binding read the animation clock (drawn_while / drawn_at / drawn_said)
  mut clock_read_now : Bool
  /// how many nodes are said pressed by Enter that nothing with the focus takes (View::default_press): none, none looked for
  mut defaults_set : Int
  /// the width each node that says it lays what it holds out at (View::lays_anew), by node: what a Tester's steadiness
  /// judges take a step of as that node's own, in the frame it steps
  laid_said : Map[Int, Double]
  /// what says each node that shakes across (View::shakes_while) shakes at a moment, by node: where a Tester's
  /// steadiness judges take its left edge as that way's while it goes
  shakes_said : Map[Int, (Double) -> Bool]
  /// the fingers down on it (each by its id: Drag's `finger`), in the order they went down
  downs : Array[Int]
  /// what the last frame changed: the nodes whose content it made again, those placed or faded otherwise
  changed : Array[NodeId]
  composed : Array[NodeId]
  /// whether what a node that scrolls holds was moved from where it was placed since this was last taken
  /// (Tree::take_scrolled)
  mut scrolled_now : Bool
  /// the nodes that scroll whose held moved since Tree::take_scrolled was last asked
  scrolled_ats : Array[NodeId]
  /// the count of changes to how its nodes are drawn, each node's drawn_rev one of them (Tree::touched)
  mut drawn_revs : Int
  /// the count of changes to where any of its nodes is drawn as the walk works it out but by the clock (placed, sized,
  /// left out, drawn off, on a flight's way or off it, the order, the pixels a point): Tree::places_rev
  priv mut places_rev : Int
  /// the count of changes to what is read out (each node's said_rev and the rest one of them: Tree::said_marked), the last
  /// pass's (Tree::said_pass), the modal layers it went through as (Tree::said_pass), and what it reads out again each
  /// pass: what names itself or holds by what hosts an old view (by index, its making), what moves as it scrolls
  mut said_revs : Int
  mut said_seen : Int
  mut said_modal : (Int, Int, Int, Int)
  said_again : Map[Int, Int]
  said_helds : Map[Int, Int]
  /// the nodes let go since the host last took them (Tree::take_removed): what it keeps for them to let go too
  removed : Array[NodeId]
  /// the nodes whose content was made again since the host last took them (Tree::take_changed), and whether anything
  /// drawn changed since the last frame
  pending : Array[NodeId]
  mut drawn_due : Bool
  /// how many ask for where things stand as each change comes, before it is taken (View::laid_before_causes): what is
  /// laid out otherwise by a change before it laid out and placed as that one comes, whether a frame came or not
  mut before_causes : Int
  /// how many @motion.moves_for owners are awake (View::laid_before_moves): eager when transitions_only_set == 0,
  /// deferred until frame or @view.transition entry otherwise
  mut moves_causes : Int
  /// latest change moment deferred by lazy moves_for settlement (-1.0: none pending)
  mut unsettled_at : Double
  /// latest change moment whose `settle_now` was skipped by a mid-batch (`more=true`) event (-1.0: none pending)
  mut batch_owed_at : Double
  /// whether no new non-standing/non-laying mutations have dirtied the tree since mark_unsettled
  mut unsettled_clean : Bool
  /// true while Tree::brought is laying out deferred lazy moves_for changes so derived bindings stay answered
  mut settling_unsettled : Bool
  /// true when a whole-tree @view.answering change (within is None) dirtied structure or bindings and awaits immediate layout settlement
  mut answer_unsettled : Bool
  /// evicted EachKept node slots (at, gen) retired immediately and awaiting slot recycling on next idle frame or dispose
  mut parked_garbage : Array[(Int, Int)]
  /// how many of its nodes alive have a modal layer's scrim for a ground (View::scrim_under)
  mut scrims : Int
  /// laying out where things stand before a change (Tree::stand_before_cause): not again inside it
  mut standing : Bool
  /// a move of a system's batch of a finger's samples after its first being taken (Tree::moves_unlaid): found as the
  /// batch's first found things, nothing laid out for it (Tree::drag_at)
  mut moves_unlaid : Bool
  /// asked to be laid out and placed once the change under way is told whole (Tree::settle_after_change)
  mut settle_asked : Bool
  mut settle_at : Double
  /// what the layout last came to where it was laid out to be read (Tree::measured_now) and not yet placed by: its
  /// compute's number (-1: none): placed by that once a frame or a change's end places things, nothing laid out anew
  mut measured_gen : Int
  /// the first compute laid out to be read since things were last placed (-1: none): what a later layout places by too
  mut walk_from : Int
  /// Whether a layout of all of it is under way as of the logic's moment (Tree::measured_now): what is made in it and
  /// reads how big it is laid out reads that layout as it stands, none begun inside it
  mut measuring : Bool
  /// the node whose property's binding is being worked out now (-1: none): what reads the time in it is said
  /// (Tree::clock_read_in_binding)
  mut binding_reading : Int
  /// what lays out alone (View::lays_out_alone) with something under it to be laid out again, nothing above it: laid
  /// out from it as the rest is (Tree::alone_laid_out)
  alone_due : Array[Int]
  priv mut alone_at : Int
  /// those laid out so and not yet placed by, each with its compute's number
  alone_laid : Array[(Int, Int)]
  /// what is asked of one laid out alone once it is (View::scrolls_window's slots: whether what it shows came out
  /// another height, the column marked laid out again then, before the layout of all of it), by its index
  alone_asks : Map[Int, () -> Bool]
  /// a page's list's rows known by their keys (View::scrolls_window), by the index of the row's slot and of the block
  /// made in it (each marked each_row): whose list, the number its key has there (given as it is first asked, kept while
  /// the list lives; read as the key is read, so that what reads it reads it again as a block is taken for another key),
  /// and where it is among them now (View::row_place, View::row_order)
  rows_named : Map[Int, (NodeId, () -> Int, () -> Int)]
  /// a page's list's lookup from a row's stable number (View::row_place) to its current order among the list's keys
  /// (Tree::row_order_of), by the list's node index and generation, let go with the list
  rows_order_by_number : Map[Int, (Int, (Int) -> Int?)]
  /// when each way carrying a node and what it holds is over (View::shift's `ends`, View::carries_until), by the node,
  /// with the making it was said of: kept here, not on each node (a few say one), let go of with its node (View::owns)
  carried : Map[Int, (Int, () -> Double)]
  /// the edge round a node's words (View::words_edge: how far out, its colour), by the node, with the making it was
  /// said of: kept here, not on each node (a few marks' words say one), let go of with its node (View::owns)
  words_edges : Map[Int, (Int, (Double, Int64))]
  /// a page's list's scroll by the node it scrolls in (View::scrolls): how far it was put for what came out another
  /// height over what shows, as what is drawn is held steady (Tree::scroll_corrected)
  lists_scrolled : Map[Int, Scroll]
  /// a page's list by its node (View::scrolls_window), what a test reads of it and asks of it (Tree::lists_seen)
  priv lists_asked : Map[Int, ListAsked]
  /// the node whose room is being told as it is laid out (View::by_room: -1, none), and how many of what it holds were
  /// marked laid out again meanwhile (Tree::room_marked_at)
  mut rooming : Int
  mut room_marks : Int
  /// what was marked outside a room as it was told (Tree::room_marked_at), marked once all of it is laid out
  room_spill : Array[Int]
  /// how many device pixels a point what hosts it draws at (0: none said): what is drawn off where it is laid out drawn
  /// off by whole pixels (View::drawn_off), as an old view's look is
  mut pixel_grid : Double
  /// the nodes held at a top while what scrolls them moves (View::sticky), by index: their making and how far under
  /// the top of what scrolls them (only those said Some: none, nothing looked at); and how far past its own foot what
  /// holds one may push it to (a page's list's first slice of a key held for its later ones: sticky_foot_extra)
  stickies : Map[Int, (Int, Double)]
  sticky_extra : Map[Int, (Int, Double)]
  priv section_stickies : Map[Int, Int]
  priv section_slots : Map[Int, (Int, Int, Int)]
  priv section_lists : Map[Int, SectionListHooks]
  priv section_defer : Array[Int]
  priv mut deferring_sections : Int
  priv said_sticky_dy : Map[Int, Double]
  /// the nodes what they hold is revealed by in the paint (View::spatial_reveal), by index: their making and how it is
  reveals : Map[Int, (Int, SpatialReveal)]
  /// how many device pixels a point a page's list's rows are set on (0: anywhere): its host's, where it sets them so, as
  /// it does an old view's (Tree::set_rows_grid)
  mut rows_grid : Double
  /// the nodes holding such a list's rows (Node's list_rows), let go or not
  rows_lists : Array[Int]
  /// the thumbs of its columns' bars (View::scroll_bar), by their places: what a node over one yields to (ui's
  /// yield_thumbs, Tree::thumb_at)
  thumbs : Map[Int, NodeId]
  /// rows_grid, followed (Tree::rows_slot)
  rows_grid_said : @signals.Signal[Double]
  work : Work
  /// how many properties were said on its nodes so far (View::bind): a structure's box that had none said on it as it
  /// was made, and made no box in it, made nothing (Tree::made_none)
  mut said_count : Int
  /// who times its work by part (Tree::timed_by): the clock (below 0 while nobody listens) and who is told each part
  /// and its ms; none, nothing timed
  mut timed : (() -> Double, (String, Double) -> Unit)?
  /// the structures' changes being done now, one inside another: the outermost alone timed (Tree::structured)
  mut structuring : Int
  /// how deep in timed binding drains (`Tree::pull`, `Tree::settle_bindings_at`, `Tree::laid_out_inner`): outermost timed
  mut bindings_timing : Int
  /// how long the words measured took since that was last told (Tree::laid_out), ms on that clock
  mut measured_ms : Double
  /// how deep in a change that makes or moves many nodes at once (Tree::holding_boxes): while above 0, a holder whose
  /// boxes changed is only marked (Node's boxes_due, in boxes_held_at), its boxes put again once as the change ends
  mut boxes_held : Int
  boxes_held_at : Array[Int]
  /// boxes put in or taken out one at a time in the change being made (Tree::box_put_in, box_taken_out): past a few,
  /// its holders put again whole as it ends instead, as many made at once are
  mut boxes_one_by_one : Int
  /// told as there is first something for a frame to do: what hosts it asks for a frame
  mut on_due : () -> Unit
  /// told as a node's pointer's shape is said anew (View::cursor): what hosts it shows the pointer's shape again, no frame
  /// asked for it (nothing is drawn for a shape)
  mut on_cursor : () -> Unit
  /// whether what is pressed shows the hand as the pointer is over it, not the arrow (Tree::hand_over_presses)
  hands : @signals.Signal[Bool]
  /// what hosts the tree told as what may take input changes (a modal layer said on, what is drawn over what, a node
  /// let go, leaving, said to take no press): what it holds of its own, an old view's press, to ask whether that may
  /// still take input (Tree::takes_presses)
  mut on_modals : () -> Unit
  /// how many living nodes have each id (View::shared), all of them; what was let go of and made with one in the change
  /// being committed, paired as it is committed whole (Tree::pairs_now: asked, `pairs_asked`); the flights under way;
  /// whether what flies is being put in the order over the rest of its layer (Tree::ordered_lifted): shared.mbt
  priv shared_live : Map[String, Int]
  priv mut shared_n : Int
  /// of those, how many with each id move (none said to stay: View::shared's `stays`), and those that stay, by id
  priv shared_moving : Map[String, Int]
  priv shared_stays : Map[String, Array[Int]]
  priv departures : Array[Departure]
  priv arrivals : Array[NodeId]
  /// those made in that change that fly in from what is none of the tree (View::flies_in), each with where from
  priv incoming : Array[Incoming]
  priv mut pairs_asked : Bool
  /// the pictures asked for in a change or a frame's layout (View::image_ask), each by the node that asked: asked of
  /// what hosts the tree as that ends, where that node still stands (Tree::change_ended, Tree::brought)
  priv images_wanted : Array[(NodeId, String, Double)]
  priv flights : Array[Flying]
  /// the ways set out as the tree is told (View::comes, a fade a structure's leaving gives), each where what goes was made: kept only where the tree keeps sources (a Tester's), for what it
  /// reads of them (Tree::ways_set_out)
  priv ways_set : Array[WaySet]
  /// what an answer changed at once (answer_marked.mbt), each node and when: the frame that shows it reads them
  /// (Tree::answered_between)
  priv answer_marks : Array[(Int, Double)]
  /// whether the binding running now was marked by what an answer wrote (Bound's `answered`)
  priv mut binding_answered : Bool
  priv mut lifting : Bool
  /// how many times its nodes' flex places were worked out (a layout of all of it, one laid out to be read, one laid
  /// out alone, one beside another): what Tree::laid_origin sums changes only with one of them
  priv mut laids : Int
  /// what Tree::laid_held_hosted last worked out, and what it was worked out of (draws_rev, places_rev, how long the
  /// order was, laids); and how many times it walked the tree to work it out (Tree::held_walked)
  priv mut held_kept : Array[(Drawn, Int, Bool)]
  priv mut held_kept_for : (Int, Int, Int, Int)
  priv mut held_walked : Int
}

///|
/// A property's binding as it stands (Tree::queued): queued for a frame, marked as what it read changed, live, and what
/// runs it.
struct Bound {
  /// the node it binds a property of (-1: none said)
  at : Int
  /// whether what this binding sets can move hit bounds (Prop::moves_hits)
  moves_hits : Bool
  /// whether what this binding sets can flip `draws_of(n)` and stale an ancestor `pivot.drawn()` (Prop::may_draw)
  may_draw : Bool
  /// the last pointer pass that marked this binding
  mut pointer_pass : Int
  mut queued : Bool
  mut marked : Bool
  mut live : Bool
  /// when what it read was told changed (-1: not since it ran)
  mut told_at : Double
  /// whether the clock told it (a way followed as it goes), a frame's laying out or the hand worked out anew (what the
  /// pointer is over lights), not a change: what it does is no cause of the hand's (Tree::hits_bump)
  mut by_clock : Bool
  /// whether what it read was written as an answer was told (answering.mbt): what it sets then is the answer's, done at
  /// once (answer_marked.mbt)
  mut answered : Bool
  /// the transitions told as what it reads was marked (transition.mbt), done in them as it next runs; let go of as its
  /// read comes out the same (Tree::pull)
  mut moved : Array[Int]?
  /// what follows what it read (none once let go)
  mut watch : @signals.Watch?
  mut run : () -> Unit
}

///|
/// What a slot of the tree's queues of bindings past their end holds once they are emptied (Array::release_unused):
/// none. An array emptied keeps what its slots held, counted as held, till they are written again (native's counting,
/// moonbitlang/core's Array::clear): each would keep the binding, its run and all it holds (a page let go, its
/// source, its drafts) till as many are queued again.
let bound_gone : Bound = {
  at: -1,
  moves_hits: false,
  may_draw: false,
  pointer_pass: -1,
  queued: false,
  marked: false,
  live: false,
  told_at: -1.0,
  by_clock: false,
  answered: false,
  moved: None,
  watch: None,
  run: fn() {  },
}

///|
/// The same for its queues of what to run (Tree's `after_bindings`, `laid_waits`, `afters`, `old_built_waits`).
let run_gone : () -> Unit = fn() {  }

///|
/// Placeholders for `Node.props` and `Node.drops` exact-range slot release.
let prop_gone : (Int, () -> Unit) = (-1, run_gone)

///|
/// Clear `arr` after overwriting only its active `[0, len)` slots with `prop_gone`, maintaining the invariant that no
/// slot past `len` retains a closure while avoiding O(capacity) `release_unused` sweeps on high-water arrays.
fn clear_props(arr : Array[(Int, () -> Unit)]) -> Unit {
  let n = arr.length()
  for i = 0; i < n; i = i + 1 {
    arr.unsafe_set(i, prop_gone)
  }
  arr.clear()
}

///|
/// Remove index `idx` from `arr`, shifting `[idx + 1, len)` down and overwriting the vacated tail slot with `prop_gone`.
fn remove_prop(arr : Array[(Int, () -> Unit)], idx : Int) -> Unit {
  let last = arr.length() - 1
  for i = idx; i < last; i = i + 1 {
    arr.unsafe_set(i, arr.unsafe_get(i + 1))
  }
  arr.unsafe_set(last, prop_gone)
  arr.unsafe_pop() |> ignore
}

///|
fn clear_runs(arr : Array[() -> Unit]) -> Unit {
  let n = arr.length()
  for i = 0; i < n; i = i + 1 {
    arr.unsafe_set(i, run_gone)
  }
  arr.clear()
}

///|
fn truncate_runs(arr : Array[() -> Unit], to : Int) -> Unit {
  let n = arr.length()
  for i = to; i < n; i = i + 1 {
    arr.unsafe_set(i, run_gone)
  }
  arr.truncate(to)
}

///|
fn remove_run(arr : Array[() -> Unit], idx : Int) -> () -> Unit {
  let out = arr.unsafe_get(idx)
  let last = arr.length() - 1
  for i = idx; i < last; i = i + 1 {
    arr.unsafe_set(i, arr.unsafe_get(i + 1))
  }
  arr.unsafe_set(last, run_gone)
  arr.unsafe_pop() |> ignore
  out
}

///|
fn clear_bounds(arr : Array[Bound]) -> Unit {
  let n = arr.length()
  for i = 0; i < n; i = i + 1 {
    arr.unsafe_set(i, bound_gone)
  }
  arr.clear()
}

///|
/// Compact `arr` in place to entries with `b.live && b.marked`, overwriting only vacated `[w, len)` slots with `bound_gone`.
fn compact_live_marked_bounds(arr : Array[Bound]) -> Unit {
  let n = arr.length()
  if n == 0 {
    return
  }
  let mut w = 0
  for i = 0; i < n; i = i + 1 {
    let b = arr.unsafe_get(i)
    if b.live && b.marked {
      if w != i {
        arr.unsafe_set(w, b)
      }
      w = w + 1
    }
  }
  if w < n {
    for i = w; i < n; i = i + 1 {
      arr.unsafe_set(i, bound_gone)
    }
    arr.truncate(w)
  }
}

///|
/// Shared immutable default values for `Node` / `Look` initialization and reset (avoiding per-node heap allocs).
let zero_pair_i : (Int, Int) = (0, 0)

///|
let zero_pair_d : (Double, Double) = (0.0, 0.0)

///|
let zero_edge : (Double, Int64) = (0.0, 0L)

///|
let zero_ring : (Double, Double, Int64) = (0.0, 0.0, 0L)

///|
let zero_quad_d : (Double, Double, Double, Double) = (0.0, 0.0, 0.0, 0.0)

///|
let default_flip_in : (Double, Double, Double, Double) = (0.0, 0.0, 1.0, 1.0)

///|
let default_pivot : Pivot = At(0.5, 0.5)

///|
let default_content_lens : @paint.ContentLens = @paint.ContentLens::none()

///|
/// Shared immutable empty arrays for `Node` / `Look` fields that are only ever replaced, never mutated in place.
let empty_strings : Array[String] = []

///|
let empty_runs : Array[@text.Run] = []

///|
let empty_runs_marks : Array[RunsMark] = []

///|
let empty_rects : Array[@paint.Rect] = []

///|
let empty_shapes : Array[@paint.Shape] = []

///|
let empty_lines : Array[@paint.Line] = []

///|
/// Active `View::owning` stack for lazy `@signals` scope materialization (cleared to `None` before pop so no `Tree` is retained).
// kept across runs: stack always emptied on exit from `View::owning` / `View::owning_make`, `Tree` slot cleared before pop
let owner_trees : Array[Tree?] = []

///|
// kept across runs: primitive stack always emptied on exit from `View::owning` / `View::owning_make`
let owner_ats : Array[Int] = []

///|
// kept across runs: primitive stack always emptied on exit from `View::owning` / `View::owning_make`
let owner_gens : Array[Int] = []

///|
/// Materialize `Node.owner` on first demand for the active `View::owning` frame at `idx` (top-level fn, zero captures).
fn materialize_view_owner(idx : Int) -> @signals.ReactiveNode? {
  match owner_trees[idx] {
    Some(t) => {
      let at = owner_ats[idx]
      let gen = owner_gens[idx]
      let n = t.nodes[at]
      if !n.live || n.gen != gen {
        return None
      }
      match n.owner {
        Some(o) => Some(o)
        None => {
          let o = @signals.scope_new()
          n.owner = Some(o)
          Some(o)
        }
      }
    }
    None => None
  }
}

///|
/// Primitive scratch stacks for `View::let_go` / `View::retire_parked` child teardown (reentrant via saved base index).
// kept across runs: primitive stack always truncated back to base on exit
let let_go_kids_at : Array[Int] = []

///|
// kept across runs: primitive stack always truncated back to base on exit
let let_go_kids_gen : Array[Int] = []

///|
/// Scratch stack for draining `Node.props` and `Node.drops` callbacks without per-node array allocation.
// kept across runs: truncated back to base with `truncate_runs` (vacated slots cleared to `run_gone`) on exit
let stop_scratch : Array[() -> Unit] = []

///|
let waits_gone : (Bool) -> Unit = fn(_) {  }

///|
/// The same for the timeline (Tree::advance): one due of no node.
let due_gone : Due = Leaves({ at: -1, gen: -1 }, -1)

///|
/// A handle on a node made once: the tree, its index, its making there.
pub struct View {
  tree : Tree
  at : Int
  gen : Int
}

///|
/// A tree whose root `make` makes (as the root's own: its bindings, its nodes), its words measured by `measure` (in
/// pieces set their own way: `measure_runs`; how narrow they may wrap: `measure_runs_least`; said a shorter way where too
/// wide: `measure_shorter`), each told the size
/// of words of the node whose words they are (View::words_scale's), keeping where in the source each node was made
/// where `sources` (source.mbt).
pub fn Tree::new(
  make : (View) -> Unit,
  measure? : (String, WordsLook, Double, Double) -> (Double, Double) = words_measure,
  measure_runs? : (Array[@text.Run], WordsLook, RunsLook, Double, Double) -> (Double, Double) = runs_measure,
  measure_shorter? : (String, Array[String], WordsLook, Double, Double) -> Double,
  measure_kept? : (String, WordsLook, Double, Double) -> (Double, Double),
  measure_runs_kept? : (Array[@text.Run], WordsLook, RunsLook, Double, Double) -> (Double, Double),
  measure_runs_least? : (Array[@text.Run], WordsLook, RunsLook, Double) -> Double = runs_least_measure,
  time? : () -> Double,
  sources? : Bool = false,
) -> Tree {
  // (nothing a tree made before left waiting for its moment's last change: Tree::moment_waits_run)
  tree_moment_waits.clear()
  // (the moment it is made, taken once: its logic and what it draws start there, and what it is made with is of then)
  let start = match time {
    Some(f) => f()
    None => 0.0
  }
  let t : Tree = {
    clock: @signals.signal(start, same=fn(a, b) { a == b }),
    frame_ms: start,
    beat: @signals.signal(start, same=fn(a, b) { a == b }),
    resident: @signals.signal(resident_of(start), same=fn(a, b) { a == b }),
    resident_readers: {},
    keyed: KeyBook::new(),
    places: @signals.signal(0),
    room_w: @signals.signal(0.0, same=fn(a, b) { a == b }),
    room_h: @signals.signal(0.0, same=fn(a, b) { a == b }),
    clear: @signals.signal((0.0, 0.0, 0.0, 0.0), same=fn(a, b) { a == b }),
    away: None,
    away_sig: @signals.signal(None, same=fn(a, b) { a == b }),
    away_owner: None,
    away_band: false,
    pressed_anywhere: @signals.signal((0, -1.0, -1.0), same=fn(a, b) { a == b }),
    held_anywhere: @signals.signal(false, same=fn(a, b) { a == b }),
    tapped_anywhere: @signals.signal(0, same=fn(a, b) { a == b }),
    words_redone: @signals.signal(0, same=fn(a, b) { a == b }),
    face_redone: FixedArray::makei(32, fn(_) { @signals.signal(0, same=fn(a, b) { a == b }) }),
    outs_said: @signals.signal(0, same=fn(a, b) { a == b }),
    outs_changed: false,
    sizes_due: false,
    sized: [],
    shows_due: [],
    focus_holds: Map([]),
    outs_gone: [],
    time,
    cause_at: -1.0,
    measure,
    measure_runs,
    measure_shorter: match measure_shorter {
      Some(f) => f
      None => fn(words, shorter, look, room, scale) { shorter_w_by(measure, words, shorter, look, room, scale) }
    },
    measure_kept: measure_kept.unwrap_or(measure),
    measure_runs_kept: measure_runs_kept.unwrap_or(measure_runs),
    measure_runs_least,
    measuring_tabular: None,
    measuring_origin_x: 0.0,
    measuring_origin_known: false,
    sources,
    nodes: [],
    free: [],
    looks_due: [],
    places_due: [],
    hits_place_due: false,
    bindings_due: [],
    after_bindings: [],
    told_passes: 0,
    laid_depth: 0,
    laid_passes: 0,
    pass_log: [],
    pass_again: -1,
    layout_first: -1,
    pass_via: -1,
    event_passes: 0,
    event_passes_most: 0,
    in_events: 0,
    withins_owed: false,
    withins_restore_due: false,
    moment_passes: [],
    draining: 0,
    bindings: 0,
    pulls_marked: [],
    timeline: [],
    leave_holders: [],
    swaps: [],
    come_groups: {},
    list_inner: {},
    pick_waits: {},
    come_ways_said: {},
    come_ways_lead: {},
    carried_rows: {},
    flip_rows: {},
    flip_gone: {},
    flip_lists: {},
    list_feet: {},
    list_raised: {},
    old_builds_begun: 0,
    old_builds: 0,
    old_built_waits: [],
    shown_bys: {},
    shown_followers: {},
    placed_followers: {},
    told: 0,
    clock_came_at: -1.0e9,
    advancing: false,
    logic: start,
    layout_due: true,
    order_due: true,
    order_in: [],
    kept_seen: (0, 0, 0, 0, 0),
    kept_waits: 0,
    kept_inputs_waits: 0,
    order_ins: [],
    order_outs: [],
    letting: [],
    order_whole: true,
    due: true,
    telling_due: false,
    due_frame_taken: false,
    last_w: -1.0,
    last_h: -1.0,
    order: [],
    order_holder: [],
    order_end: [],
    order_of: [],
    tops: [],
    order_gen: [],
    order_was: [],
    order_changed: [],
    order_stamp: 0,
    order_new: [],
    order_new_holder: [],
    order_new_end: [],
    walks: [],
    walking: 0,
    draws_rev: 0,
    draws_any_rev: 0,
    drawn_next: FixedArray::make(0, 0),
    drawn_next_for: (-1, -1, -1),
    drawn_path: [],
    hosting: -1,
    held_under: -2,
    held_under_of: None,
    modals: [],
    backs: [],
    forwards: [],
    committing: 0,
    afters: [],
    modals_due: false,
    held: None,
    drag_destination: None,
    gesture_tapped: false,
    held_tracks: {},
    through: None,
    through_cover: None,
    hold_in: None,
    hold_in_off: fn() {  },
    on_through: fn(_, _, _, _, _) {  },
    hosts_at: fn(_, _, _) { None },
    retarget: fn(t, _, _, _) { t },
    glides: fn(_, _) {  },
    glides_gone: fn(_) {  },
    moves: fn(_, _, _) {  },
    offset_moved: fn(_) {  },
    list_feel: fn() { (Desktop, 1.0) },
    drags_scroll: fn() { true },
    motion_reduced: fn() { false },
    press_least: fn() { 0.0 },
    twice_feel: fn() { (double_press_ms, double_press_slop) },
    last_press: None,
    env: Env::new(),
    laid_waits: [],
    pressing: None,
    pointed: None,
    lit_every: false,
    pointer_xy: (-1.0, -1.0),
    old_scroll_here: fn() { false },
    key_point: (-1.0, -1.0),
    old_there: fn(_, _, _) { true },
    points_hover: None,
    scrolls_at: {},
    reused_slots: {},
    bar_cols: [],
    drawn_marks: [],
    bars_due: false,
    backing: None,
    forwarding: None,
    focused: None,
    focus_row_list: None,
    focus_row_n: 0,
    focus_parked: None,
    focus_visible: false,
    on_focus_lost: fn(_) {  },
    on_outs: fn() {  },
    on_focus_asked: None,
    focus_opened: [],
    focus_gone: [],
    focus_firsts: Set([]),
    focus_first_takes: {},
    layer_openers: {},
    on_layers_focus: fn(_, _) {  },
    point_stop: None,
    gone: false,
    besides_at: [],
    margin_items: {},
    beside_widths: {},
    withins_at: [],
    withins_passing: false,
    pointer_still: None,
    pointer_again: false,
    pointer_pass: 0,
    inputs_at: [],
    inputs_in: [],
    inputs_whole: false,
    point_said: 0,
    hits: 0,
    ticking: false,
    laying: false,
    binding_running: 0,
    bound_by_clock: false,
    hand_owed: false,
    hand_owed_at: -1.0,
    sight_tellers: {},
    sight_owed: true,
    sight_owed_at: -1.0,
    sights_telling: false,
    handing: false,
    hand_at: -1.0,
    hand_ends: Set([]),
    hand_ends_done: -1.0,
    looks_reading: false,
    hand: fn(_) {  },
    bones_set: 0,
    behind_set: 0,
    transitions_only_set: 0,
    clock_read_now: false,
    defaults_set: 0,
    laid_said: Map([]),
    shakes_said: Map([]),
    downs: [],
    changed: [],
    composed: [],
    scrolled_now: false,
    scrolled_ats: [],
    drawn_revs: 1,
    places_rev: 0,
    said_revs: 1,
    said_seen: 0,
    said_modal: (-3, -3, -3, -3),
    said_again: {},
    said_helds: {},
    removed: [],
    pending: [],
    drawn_due: false,
    before_causes: 0,
    moves_causes: 0,
    unsettled_at: -1.0,
    batch_owed_at: -1.0,
    unsettled_clean: false,
    settling_unsettled: false,
    answer_unsettled: false,
    parked_garbage: [],
    scrims: 0,
    standing: false,
    moves_unlaid: false,
    settle_asked: false,
    settle_at: 0.0,
    measured_gen: -1,
    walk_from: -1,
    measuring: false,
    binding_reading: -1,
    alone_due: [],
    alone_at: 0,
    alone_laid: [],
    alone_asks: {},
    rows_named: {},
    rows_order_by_number: {},
    carried: {},
    words_edges: {},
    lists_scrolled: {},
    lists_asked: {},
    rooming: -1,
    room_marks: 0,
    room_spill: [],
    pixel_grid: 0.0,
    stickies: Map([]),
    sticky_extra: Map([]),
    section_stickies: Map([]),
    section_slots: Map([]),
    section_lists: Map([]),
    section_defer: [],
    deferring_sections: -1,
    said_sticky_dy: Map([]),
    reveals: Map([]),
    rows_grid: 0.0,
    rows_lists: [],
    thumbs: {},
    rows_grid_said: @signals.signal(0.0),
    on_due: fn() {  },
    on_cursor: fn() {  },
    hands: @signals.signal(true),
    on_modals: fn() {  },
    shared_live: {},
    shared_n: 0,
    shared_moving: {},
    shared_stays: {},
    departures: [],
    arrivals: [],
    incoming: [],
    pairs_asked: false,
    images_wanted: [],
    flights: [],
    ways_set: [],
    answer_marks: [],
    binding_answered: false,
    lifting: false,
    laids: 0,
    held_kept: [],
    held_kept_for: (-1, -1, -1, -1),
    held_walked: 0,
    boxes_held: 0,
    boxes_held_at: [],
    boxes_one_by_one: 0,
    timed: None,
    structuring: 0,
    bindings_timing: 0,
    measured_ms: 0.0,
    said_count: 0,
    work: {
      besides: 0,
      made: 0,
      let_go: 0,
      bound: 0,
      same: 0,
      computes: 0,
      laid: 0,
      visited: 0,
      measured: 0,
      instances: 0,
      composed: 0,
      changes: 0,
      orders: 0,
      boxes_walked: 0,
      structure: 0,
      pulled: 0,
      drawn_boxes: 0,
      settles: 0,
      found_walked: 0,
      near_kept: 0,
      inputs_walked: 0,
      order_copied: 0,
      passes: 0,
      again: FixedArray::make(8, 0),
      bindings_run: 0,
    },
  }
  // (the clock held while it is read, as a core's topic is: what reads it at rest (put by, View::park; rested in place,
  // View::rests) lets go of it, so the tree is not moving for a way nothing draws, and reads it anew as it wakes,
  // where the clock has it then: @signals.rest)
  t.clock.on_unwatched(fn() {  })
  let root = t.made(-1)
  if t.sources {
    root.owning(fn() { root.make_with_effect_diagnostics(make) })
  } else {
    root.owning(fn() { make(root) })
  }
  t
}

///|
/// Words measured as a test's are: 7 a character, 18 a line, wrapped to the width offered, whatever the size of words.
pub fn words_measure(words : String, _look : WordsLook, width : Double, _scale : Double) -> (Double, Double) {
  let full = words.length().to_double() * 7.0
  if full <= 0.0 {
    return (0.0, 0.0)
  }
  let w = if width > 0.0 && width < full { width } else { full }
  let lines = if w > 0.0 { (full / w).ceil() } else { 1.0 }
  (w, lines * 18.0)
}

///|
/// A node made in `parent` (-1: the root), its scope its own (made with nothing reading: owned by nothing else),
/// made at `loc` in the source (kept where the tree keeps that: source.mbt), its words at the size they are said where
/// `words_as_said` (what it is made in's, or its own: View::box).
fn Tree::made(self : Tree, parent : Int, words_as_said? : Bool = false, loc? : SourceLoc) -> View {
  self.work.made = self.work.made + 1
  self.hits_bump()
  let at = match self.free.pop() {
    Some(i) => {
      self.perf_slot_recycled(i)
      let n = self.nodes[i]
      n.gen = n.gen + 1
      n.live = true
      n.flex.reset()
      n.look.ground = 0L
      n.look.ground_over = 0L
      n.look.ink = 0L
      n.look.words = ""
      n.look.words_drawn = None
      // (each array it holds empty made anew only where it is not: never changed in place, only set again)
      if n.shorter.length() > 0 {
        n.shorter = empty_strings
      }
      n.shrink_said = None
      n.min_w_said = None
      n.max_w_said = None
      n.min_w_within = false
      n.max_w_within = false
      if n.look.runs.length() > 0 {
        n.look.runs = empty_runs
      }
      n.look.runs_look = runs_plain
      n.look.runs_pressed = -1
      n.look.runs_picked = zero_pair_i
      if n.look.runs_marks.length() > 0 {
        n.look.runs_marks = empty_runs_marks
      }
      if n.look.shapes.length() > 0 {
        n.look.shapes = empty_shapes
      }
      n.look.tint = 0L
      n.look.radius = 0.0
      n.look.corners = None
      n.look.edge = zero_edge
      n.look.ring = zero_ring
      n.look.focus_ring = None
      n.look.image = None
      n.look.image_for = zero_pair_d
      n.look.image_cover = false
      n.look.image_contain = false
      n.look.image_cover_at = None
      n.look.image_fade = false
      n.look.image_in = None
      n.look.glass = None
      n.look.adaptive_ink = false
      n.look.words_look = words_plain
      n.look.shadow = zero_ring
      n.look.halo = zero_edge
      n.said = None
      n.said_hidden = false
      if n.behind {
        self.behind_set -= 1
      }
      n.behind = false
      if n.quiet_cycles {
        self.quiet_cycles_delta(-1)
        n.quiet_cycles = false
      }
      if n.transitions_only {
        self.transitions_only_set -= 1
      }
      n.transitions_only = false
      if n.default_press {
        self.defaults_set -= 1
      }
      n.default_press = false
      if n.bones != 0L {
        self.bones_set -= 1
      }
      n.bones = 0L
      n.bone_whole = false
      n.cut = false
      n.look.alpha = 1.0
      n.look.dx = 0.0
      n.look.dy = 0.0
      n.look.sx = 0.0
      n.look.sy = 0.0
      n.look.scale = 1.0
      if n.look.pivot.drawn() {
        self.drawn_pivots_add(-1)
      }
      n.look.pivot = default_pivot
      n.look.scale_shift = 0.0
      n.look.scale_peak = 0.0
      n.look.scale_for_beside = true
      n.look.drawn_as = ""
      n.look.clips = false
      n.look.words_center = false
      n.look.words_breaks = false
      n.look.words_optical = false
      n.look.words_tabular = None
      n.look.glyphs_said = 0
      n.look.ellipsis_past = false
      n.look.picture = None
      n.look.turn = 0.0
      n.look.turn_drawn = false
      n.look.fades = zero_quad_d
      n.look.fades_past_in = None
      n.look.fades_past = 0.0
      n.look.stretch = 0.0
      n.look.drawn_off = zero_pair_d
      n.look.drawn_exact = false
      n.look.ground_drawn = ground_as_laid
      n.look.content_lens = default_content_lens
      n.look.cut_soft = false
      if n.look.rects.length() > 0 {
        n.look.rects = empty_rects
      }
      if n.look.lines.length() > 0 {
        n.look.lines = empty_lines
      }
      n.drew = false
      n.drawn_off = zero_quad_d
      n.glyphs_fn = None
      n.moved_by = None
      n.moved = zero_pair_d
      n.flip_in = default_flip_in
      n.flip_across = zero_pair_d
      n.flip_round = None
      n.moved_holds = None
      n.moved_ends = None
      n.went = None
      n.parent = parent
      n.allow_ellipsis = false
      n.cut_middle = false
      n.offset_snap = false
      n.words_as_said = words_as_said
      n.slot = false
      n.along_row = false
      n.alone = false
      n.boxes_due = false
      n.fault_to = None
      n.hosted = false
      n.on_press = None
      n.on_double_press = None
      n.on_step = None
      n.top_row = false
      n.moves_window = false
      n.on_menu = None
      n.on_wheel = None
      n.on_key = None
      n.on_back = None
      n.on_back_step = None
      n.on_forward = None
      n.on_forward_step = None
      n.forward_when = None
      n.pressed_cell = None
      n.pointed_cell = None
      n.ground_read = 0
      n.ground_over_read = 0
      n.on_pointer_moved = None
      n.pointed_in_cell = None
      n.within_cell = None
      n.piece_cell = None
      n.said_cell = None
      n.each_row = false
      n.structure_box = false
      n.structure_own = false
      n.structure_synced = false
      n.focusable = false
      n.focus_keys = 0
      n.focus_tab = true
      n.tab_by_stop = false
      n.input_cell = None
      n.cursor = None
      n.as_ground = false
      n.beside = None
      n.beside_last = None
      n.beside_slide = None
      n.beside_unplaced = false
      n.beside_point = None
      n.beside_piece = None
      n.focused_cell = None
      n.row_cell = None
      n.grow_said = false
      n.size_cell = None
      n.size_seen = false
      n.bounds_input = false
      n.tucked_under = None
      n.drawn_clear = None
      n.bar_near = 0.0
      n.bar_across = false
      n.points = false
      n.points_said = false
      n.bar_near_cell = None
      n.inputs_own = false
      n.inputs_in = 0
      n.shows = None
      n.shows_across = false
      n.shows_room = None
      n.claims = None
      n.claims_from = None
      n.claims_said = 0
      n.yields = false
      n.hold_only = None
      n.line_gap = None
      n.claims_scroll = false
      n.claims_for = None
      n.scroll_held = -1
      n.drawn_rev = 0
      n.said_rev = 0
      n.words_rev = 0
      n.kids_rev = 0
      n.own_rev = 0
      n.state_rev = 0
      n.scroll_across = false
      n.scroll_off = None
      n.scroll_shown = None
      n.scroll_by = -1
      n.list_rows = false
      n.focus_shown_cell = None
      n.key_said = 0
      n.wheel_said = 0
      n.wheel_passes = false
      n.on_drag = None
      n.drags_whole = false
      n.drag_captures = false
      n.takes = None
      if n.takes_units.length() > 0 {
        n.takes_units = []
      }
      n.takes_ver = None
      n.drag_end = None
      n.look_due = false
      n.place_due = false
      n.placed = false
      n.unwalked_from = -1
      n.out = false
      n.lx = 0.0
      n.ly = 0.0
      n.la = 1.0
      n.lw = 0.0
      n.lh = 0.0
      n.ls = 1.0
      n.lpx = 0.0
      n.lpy = 0.0
      n.drawn_box = zero_quad_d
      n.drawn_words = 0
      n.drawn_stale = true
      n.content = None
      self.draws_rev = self.draws_rev + 1
      self.draws_any_rev = self.draws_any_rev + 1
      n.left_at = -1.0
      n.span = 0.0
      n.back_at = -1.0
      n.back_from = 0.0
      n.going = None
      n.leave_told = false
      n.coming = false
      n.come_said = None
      n.come_off = run_gone
      n.come_wake = None
      n.before_let_go = None
      n.clips_said = false
      n.clips_down = false
      n.come_uncut = false
      n.come_open_top = false
      n.list_key_way = false
      n.inert = false
      n.takes_unseen = false
      n.alpha_animating = false
      n.modal = false
      n.back_goes_on = false
      n.leaves_typing = false
      n.over_all = false
      n.over_scrim = false
      n.scrim = false
      n.stack = -1
      n.source = None
      n.share = None
      n.share_flight = None
      n.share_route = None
      n.in_flight = None
      n.share_stays = false
      n.share_with_stays = false
      n.share_told = None
      n.flight_mark = false
      n.flights_within = false
      n.lift = None
      i
    }
    None => {
      self.nodes.push({
        gen: 0,
        live: true,
        flex: @flex.Node::new(),
        look: { ground: 0L, ground_over: 0L, ink: 0L, words: "", words_drawn: None, words_look: words_plain, runs: empty_runs, runs_look: runs_plain, runs_pressed: -1, runs_picked: zero_pair_i, runs_marks: empty_runs_marks, shadow: zero_ring, halo: zero_edge, rects: empty_rects, shapes: empty_shapes, tint: 0L, lines: empty_lines, edge: zero_edge, ring: zero_ring, focus_ring: None, image: None, image_for: zero_pair_d, image_cover: false, image_contain: false, image_cover_at: None, image_fade: false, stretch: 0.0, image_in: None, radius: 0.0, corners: None, glass: None, adaptive_ink: false, content_lens: default_content_lens, alpha: 1.0, dx: 0.0, dy: 0.0, sx: 0.0, sy: 0.0, scale: 1.0, pivot: default_pivot, scale_shift: 0.0, scale_peak: 0.0, scale_for_beside: true, turn: 0.0, turn_drawn: false, fades: zero_quad_d, drawn_off: zero_pair_d, drawn_exact: false, ground_drawn: ground_as_laid, cut_soft: false, drawn_as: "", clips: false, clips_past: 0.0, fades_past_in: None, fades_past: 0.0, words_center: false, words_breaks: false, words_optical: false, words_tabular: None, glyphs_said: 0, ellipsis_past: false, picture: None },
        parent,
        allow_ellipsis: false,
        cut_middle: false,
        offset_snap: false,
        words_as_said,
        kids: [],
        owner: None,
        stop: None,
        drops: [],
        drop_next: 0,
        leavings: [],
        backs: [],
        leave_told: false,
        props: [],
        on_press: None,
        on_double_press: None,
        on_step: None,
        top_row: false,
        moves_window: false,
        on_menu: None,
        on_wheel: None,
        on_key: None,
        key_said: 0,
        wheel_said: 0,
        wheel_passes: false,
        on_back: None,
        on_back_step: None,
        back_said: 0,
        on_forward: None,
        on_forward_step: None,
        forward_when: None,
        forward_said: 0,
        pressed_cell: None,
        pointed_cell: None,
        ground_read: 0,
        ground_over_read: 0,
        on_pointer_moved: None,
        pointed_in_cell: None,
        within_cell: None,
        piece_cell: None,
        said_cell: None,
        each_row: false,
        boxes_due: false,
        focusable: false,
        input_cell: None,
        cursor: None,
        as_ground: false,
        beside: None,
        went: None,
        beside_last: None,
        beside_slide: None,
        beside_unplaced: false,
        beside_point: None,
        beside_piece: None,
        default_press: false,
        focus_keys: 0,
        focus_tab: true,
        tab_by_stop: false,
        focused_cell: None,
        row_cell: None,
        grow_said: false,
        size_cell: None,
        size_seen: false,
        bounds_input: false,
        tucked_under: None,
        drawn_clear: None,
        bar_near: 0.0,
        bar_across: false,
        points: false,
        points_said: false,
        bar_near_cell: None,
        inputs_own: false,
        inputs_in: 0,
        shows: None,
        shows_across: false,
        shows_room: None,
        claims: None,
        claims_from: None,
        claims_said: 0,
        yields: false,
        hold_only: None,
        line_gap: None,
        shrink_said: None,
        min_w_said: None,
        max_w_said: None,
        min_w_within: false,
        max_w_within: false,
        shorter: empty_strings,
        claims_scroll: false,
        claims_for: None,
        scroll_held: -1,
        drawn_rev: 0,
        said_rev: 0,
        words_rev: 0,
        kids_rev: 0,
        own_rev: 0,
        state_rev: 0,
        scroll_across: false,
        scroll_off: None,
        scroll_shown: None,
        scroll_by: -1,
        list_rows: false,
        focus_shown_cell: None,
        on_drag: None,
        fingers: 1,
        drags_whole: false,
        drag_captures: false,
        drag_said: 0,
        takes: None,
        takes_units: [],
        takes_ver: None,
        drag_end: None,
        slot: false,
        structure_box: false,
        structure_own: false,
        structure_synced: false,
        along_row: false,
        alone: false,
        fault_to: None,
        hosted: false,
        said: None,
        said_hidden: false,
        behind: false,
        quiet_cycles: false,
        transitions_only: false,
        bones: 0L,
        bone_whole: false,
        cut: false,
        look_due: false,
        place_due: false,
        placed: false,
        unwalked_from: -1,
        out: false,
        lx: 0.0,
        ly: 0.0,
        la: 1.0,
        lw: 0.0,
        lh: 0.0,
        ls: 1.0,
        lpx: 0.0,
        lpy: 0.0,
        drawn_box: zero_quad_d,
        drawn_words: 0,
        drawn_stale: true,
        drew: false,
        drawn_off: zero_quad_d,
        glyphs_fn: None,
        moved_by: None,
        moved: zero_pair_d,
        flip_in: default_flip_in,
        flip_across: zero_pair_d,
        flip_round: None,
        grid_put: 0.0,
        near_rest: 0.0,
        moved_holds: None,
        moved_ends: None,
        content: None,
        left_at: -1.0,
        span: 0.0,
        back_at: -1.0,
        back_from: 0.0,
        going: None,
        coming: false,
        come_said: None,
        come_off: run_gone,
        come_wake: None,
        before_let_go: None,
        clips_said: false,
        clips_down: false,
        come_uncut: false,
        come_open_top: false,
        list_key_way: false,
        inert: false,
        takes_unseen: false,
        alpha_animating: false,
        modal: false,
        back_goes_on: false,
        leaves_typing: false,
        over_all: false,
        over_scrim: false,
        scrim: false,
        stack: -1,
        source: None,
        share: None,
        share_flight: None,
        share_route: None,
        in_flight: None,
        share_stays: false,
        share_with_stays: false,
        share_told: None,
        flight_mark: false,
        flights_within: false,
        lift: None,
      })
      self.nodes.length() - 1
    }
  }
  let n = self.nodes[at]
  n.source = match loc {
    Some(l) if self.sources => Some({ made: l, made_for: None, said: {} })
    _ => None
  }
  // (scope materialized lazily on first effect/watch/scope created under `View::owning`: View::owning, materialize_view_owner)
  n.owner = None
  n.stop = None
  // (an index given back and made again: in no order yet, of no top, whatever the one let go of there was)
  if at < self.order_of.length() {
    self.order_of[at] = -1
    self.tops[at] = -2
  }
  // (put in the order by what holds it as it is laid out there: View::box_appended by its own run, View::slot from what
  // holds it)
  if self.rooming >= 0 {
    self.soft_min_applied_now(at)
  } else {
    self.soft_min_queue(at)
  }
  self.handle(at)
}

///|
/// The node, where the handle is on one that lives (not let go, its index not made again since): where every use of a
/// handle begins, so that one on a node let go does nothing.
fn Tree::live_node_at(self : Tree, at : Int, gen : Int) -> Node? {
  if at < 0 || at >= self.nodes.length() {
    return None
  }
  let n = self.nodes.unsafe_get(at)
  if n.live && n.gen == gen {
    Some(n)
  } else {
    None
  }
}

///|
fn View::live(self : View) -> Node? {
  self.tree.live_node_at(self.at, self.gen)
}

///|
/// `f` run owned by the node's scope (what it makes, tracked or not, let go with the node), nothing it reads followed,
/// where the node lives. Materializes the node's scope lazily only if `f` actually registers an effect, scope, or watch.
fn View::owning(self : View, f : () -> Unit) -> Unit {
  guard self.live() is Some(n) else { return }
  let was = @signals.set_active_sub(None)
  let lazy_idx = match n.owner {
    Some(_) => -1
    None => {
      let idx = owner_trees.length()
      owner_trees.push(Some(self.tree))
      owner_ats.push(self.at)
      owner_gens.push(self.gen)
      idx
    }
  }
  let saved_owner = if lazy_idx >= 0 {
    @signals.push_lazy_owner(materialize_view_owner, lazy_idx)
  } else {
    @signals.push_owner(n.owner)
  }
  let making = making_box.val
  let making_v = making_view.val
  if making is Some(_) || making_v is Some(_) {
    making_box.val = None
    making_view.val = None
    f()
    making_box.val = making
    making_view.val = making_v
  } else {
    f()
  }
  @signals.set_active_sub(was) |> ignore
  @signals.pop_owner(saved_owner)
  if lazy_idx >= 0 {
    owner_trees[lazy_idx] = None
    owner_trees.unsafe_pop() |> ignore
    owner_ats.unsafe_pop() |> ignore
    owner_gens.unsafe_pop() |> ignore
  }
}

///|
/// Like `View::owning`, invoking `make(self)` directly without allocating a zero-arg wrapper closure per `View::box`.
fn View::owning_make(self : View, make : (View) -> Unit) -> Unit {
  guard self.live() is Some(n) else { return }
  let was = @signals.set_active_sub(None)
  let lazy_idx = match n.owner {
    Some(_) => -1
    None => {
      let idx = owner_trees.length()
      owner_trees.push(Some(self.tree))
      owner_ats.push(self.at)
      owner_gens.push(self.gen)
      idx
    }
  }
  let saved_owner = if lazy_idx >= 0 {
    @signals.push_lazy_owner(materialize_view_owner, lazy_idx)
  } else {
    @signals.push_owner(n.owner)
  }
  let making = making_box.val
  let making_v = making_view.val
  if making is Some(_) || making_v is Some(_) {
    making_box.val = None
    making_view.val = None
    make(self)
    making_box.val = making
    making_view.val = making_v
  } else {
    make(self)
  }
  @signals.set_active_sub(was) |> ignore
  @signals.pop_owner(saved_owner)
  if lazy_idx >= 0 {
    owner_trees[lazy_idx] = None
    owner_trees.unsafe_pop() |> ignore
    owner_ats.unsafe_pop() |> ignore
    owner_gens.unsafe_pop() |> ignore
  }
}

///|
fn Tree::handle(self : Tree, at : Int) -> View {
  { tree: self, at, gen: self.nodes[at].gen }
}

///|
/// A handle on no node (what a handle on a node let go makes): it does nothing.
fn Tree::none(self : Tree) -> View {
  { tree: self, at: -1, gen: -1 }
}

///|
/// The root.
pub fn Tree::root(self : Tree) -> View {
  self.handle(0)
}

///|
/// The moment the logic is at, for what is done (an event's, a step's, something due's while it is done; else the
/// moment its logic has come to): followed by nothing; what is to happen at a moment is said once, on the timeline
/// (View::at_moment, View::steps), never found by watching the clock. For a look, Tree::drawn_at.
pub fn Tree::logic_at(self : Tree) -> Double {
  self.clock_read_in_binding("logic_at")
  self.logic_said()
}

///|
/// The logic's moment, as Tree::logic_at says it, not said to be read in a binding: the tree's own work's (a layout, a
/// scroll, what a pointer is over) and View::goes_now's.
fn Tree::logic_said(self : Tree) -> Double {
  if self.cause_at >= 0.0 {
    self.cause_at
  } else {
    self.logic
  }
}

///|
/// The moment what is drawn is drawn at (a frame's, to be shown then; an input's, as it is pressed), followed: for a
/// look worked out from the time (a fade, a place by the time), worked out again as it goes. Never for what is done.
pub fn Tree::drawn_at(self : Tree) -> Double {
  self.clock_read_in_binding("drawn_at")
  self.clock_read_now = true
  self.clock.get()
}

///|
/// The moment what is drawn is drawn at, as Tree::drawn_at says it, followed, not said to be read in a binding: the
/// tree's own ways that follow the clock only while they go (a scroll on by itself, its bar coming and going), as
/// View::drawn_while's.
fn Tree::drawn_said(self : Tree) -> Double {
  self.clock_read_now = true
  self.clock.get()
}

///|
/// Whether what `goes` says of the logic's moment holds (a way that goes then: one way, or any of several), the clock
/// not followed: only true or false, never the moment itself. What a binding asks whether a way goes by
/// (`n.goes_now(way.goes_at)`), worked out again only as what says it changes. So its caller is told at both ends of
/// it, or it stands as it was: as the way is said (its signal read in the same binding) and at its declared end (a
/// moment of the timeline, View::at_moment, setting what the binding reads). The check of what reads the time in a
/// binding (clock_read.mbt) cannot see a caller told at neither; the tests of what reads it (motion's
/// node_way_goes_wbtest) hold it. The one place a binding asks with the logic's moment (View::drawn_while is built on it).
pub fn View::goes_now(self : View, goes : (Double) -> Bool) -> Bool {
  goes(self.tree.logic_said())
}

///|
/// The moment what is drawn is drawn at while what `goes` says of the logic's moment holds (View::goes_now), followed;
/// once it no longer does, past every end (+inf: a way read at it is where it went), the clock no longer followed. What
/// a binding reads a way by (`way.value_at(n.drawn_while(way.goes_at))`): worked out again as the clock goes while it
/// goes, and not after.
pub fn View::drawn_while(self : View, goes : (Double) -> Bool) -> Double {
  if self.goes_now(goes) {
    // (the clock followed, read so: what a way that goes is drawn by, not a read of the time of a binding's own)
    self.tree.clock_read_now = true
    self.tree.clock.get()
  } else {
    @double.infinity
  }
}

///|
/// The moment what is drawn is drawn at while the logic's moment is before `until` (`View::drawn_while(fn(t) { t < until })`
/// without allocating a predicate closure), followed; once at or past `until`, +inf, the clock no longer followed.
pub fn View::drawn_until(self : View, until : Double) -> Double {
  if self.tree.logic_said() < until {
    self.tree.clock_read_now = true
    self.tree.clock.get()
  } else {
    @double.infinity
  }
}

///|
// kept across runs: per-Tree side table + 1-slot MRU cache for `View::cycle` readers, cleared on `Tree::dispose`
let tree_cycle_readers : Ref[Array[(Tree, Map[Int, (Int, Double)])]] = Ref([])

///|
// kept across runs: 1-slot MRU cache for `Tree::cycle_readers_opt` / `cycle_readers_get`, cleared on `Tree::dispose`
let last_cycle_readers : Ref[(Tree, Map[Int, (Int, Double)])?] = Ref(None)

///|
fn Tree::cycle_readers_opt(self : Tree) -> Map[Int, (Int, Double)]? {
  match last_cycle_readers.val {
    Some((t, m)) if physical_equal(t, self) => return Some(m)
    _ => ()
  }
  for entry in tree_cycle_readers.val {
    if physical_equal(entry.0, self) {
      last_cycle_readers.val = Some(entry)
      return Some(entry.1)
    }
  }
  None
}

///|
fn Tree::cycle_readers_get(self : Tree) -> Map[Int, (Int, Double)] {
  match last_cycle_readers.val {
    Some((t, m)) if physical_equal(t, self) => return m
    _ => ()
  }
  for entry in tree_cycle_readers.val {
    if physical_equal(entry.0, self) {
      last_cycle_readers.val = Some(entry)
      return entry.1
    }
  }
  let m : Map[Int, (Int, Double)] = Map([])
  let pair = (self, m)
  tree_cycle_readers.val.push(pair)
  last_cycle_readers.val = Some(pair)
  m
}

///|
// kept across runs: per-Tree side table + 1-slot MRU cache for `View::cycle_resident` wake_from windows, cleared on `Tree::dispose`
let tree_resident_windows : Ref[Array[(Tree, Map[Int, (Int, Double, Double)])]] = Ref([])

///|
// kept across runs: 1-slot MRU cache for `Tree::resident_windows_opt` / `resident_windows_get`, cleared on `Tree::dispose`
let last_resident_windows : Ref[(Tree, Map[Int, (Int, Double, Double)])?] = Ref(None)

///|
fn Tree::resident_windows_opt(self : Tree) -> Map[Int, (Int, Double, Double)]? {
  match last_resident_windows.val {
    Some((t, m)) if physical_equal(t, self) => return Some(m)
    _ => ()
  }
  for entry in tree_resident_windows.val {
    if physical_equal(entry.0, self) {
      last_resident_windows.val = Some(entry)
      return Some(entry.1)
    }
  }
  None
}

///|
fn Tree::resident_windows_get(self : Tree) -> Map[Int, (Int, Double, Double)] {
  match last_resident_windows.val {
    Some((t, m)) if physical_equal(t, self) => return m
    _ => ()
  }
  for entry in tree_resident_windows.val {
    if physical_equal(entry.0, self) {
      last_resident_windows.val = Some(entry)
      return entry.1
    }
  }
  let m : Map[Int, (Int, Double, Double)] = Map([])
  let pair = (self, m)
  tree_resident_windows.val.push(pair)
  last_resident_windows.val = Some(pair)
  m
}

///|
// kept across runs: per-Tree side state + 1-slot MRU cache for `View::quiet_cycles` (active count + change signal), cleared on `Tree::dispose`
let tree_quiet_cycles : Ref[Array[(Tree, Ref[Int], @signals.Signal[Int])]] = Ref([])

///|
// kept across runs: 1-slot MRU cache for `Tree::quiet_cycles_opt` / `quiet_cycles_ensure`, cleared on `Tree::dispose`
let last_quiet_cycles : Ref[(Tree, Ref[Int], @signals.Signal[Int])?] = Ref(None)

///|
fn Tree::quiet_cycles_opt(self : Tree) -> (Ref[Int], @signals.Signal[Int])? {
  match last_quiet_cycles.val {
    Some((t, c, s)) if physical_equal(t, self) => return Some((c, s))
    _ => ()
  }
  for entry in tree_quiet_cycles.val {
    if physical_equal(entry.0, self) {
      last_quiet_cycles.val = Some(entry)
      return Some((entry.1, entry.2))
    }
  }
  None
}

///|
fn Tree::quiet_cycles_ensure(self : Tree) -> (Ref[Int], @signals.Signal[Int]) {
  match self.quiet_cycles_opt() {
    Some(pair) => pair
    None => {
      let c = Ref(0)
      let s = @signals.signal(0)
      let entry = (self, c, s)
      tree_quiet_cycles.val.push(entry)
      last_quiet_cycles.val = Some(entry)
      (c, s)
    }
  }
}

///|
fn Tree::quiet_cycles_delta(self : Tree, d : Int) -> Unit {
  let (c, s) = self.quiet_cycles_ensure()
  c.val = if c.val + d < 0 { 0 } else { c.val + d }
  s.set(s.untracked() + 1)
}

///|
/// Whether node `at` is inside a `View::quiet_cycles` scope (tracks changes so cycling bindings wake up when cleared).
fn Tree::quiet_cycles_at(self : Tree, at : Int) -> Bool {
  match self.quiet_cycles_opt() {
    None => false
    Some((c, s)) => {
      s.get() |> ignore
      if c.val == 0 {
        return false
      }
      let mut i = at
      while i >= 0 {
        if self.nodes[i].quiet_cycles {
          return true
        }
        i = self.nodes[i].parent
      }
      false
    }
  }
}

///|
fn Tree::cycle_readers_clear(self : Tree) -> Unit {
  match last_cycle_readers.val {
    Some((t, _)) if physical_equal(t, self) => last_cycle_readers.val = None
    _ => ()
  }
  let arr = tree_cycle_readers.val
  let mut found = -1
  for i = 0; i < arr.length(); i = i + 1 {
    if physical_equal(arr[i].0, self) {
      found = i
      break
    }
  }
  if found >= 0 {
    let (_, m) = arr.remove(found)
    m.clear()
    if arr.is_empty() {
      tree_cycle_readers.val = []
    }
  }
  match last_resident_windows.val {
    Some((t, _)) if physical_equal(t, self) => last_resident_windows.val = None
    _ => ()
  }
  let warr = tree_resident_windows.val
  let mut wfound = -1
  for i = 0; i < warr.length(); i = i + 1 {
    if physical_equal(warr[i].0, self) {
      wfound = i
      break
    }
  }
  if wfound >= 0 {
    let (_, m) = warr.remove(wfound)
    m.clear()
    if warr.is_empty() {
      tree_resident_windows.val = []
    }
  }
  match last_quiet_cycles.val {
    Some((t, _, _)) if physical_equal(t, self) => last_quiet_cycles.val = None
    _ => ()
  }
  let qarr = tree_quiet_cycles.val
  let mut qfound = -1
  for i = 0; i < qarr.length(); i = i + 1 {
    if physical_equal(qarr[i].0, self) {
      qfound = i
      break
    }
  }
  if qfound >= 0 {
    qarr.remove(qfound) |> ignore
    if qarr.is_empty() {
      tree_quiet_cycles.val = []
    }
  }
}

///|
/// Whether node `id` read the frame cycle (`View::cycle`) on the current frame's clock tick. Resident 10 Hz marks
/// (`View::cycle_resident`) are intentionally excluded so lists containing a working mark still keep single-group
/// header-only scrolling (`looks_alone`) between 100 ms steps.
pub fn Tree::node_cycles(self : Tree, id : NodeId) -> Bool {
  let at = id.at
  let gen = id.gen
  match self.cycle_readers_opt() {
    Some(readers) if !readers.is_empty() =>
      match readers.get(at) {
        Some((g, t)) if g == gen && t == self.beat.untracked() => true
        _ => false
      }
    _ => false
  }
}

///|
/// Where a cycle of `period` ms is as what is drawn is drawn (0 to 1, from moment 0 on), followed: for a wait drawn by
/// it as long as it shows (a spinner's turn, a band of progress not known), which never ends and is no motion
/// (Tree::cycle_read); as Ctx::cycle is an old view's.
pub fn View::cycle(self : View, period : Double) -> Double {
  self.tree.clock_read_in_binding("cycle")
  if self.tree.quiet_cycles_at(self.at) {
    return 0.0
  }
  let t = self.tree.beat.get()
  let readers = self.tree.cycle_readers_get()
  let read = (self.gen, t)
  if readers.get(self.at) != Some(read) {
    readers[self.at] = read
  }
  if period <= 0.0 {
    return 0.0
  }
  let p = t / period
  p - p.floor()
}

///|
/// How far apart the resident clock's steps are (an old view's cycle_step_ms): an endless decoration drawn by it
/// (View::cycle_resident) is drawn anew at each, never between.
pub let resident_step_ms : Double = 100.0

///|
/// Moment `ms` on the resident clock: the step it is in.
fn resident_of(ms : Double) -> Double {
  (ms / resident_step_ms).floor() * resident_step_ms
}

///|
/// A frame's moment told (beat's), and on the resident clock's steps (resident's): a frame's alone, never the moment an
/// input or the logic is worked out at for a while (what is drawn at the resident clock's step is what the frames show).
fn Tree::beat_set(self : Tree, ms : Double) -> Unit {
  let ticking_was = self.ticking
  self.ticking = true
  self.beat.set(ms)
  self.resident.set(resident_of(ms))
  self.ticking = ticking_was
}

///|
/// Where a cycle of `period` ms is on the resident clock's steps (0 to 1, from moment 0 on), followed: for an endless
/// decoration (a working mark's spokes, a waiting mark's breath) drawn anew only at each step, as an old view's resident
/// cycle is (Ctx::cycle's `resident`): what hosts the tree wakes for its next step, said `later` (Tree::resident_next),
/// not a frame after each frame. When `wake_from` > 0 (ms into each period), the decoration stays static during
/// `[0, wake_from)` so `Tree::resident_next` sleeps until the first resident step at or after `wake_from`.
pub fn View::cycle_resident(self : View, period : Double, wake_from? : Double = 0.0) -> Double {
  if self.tree.quiet_cycles_at(self.at) {
    return 0.0
  }
  let t = self.tree.resident.get()
  let read = (self.gen, t)
  if self.tree.resident_readers.get(self.at) != Some(read) {
    self.tree.resident_readers[self.at] = read
  }
  if wake_from > 0.0 && period > resident_step_ms {
    let windows = self.tree.resident_windows_get()
    let win = (self.gen, period, wake_from)
    if windows.get(self.at) != Some(win) {
      windows[self.at] = win
    }
  } else {
    match self.tree.resident_windows_opt() {
      Some(windows) if windows.contains(self.at) => windows.remove(self.at)
      _ => ()
    }
  }
  if period <= 0.0 {
    return 0.0
  }
  let p = t / period
  p - p.floor()
}

///|
/// Whether an endless decoration reads the resident clock (View::cycle_resident) where it is drawn now (one under a page
/// over it, left out, zero-alpha, or scrolled/slid completely outside the window or its ancestors' clip bounds draws no
/// step: none woken for it): what hosts the tree wakes for its next step then.
pub fn Tree::resident_read(self : Tree) -> Bool {
  if !self.resident.watched_awake() || self.resident_readers.is_empty() {
    return false
  }
  self.resident_found(self.resident.untracked())
}

///|
/// Whether node `at` is attached (or lifted), awake (not inside a covered/deep sleep scope), not laid out nowhere, and
/// intersects the window and its ancestors' clip bounds at the moment's layout/offsets. When `allow_self_alpha_zero` is
/// true, `at`'s own zero opacity does not hide it (a `View::cycle` fade-from-0 starts at alpha 0 at `t == 0`), while
/// any zero-alpha ancestor still hides it.
fn Tree::node_visible(self : Tree, at : Int, allow_self_alpha_zero~ : Bool) -> Bool {
  let chain = []
  let mut i = at
  let mut top = -1
  let mut lifted = false
  while i >= 0 {
    top = i
    let nd = self.nodes[i]
    if nd.lift is Some(_) {
      lifted = true
    }
    if !nd.slot {
      chain.push(i)
    }
    i = nd.parent
  }
  if chain.is_empty() || (!lifted && top != 0) {
    return false
  }
  if self.effective_frozen(at) {
    return false
  }
  if self.last_w <= 0.0 || self.last_h <= 0.0 {
    return true
  }
  let mut x = 0.0
  let mut y = 0.0
  let mut a = 1.0
  let mut s = 1.0
  let mut cx0 = 0.0
  let mut cy0 = 0.0
  let mut cx1 = self.last_w
  let mut cy1 = self.last_h
  let sticks = !self.stickies.is_empty() || !self.section_stickies.is_empty()
  let mut room_y = 0.0
  let mut room_s = 1.0
  let mut held_y = 0.0
  let mut held_s = 1.0
  let mut held_lh = 0.0
  let mut extra = 0.0
  for k = chain.length() - 1; k >= 0; k = k - 1 {
    let idx = chain[k]
    let m = self.nodes[idx]
    if m.out || m.quiet_cycles {
      return false
    }
    if sticks {
      if m.scroll_off is Some(_) {
        room_y = y
        room_s = s
        extra = 0.0
      }
      match self.sticky_extra.get(idx) {
        Some((g, e)) if g == m.gen => extra = e
        _ => ()
      }
      held_y = y
      held_s = s
      held_lh = if k < chain.length() - 1 { self.nodes[chain[k + 1]].lh } else { 0.0 }
    }
    let (sx, sy) = self.scroll_off_now(m)
    let (ox, oy) = m.look.drawn_off
    x = x + s * (m.lx + sx + ox + (1.0 - m.ls) * m.lpx)
    y = y + s * (m.ly + sy + oy + (1.0 - m.ls) * m.lpy)
    a = a * m.la * (if k < chain.length() - 1 && self.flights.length() > 0 { self.held_a(chain[k + 1]) } else { 1.0 })
    s = s * m.ls
    match m.lift {
      Some(l) => {
        let (fx, fy, fa, fs) = self.lifted_place(m, l)
        x = fx
        y = fy
        a = fa
        s = fs
        cx0 = 0.0
        cy0 = 0.0
        cx1 = self.last_w
        cy1 = self.last_h
      }
      None => if m.share_stays && self.stays_hidden(m) { a = 0.0 }
    }
    if sticks && k < chain.length() - 1 {
      let dy = self.sticky_offset_for(idx, m, y, s, room_y, room_s, held_y, held_s, held_lh, extra, with_drawn_off=true)
      if dy != 0.0 {
        y = y + dy
      }
    }
    if s <= 0.0 || (a <= 0.0001 && (!allow_self_alpha_zero || idx != at)) {
      return false
    }
    if k > 0 && m.clips_said {
      let my0 = y
      let my1 = y + dmax(0.0, m.lh + m.look.clips_past + self.fades_past_now(idx)) * s
      if my0 > cy0 {
        cy0 = my0
      }
      if my1 < cy1 {
        cy1 = my1
      }
      if !m.clips_down {
        let mx0 = x
        let mx1 = x + m.lw * s
        if mx0 > cx0 {
          cx0 = mx0
        }
        if mx1 < cx1 {
          cx1 = mx1
        }
      }
      if cx1 <= cx0 || cy1 <= cy0 {
        return false
      }
    }
  }
  let n = self.nodes[at]
  if n.placed && (n.lw > 0.0 || n.lh > 0.0) {
    // Generous pad keeps scaled/shadowed/overhanging marks animating right up to the clip edge.
    let pad = 32.0 * s
    let nx0 = x - pad
    let ny0 = y - pad
    let nx1 = x + n.lw * s + pad
    let ny1 = y + n.lh * s + pad
    if nx1 <= cx0 || nx0 >= cx1 || ny1 <= cy0 || ny0 >= cy1 {
      return false
    }
  }
  true
}

///|
/// Whether node `at` can draw anywhere inside the window and its ancestors' clip bounds at the moment's layout/offsets:
/// a resident decoration slid off-screen (e.g. a closed sidebar panel) or scrolled past its clip rect draws zero pixels
/// and need not wake the display link every step.
fn Tree::resident_visible(self : Tree, at : Int) -> Bool {
  self.node_visible(at, allow_self_alpha_zero=false)
}

///|
/// Whether an endless decoration reads the resident clock's step `now` where it is drawn now (Tree::resident_read),
/// found.
fn Tree::resident_found(self : Tree, now : Double) -> Bool {
  // (those let go, or no longer reading it (the step they last read not this one: a mark that stopped), dropped)
  let gone = []
  for at, r in self.resident_readers {
    let (gen, read) = r
    if !self.alive_id(({ at, gen } : NodeId)) || read != now {
      gone.push(at)
    }
  }
  if !gone.is_empty() {
    let windows = self.resident_windows_opt()
    for at in gone {
      self.resident_readers.remove(at)
      match windows {
        Some(w) => w.remove(at)
        None => ()
      }
    }
  }
  if self.resident_readers.is_empty() {
    return false
  }
  // (each reader drawn where something of what it is, or holds, is drawn as the order goes (Tree::each_drawn_in_order):
  // none of what holds it in the order left out, nor itself, and content of its own or under it; each found by where it
  // is in the order, nothing else of the tree gone through. A reader not in the order itself (a slot's) found the long
  // way, as each drawn is found)
  let mut plain = true
  for at, _ in self.resident_readers {
    if at >= self.order_of.length() || self.order_of[at] < 0 {
      plain = false
    }
  }
  if plain {
    let len = self.order.length()
    for at, _ in self.resident_readers {
      let p = self.order_of[at]
      if p >= len || self.order[p] != at {
        plain = false
        break
      }
      let mut h = p
      let mut hidden = false
      while h >= 0 {
        if self.nodes[self.order[h]].out {
          hidden = true
          break
        }
        h = self.order_holder[h]
      }
      if hidden || !self.resident_visible(at) {
        continue
      }
      let mut i = p
      let end = self.order_end[p]
      while i < end && i < len {
        let n = self.nodes[self.order[i]]
        if n.out {
          i = self.order_end[i]
          continue
        }
        if n.content is Some(_) {
          return true
        }
        i = i + 1
      }
    }
    if plain {
      return false
    }
  }
  let mut seen = false
  // (what of the way up from each is known to hold no reader, by index: each looked at once, not for every node under it)
  let clear : Array[Bool] = Array::make(self.nodes.length(), false)
  self.each_drawn_scaled(fn(c, _, _, _, _) {
    let mut i = c.id.at
    while !seen && i >= 0 && !clear[i] {
      if self.resident_readers.contains(i) && self.resident_visible(i) {
        seen = true
      }
      i = self.nodes[i].parent
    }
    if !seen {
      let mut j = c.id.at
      while j >= 0 && j != i {
        clear[j] = true
        j = self.nodes[j].parent
      }
    }
  })
  seen
}

///|
/// The resident clock's next active step after the moment drawn now (Tree::drawn_at's): respects `wake_from` windows
/// declared via `View::cycle_resident` so decorations with long static phases sleep until their next changing step.
pub fn Tree::resident_next(self : Tree) -> Double {
  let now = resident_of(self.clock.untracked())
  let step_next = now + resident_step_ms
  let windows = match self.resident_windows_opt() {
    Some(w) if !w.is_empty() => w
    _ => return step_next
  }
  let cur = self.resident.untracked()
  let mut best = 0.0
  let mut has_best = false
  for at, r in self.resident_readers {
    let (gen, read) = r
    if !self.alive_id(({ at, gen } : NodeId)) || read != cur || !self.resident_visible(at) {
      continue
    }
    let next = match windows.get(at) {
      Some((wgen, period, wake_from)) if wgen == gen && period > resident_step_ms && wake_from > 0.0 => {
        let cycle_start = (now / period).floor() * period
        let phase = now - cycle_start
        if phase < wake_from {
          let wake_step = (wake_from / resident_step_ms).ceil() * resident_step_ms
          let target = cycle_start + wake_step
          if target > now {
            target
          } else {
            step_next
          }
        } else {
          step_next
        }
      }
      _ => step_next
    }
    if !has_best || next < best {
      best = next
      has_best = true
    }
  }
  if has_best {
    best
  } else {
    step_next
  }
}

///|
/// Whether an awake, visible wait reads the clock (View::cycle): what hosts the tree draws its frames one after another
/// as an old view's cycle has them drawn, a wait, not a motion (Tree::clock_read). Parked/covered subtrees, left-out
/// nodes, zero-alpha ancestors, and nodes slid/scrolled completely outside the window or their ancestors' clip bounds
/// draw nothing and wake no frames.
pub fn Tree::cycle_read(self : Tree) -> Bool {
  if !self.beat.watched_awake() {
    return false
  }
  let readers = match self.cycle_readers_opt() {
    Some(r) if !r.is_empty() => r
    _ => return false
  }
  let now = self.beat.untracked()
  let settled = self.looks_due.is_empty() && self.places_due.is_empty() && self.bindings_due.is_empty()
  let mut gone : Array[Int]? = None
  let mut visible = false
  for at, r in readers {
    let (gen, read) = r
    if !self.alive_id(({ at, gen } : NodeId)) || (settled && read != now) {
      match gone {
        Some(g) => g.push(at)
        None => gone = Some([at])
      }
    } else if !visible && self.node_visible(at, allow_self_alpha_zero=true) {
      visible = true
    }
  }
  match gone {
    Some(g) =>
      for at in g {
        readers.remove(at)
      }
    None => ()
  }
  visible
}

///|
fn Tree::pointer_on(self : Tree) -> Bool {
  self.pointer_xy.0 >= 0.0 && self.pointer_xy.1 >= 0.0
}

///|
/// The clock set to `ms` (a frame's time).
pub fn Tree::at(self : Tree, ms : Double) -> Unit {
  // (what the changes of the moment it was at owe, settled as of it before the clock goes on: Tree::withins_owed_now)
  if ms > self.clock.untracked() && !self.advancing && self.committing == 0 {
    if self.pointer_on() {
      self.withins_owed_now()
    } else {
      self.withins_owed = false
      self.hand_now()
    }
  }
  self.frame_ms = ms
  self.clock_to(ms)
  self.beat_set(ms)
  // (and what the clock set so told left owed, settled as the host's setting it ends, as an event's is)
  if !self.advancing && self.committing == 0 {
    if self.pointer_on() {
      self.withins_owed_now()
    } else {
      self.withins_owed = false
      self.hand_now()
    }
  }
}

///|
/// The moment what is drawn is drawn at set to `ms` (a frame's, an input's, the logic's for a while and back): what
/// follows whether it is at or past a moment told so, as it comes to be so or not (View::drawn_past), each still read
/// by what reads it and its node living, the rest let go; told of what was followed as this began, what is followed
/// anew meanwhile kept for the next.
fn Tree::clock_to(self : Tree, ms : Double, beat? : Bool = false) -> Unit {
  // (the moment and whether it is past each followed, told as one: no reader sees the one without the other)
  @signals.start_batch()
  let ticking_was = self.ticking
  self.ticking = true
  self.clock.set(ms)
  if beat {
    self.beat.set(ms)
  }
  let marks = self.drawn_marks
  let old_len = marks.length()
  if old_len > 0 {
    let mut w = 0
    for i in 0..<old_len {
      let m = marks.unsafe_get(i)
      if self.alive_id(m.0) && m.2.watched() {
        if w != i {
          marks.unsafe_set(w, m)
        }
        w = w + 1
      }
    }
    if w < old_len {
      if w == 0 {
        marks.clear()
        marks.shrink_to_fit()
      } else {
        marks.truncate(w)
        marks.release_unused(placeholder=marks.unsafe_get(0))
      }
    }
    for i in 0..<w {
      let m = marks.unsafe_get(i)
      m.2.set(ms >= m.1)
    }
  }
  // (what it told, told as the batch ends: told by the clock)
  @signals.end_batch()
  self.ticking = ticking_was
}

///|
/// Whether what is drawn is drawn at or past moment `t` (Tree::drawn_at's: a frame's moment, an input's, the logic's
/// while it lays out), followed: told only as that comes to be so or not, never as the clock goes otherwise (a look that
/// changes at a moment, as it stands till then: a bar shown full till it starts to go, drawn as of the frame's own
/// moment, whatever the logic's is). The node's: one for each moment, let go with it or once nothing reads it.
pub fn View::drawn_past(self : View, t : Double) -> Bool {
  guard self.live() is Some(_) else { return false }
  let id = self.id()
  let marks = self.tree.drawn_marks
  let mut found : @signals.Signal[Bool]? = None
  for i in 0..<marks.length() {
    let m = marks.unsafe_get(i)
    if m.0 == id && m.1 == t {
      found = Some(m.2)
      break
    }
  }
  let cell = match found {
    Some(c) => c
    None => {
      let now = self.tree.clock.untracked()
      let c = @signals.signal(now >= t, same=fn(a, b) { a == b })
      marks.push((id, t, c))
      c
    }
  }
  cell.get()
}

///|
/// The tree's work timed by part, for whoever looks into a slow frame (mbui's ui: a hang's parts, journal.mbt): `now`
/// its clock (below 0 while nobody listens: nothing timed then) and `took` told each part and its ms. The parts: the
/// structures' changes done (what a show, a pick or a list's rows make and let go: the outermost of them, wherever it
/// runs, an input's handler or the frame), and of Tree::laid_out the bindings told, the layout, the placing with the
/// looks and the order, and the words measured (inside the layout's time, said apart). None: none timed.
pub fn Tree::timed_by(self : Tree, by : (() -> Double, (String, Double) -> Unit)?) -> Unit {
  self.timed = by
}

///|
/// A part of its work begins: the timing clock's now, below 0 where nothing is timed (Tree::part_ended).
fn Tree::part_began(self : Tree) -> Double {
  match self.timed {
    Some((now, _)) => now()
    None => -1.0
  }
}

///|
/// The part begun at `t0` (Tree::part_began) is done: who times it told it was `what` and how long.
fn Tree::part_ended(self : Tree, what : String, t0 : Double) -> Unit {
  guard t0 >= 0.0 else { return }
  if self.timed is Some((now, took)) {
    took(what, now() - t0)
  }
}

///|
/// `f`, a structure's change, done: timed as the tree's structures where it is the outermost.
fn Tree::structure_done(self : Tree, f : () -> Unit) -> Unit {
  let t0 = if self.structuring == 0 { self.part_began() } else { -1.0 }
  self.structuring += 1
  @signals.untracked(f)
  self.structuring -= 1
  self.part_ended("tree structures", t0)
}

///|
/// What it did so far.
pub fn Tree::work(self : Tree) -> Work {
  { ..self.work, again: self.work.again.copy() }
}

///|
/// How many nodes live.
pub fn Tree::alive(self : Tree) -> Int {
  // (let go: none, its root kept to answer none)
  if self.gone {
    return 0
  }
  self.nodes.length() - self.free.length()
}

///|
/// The whole tree let go: every node's scope stopped, what goes with it run, callbacks and measures dropped.
pub fn Tree::dispose(self : Tree) -> Unit {
  self.gone = true
  // (what follows the pointer held by nothing of the tree's nodes: let go with it, told nothing more)
  self.point_stopped()
  if self.nodes.length() > 0 && self.nodes[0].live {
    self.root().let_go()
  }
  self.drain_parked_garbage()
  self.unsettled_at = -1.0
  self.batch_owed_at = -1.0
  self.unsettled_clean = false
  self.answer_unsettled = false
  self.rest_book_clear()
  self.press_delay_clear()
  self.inputs_in.clear()
  self.inputs_at.clear()
  self.inputs_whole = false
  self.inputs_aux_clear()
  self.perf_aux_clear()
  self.cycle_readers_clear()
  self.drawn_marks.clear()
  self.looks_due.clear()
  self.places_due.clear()
  self.hits_place_due = false
  self.pointer_still = None
  self.pointer_again = false
  self.bindings_due.clear()
  self.after_bindings.clear()
  self.bindings = 0
  self.pulls_marked.clear()
  self.timeline.clear()
  self.draws_rev = self.draws_rev + 1
  self.draws_any_rev = self.draws_any_rev + 1
  self.order.clear()
  self.order_holder.clear()
  self.order_end.clear()
  self.order_of.clear()
  self.tops.clear()
  self.order_in.clear()
  self.order_whole = true
  // (a walk going on keeps what it walks with till it ends; none kept for the next, its room given back with it)
  self.walks = []
  self.changed.clear()
  self.composed.clear()
  self.hosting = -1
  self.modals.clear()
  self.backs.clear()
  self.forwards.clear()
  self.backing = None
  self.forwarding = None
  // (its nodes but the root and what they keep dropped, their room given back: the tree itself may never be let go of,
  // held by what its arrays were emptied of (moonc's native backend, moonbitlang/core#4611), each Tester's left with
  // all it held; its root kept, holding nothing and let go, for what is asked of it after: it answers none)
  if self.nodes.length() > 1 {
    self.nodes = [self.nodes[0]]
  }
  if self.nodes.length() > 0 {
    self.nodes[0].kids.clear()
  }
  self.free = []
  self.scrolls_at.clear()
  self.reused_slots.clear()
  self.shows_due.clear()
  self.focus_holds.clear()
  self.laid_waits.clear()
  self.afters.clear()
  self.held_tracks.clear()
  self.thumbs.clear()
}

///|
/// A node made in `self`, after what it holds already, made by `make` as its own (in its scope).
/// Made at `loc`, the place that asked for it; the outside of the part asked for at `made_for` where a library's part
/// makes it so (View::made_for, source.mbt).
/// Where `words_as_said`, its words and the words of all made in it are drawn and measured at the size they are said,
/// whatever the system's size of words (View::words_scale answers 1 there): words that are part of a mark drawn by its
/// points (a letter in a disc, a badge's `!`), as an icon is. Said as it is made, so all made in it after is made so
/// (what is made in it takes it from what it is made in); never said of a node made already.
#callsite(autofill(loc))
pub fn View::box(
  self : View,
  make : (View) -> Unit,
  made_for? : SourceLoc,
  words_as_said? : Bool = false,
  loc~ : SourceLoc,
) -> View {
  guard self.live() is Some(n) else { return self.tree.none() }
  let v = self.tree.made(self.at, words_as_said=words_as_said || n.words_as_said, loc~)
  match made_for {
    Some(l) => v.made_for(l) |> ignore
    None => ()
  }
  n.kids.push(v.at)
  if self.at == 0 {
    self.tree.top_last()
  }
  self.box_appended(v.at)
  // A structure runs its slot maker through box as a structural callback.
  if self.tree.sources && !n.slot {
    v.owning(fn() { v.make_with_read_diagnostics(make) })
  } else if self.tree.sources {
    v.owning(fn() { v.make_with_effect_diagnostics(make) })
  } else {
    v.owning_make(make)
  }
  v
}

///|
/// A structure's callback root box (View::show, pick, each): marked `structure_box` before `make` runs so a bare
/// single-child wrapper inside a Row forwards its child's row-shrink contract automatically.
fn View::structure_box(self : View, make : (View) -> Unit, loc~ : SourceLoc) -> View {
  guard self.live() is Some(n) else { return self.tree.none() }
  let v = self.tree.made(self.at, words_as_said=n.words_as_said, loc~)
  self.tree.nodes[v.at].structure_box = true
  n.kids.push(v.at)
  if self.at == 0 {
    self.tree.top_last()
  }
  self.box_appended(v.at)
  if self.tree.sources {
    v.owning(fn() { v.make_with_effect_diagnostics(make) })
  } else {
    v.owning_make(make)
  }
  self.tree.structure_row_sync_one(v.at)
  v
}

///|
/// What holds it, if anything does.
pub fn View::parent(self : View) -> View? {
  guard self.live() is Some(n) && n.parent >= 0 else { return None }
  Some(self.tree.handle(n.parent))
}

///|
/// The nodes it holds, in order.
pub fn View::kids(self : View) -> Array[View] {
  guard self.live() is Some(n) else { return [] }
  n.kids.map(fn(k) { self.tree.handle(k) })
}

///|
/// Whether it lives (not let go, its index not made again since).
pub fn View::alive(self : View) -> Bool {
  self.live() is Some(_)
}

///|
/// Who it is.
pub fn View::id(self : View) -> NodeId {
  { at: self.at, gen: self.gen }
}

///|
/// The moment of the change being made (an event's, a due thing's: Tree::cause_now; none, the logic's): where what it
/// tells starts, the same whatever frame takes it.
pub fn View::cause_at(self : View) -> Double {
  self.tree.cause_now()
}

///|
/// The moment the logic is at (Tree::logic_at), for what a node works out from the time.
pub fn View::logic_at(self : View) -> Double {
  self.tree.logic_at()
}

///|
/// The moment what is drawn is drawn at (Tree::drawn_at), for a look worked out from the time.
pub fn View::drawn_at(self : View) -> Double {
  self.tree.drawn_at()
}

///|
/// Where it is drawn, in the window (what holds it drawn off with it, its own offset with it), and how big (as big as
/// it and what holds it are drawn: View::scale): where a press finds it as where it is drawn. Held by no node from the
/// root (put by: View::park), nowhere, of no size.
pub fn View::rect(self : View) -> (Double, Double, Double, Double) {
  guard self.live() is Some(n) && self.tree.held_from_root(self.at) else { return (0.0, 0.0, 0.0, 0.0) }
  let (x, y, s) = self.tree.placed(self.at)
  (x, y, n.flex.width * s, n.flex.height * s)
}

///|
/// Where node `at` is drawn in the window and how big (its scale and its holders'), from the root down (Tree::projected):
/// a point of the window in its own terms is (x - its x) / its scale.
fn Tree::placed(self : Tree, at : Int, drawn? : Bool = false) -> (Double, Double, Double) {
  let (x, y, _, s) = self.projected(at, drawn~)
  (x, y, s)
}

///|
/// Something for a frame to do: what hosts it told as there first is.
fn Tree::marked(self : Tree) -> Unit {
  if !self.due {
    self.due = true
    // (the host is already being told: it will ask for a frame for everything marked by that telling too. Laying out
    // during the telling can clear `due` and mark it again; telling the host recursively would repeat that layout.)
    if !self.telling_due {
      self.telling_due = true
      while true {
        self.due_frame_taken = false
        (self.on_due)()
        // (a host that took a frame synchronously needs to hear of work left after that frame; a layout alone is not
        // a frame and does not consume the notification)
        if !self.due_frame_taken || !self.due {
          break
        }
      }
      self.telling_due = false
    }
  }
}

///|
/// Its layout to be done again: itself and every node up to the root (one marked before and not laid out since, its
/// holder's layout reused, is no sign the rest are). `within`: what it holds changed, not itself (its boxes put again),
/// so where it lays out alone it is laid out again from itself.
fn Tree::layout_marked_at(self : Tree, at : Int, within? : Bool = false) -> Unit {
  // (as a room is told, in its layout: in it alone, laid out there)
  if self.rooming >= 0 {
    self.room_marked_at(at)
    return
  }
  if !self.standing && !self.laying {
    self.unsettled_clean = false
  }
  if self.sources && !self.layout_due && self.layout_first < 0 {
    self.layout_first = at
  }
  self.layout_due = true
  // (what was laid out to be read no more where it stands)
  self.measured_gen = -1
  self.hits_bump()
  self.marked()
  let aux = self.perf_aux()
  aux.ox_rev = aux.ox_rev + 1
  let ep = aux.layout_mark_epoch
  let seen = aux.layout_mark_seen
  let mut i = at
  while i >= 0 {
    let n = self.nodes.unsafe_get(i)
    let stop_alone = (i != at || within) && n.alone && n.flex.laid_given()
    if !stop_alone && i < seen.length() && seen.unsafe_get(i) == ep {
      return
    }
    n.flex.dirty = true
    n.flex.pre_gen = -1
    // (in what lays out alone, laid out as big as it was asked before: laid out again from it, nothing above it)
    if stop_alone {
      // (once a pass however much under it is marked: what is made in it marks each node it makes)
      self.alone_due_push(aux, i)
      return
    }
    ensure_int_slot(seen, i)
    seen.unsafe_set(i, ep)
    i = n.parent
  }
}

///|
/// Node `at` laid out alone, nothing above it, as the layout of all of it lays it out over the rest in node `holder`
/// (absolute in it: a width said of it since, Tree::beside_widened): @flex.absolute_relaid, so it comes out the same
/// whichever of the two lays it out. Which compute it was, for Tree::walk to place by.
fn Tree::laid_over_alone(self : Tree, at : Int, holder : Int) -> Int {
  self.work.computes = self.work.computes + 1
  self.laids = self.laids + 1
  let g = @flex.absolute_relaid(self.nodes[holder].flex, self.nodes[at].flex)
  self.layout_marks_invalidate()
  g
}

///|
/// What lays out alone with something under it marked laid out again (Tree::layout_marked_at), laid out from it as it
/// was asked before (@flex.relayout), to be placed by as the rest is; before the layout of all of it, which keeps it as
/// it is unless what holds it asks it otherwise now.
fn Tree::alone_laid_out(self : Tree) -> Unit {
  self.flush_soft_min()
  // (by its index: one that what it holds asks to be laid out again (below) put after the rest, laid out in turn)
  while self.alone_at < self.alone_due.length() {
    let at = self.alone_due[self.alone_at]
    self.alone_at += 1
    self.alone_due_popped(at)
    let n = self.nodes[at]
    if n.live && n.flex.dirty {
      let mut anc_dirty = false
      // (in what is laid out nowhere (a page under the one on top, a pane switched off): not laid out at all, its change
      // kept (dirty) for when it shows, and laid out whole then with what holds it; what it holds otherwise laid out
      // alone for each change of it, for nothing seen, 2026-11-15: Home's lists under a chat, 295 nodes a change)
      let mut nowhere = false
      let mut p = n.parent
      let mut top = at
      while p >= 0 {
        top = p
        let pn = self.nodes[p]
        if !pn.slot && pn.flex.style.display == @flex.DisplayNone {
          nowhere = true
          break
        }
        if !pn.slot && pn.flex.dirty {
          anc_dirty = true
        }
        p = pn.parent
      }
      if nowhere || top != 0 {
        if top != 0 {
          let mut i = n.parent
          while i >= 0 {
            let m = self.nodes[i]
            if !m.slot {
              m.flex.dirty = true
            }
            i = m.parent
          }
        }
        continue
      }
      if !anc_dirty && n.flex.laid_given() {
        if n.flex.children.is_empty() && n.flex.measure is None {
          n.flex.dirty = false
        } else {
          self.work.computes = self.work.computes + 1
          self.laids = self.laids + 1
          @flex.relayout(n.flex)
          self.alone_laid.push((at, @flex.computes()))
        }
        self.layout_marks_invalidate()
        // (what it holds came out another size than it is counted: what holds it laid out again, from the nearest that
        // lays out alone above it as a change in it is (Tree::layout_marked_at), which measures it there)
        match self.alone_asks.get(at) {
          Some(ask) if ask() => {
            let mut i = n.parent
            while i >= 0 {
              let m = self.nodes[i]
              if !m.slot {
                m.flex.dirty = true
                if m.alone && m.flex.laid_given() {
                  self.alone_due.push(i)
                  break
                }
              }
              i = m.parent
            }
          }
          _ => ()
        }
      } else {
        // (no longer as it was asked, or what holds it already to be laid out: laid out with what holds it, by the
        // layout of all of it after this)
        let mut i = n.parent
        while i >= 0 {
          let m = self.nodes[i]
          if !m.slot {
            m.flex.dirty = true
            if m.alone && m.flex.laid_given() && !anc_dirty {
              self.alone_due.push(i)
              break
            }
          }
          i = m.parent
        }
      }
    }
  }
  self.alone_due.clear()
  self.alone_at = 0
  self.alone_marks_invalidate()
  // (what what was asked told meanwhile (a list's block measured as tall as it was counted, what shows under it worked
  // out by that) worked out once all of it is laid out, and laid out in this same pass)
  if !self.bindings_due.is_empty() {
    self.once_laid_out(fn() {  })
  }
}

///|
/// Node `at` changed what of it is drawn, or where (from itself on up): each that holds it, or it, grown about the
/// middle of what it draws (View::scale's Drawn) to work that out again and be placed again by it.
fn Tree::drawn_stale_from(self : Tree, at : Int) -> Unit {
  if !self.has_drawn_pivots() {
    return
  }
  let mut i = at
  while i >= 0 {
    let n = self.nodes[i]
    if n.look.pivot.drawn() && !n.drawn_stale {
      n.drawn_stale = true
      self.place_marked_at(i)
    }
    i = n.parent
  }
}

///|
/// Its instance to be made again.
fn Tree::look_marked_at(self : Tree, at : Int) -> Unit {
  let n = self.nodes[at]
  self.touched(at)
  if !n.look_due {
    n.look_due = true
    self.looks_due.push(at)
    self.marked()
  }
  // (whether it draws, as it changes: the middle of what each that holds it draws, it too)
  let draws = draws_of(n)
  if n.drew != draws {
    n.drew = draws
    self.drawn_stale_from(at)
  }
}

///|
/// Its place (how far it is drawn off, how opaque) to be worked out again, what it holds with it.
fn Tree::place_marked_at(self : Tree, at : Int, hits? : Bool = true) -> Unit {
  if !self.standing && !self.laying {
    self.unsettled_clean = false
  }
  if hits {
    self.hits_place_due = true
  }
  let n = self.nodes[at]
  self.touched(at, words=false)
  if !n.place_due {
    n.place_due = true
    self.places_due.push(at)
    self.hits_bump()
    self.marked()
  }
  // (where it is drawn off in what holds it, as it changes, whatever else of its place was told before: the middle of
  // what each that holds it draws, not its own)
  let ox = n.look.dx + n.moved.0 + n.flip_across.0
  let oy = n.look.dy + n.moved.1 + n.flip_in.0
  let sx = n.look.sx
  let sy = n.look.sy
  let prev = n.drawn_off
  if prev.0 != ox || prev.1 != oy || prev.2 != sx || prev.3 != sy {
    n.drawn_off = if ox == 0.0 && oy == 0.0 && sx == 0.0 && sy == 0.0 {
      zero_quad_d
    } else {
      (ox, oy, sx, sy)
    }
    self.drawn_stale_from(n.parent)
  }
}

///|
/// The order the nodes are drawn in to be made again (one made, let go or moved among its siblings).
fn Tree::order_marked(self : Tree) -> Unit {
  self.order_whole = true
  self.order_due = true
  self.hits_bump()
  self.marked()
}

///|
/// The order to be made again where node `at` holds something otherwise (one made in it, let go of, moved among what
/// it holds): from what holds it there (Tree::order_again), the rest as it is.
fn Tree::order_marked_in(self : Tree, at : Int) -> Unit {
  self.order_in.push(at)
  self.order_due = true
  self.hits_bump()
  self.marked()
}

///|
/// Node `at` (no slot) made in what node `h` lays out: put in the order by its own run where it goes, the rest of the
/// order as it was (Tree::order_spliced); else from `h` as any change there is (Tree::order_marked_in).
fn Tree::order_put_in(self : Tree, at : Int, h : Int) -> Unit {
  self.order_ins.push((at, h))
  self.order_due = true
  self.hits = self.hits + 1
  self.marked()
}

///|
/// Node `at` (of making `gen`) let go, held by `parent`: its run taken out of the order, the rest as it was
/// (Tree::order_spliced); else from what held it as any change there is.
fn Tree::order_taken_out(self : Tree, at : Int, gen : Int, parent : Int) -> Unit {
  self.order_outs.push((at, gen, parent))
  self.order_due = true
  self.hits = self.hits + 1
  self.marked()
}

///|
/// Whether node `at` is in the order as it is now, the node of that making there.
fn Tree::in_order(self : Tree, at : Int) -> Bool {
  let i = self.order_of[at]
  i >= 0 && i < self.order.length() && self.order[i] == at && self.order_gen[at] == self.nodes[at].gen
}

///|
/// Where the run of what node `at` holds in the order ends (it no slot, in the order; a slot, the last of what it holds
/// that is): none where none of it is.
fn Tree::order_run_end(self : Tree, at : Int) -> Int? {
  let n = self.nodes[at]
  if !n.slot {
    return if self.in_order(at) { Some(self.order_end[self.order_of[at]]) } else { None }
  }
  let mut i = n.kids.length() - 1
  while i >= 0 {
    match self.order_run_end(n.kids[i]) {
      Some(e) => return Some(e)
      None => ()
    }
    i = i - 1
  }
  None
}

///|
/// Where node `at`'s run goes in the order, and the place of what holds it there: after the run of what comes before it
/// in its slots, else just after what holds it. None where what holds it is the root (its children ordered by the
/// window's layers, Tree::kids_in_order) or not in the order.
fn Tree::order_place(self : Tree, at : Int) -> (Int, Int)? {
  let h = self.box_holder(at)
  guard h > 0 && self.in_order(h) else { return None }
  let mut c = at
  while true {
    let p = self.nodes[c].parent
    guard p >= 0 else { return None }
    let kids = self.nodes[p].kids
    let mut j = match kids.search(c) {
      Some(i) => i - 1
      None => return None
    }
    while j >= 0 {
      match self.order_run_end(kids[j]) {
        Some(e) => return Some((e, self.order_of[h]))
        None => ()
      }
      j = j - 1
    }
    if p == h {
      return Some((self.order_of[h] + 1, self.order_of[h]))
    }
    c = p
  }
  None
}

///|
/// The nodes made and let go since the order was last worked out put in it and taken out of it by their own runs, the
/// rest of the order moved past them as it was: no run of the order but theirs worked out, none copied. Whether it was
/// so: not where one let go is not in the order as its making, nor where one made has no place found in it (all of it
/// made again then).
fn Tree::order_spliced(self : Tree) -> Bool {
  // (a few alone: many made or let go at once (a page opened), what holds them made again once instead of each
  // splice moving all after it)
  guard self.order_ins.length() + self.order_outs.length() <= boxes_one_by_one_most else { return false }
  if !self.section_lists.is_empty() {
    for o in self.order_ins {
      let h = self.box_holder(o.0)
      if self.section_lists.contains(h) || self.section_lists.contains(o.1) {
        return false
      }
    }
    for o in self.order_outs {
      let mut h = o.2
      while h > 0 && self.nodes[h].slot {
        h = self.nodes[h].parent
      }
      if self.section_lists.contains(h) {
        return false
      }
    }
  }
  // (each made held by what is in the order, or by one made before it in this change: none by the root)
  for k, o in self.order_ins {
    let (at, _) = o
    guard self.nodes[at].live && !self.nodes[at].slot else { continue }
    let h = self.box_holder(at)
    let held_by_one_made = self.order_ins[:k].iter().any(fn(e) { e.0 == h })
    guard h > 0 && (self.in_order(h) || held_by_one_made) else { return false }
  }
  // (taken out first, each as it is in the order)
  for o in self.order_outs {
    let (at, gen, _) = o
    let i = self.order_of[at]
    guard i >= 0 && i < self.order.length() && self.order[i] == at && self.order_gen[at] == gen else { return false }
  }
  for o in self.order_outs {
    let (at, _, _) = o
    let p = self.order_of[at]
    if p < 0 {
      // (already removed as part of an enclosing ancestor's run earlier in this loop, e.g. a sibling `lives_with` tip
      // dropped during its ancestor's teardown)
      continue
    }
    let e = self.order_end[p]
    let d = e - p
    let hi = self.order_holder[p]
    for j in p..<e {
      let a = self.order[j]
      if self.order_of[a] == j {
        self.order_of[a] = -1
      }
    }
    let len = self.order.length()
    self.order_moved(e, len, 1, -d, e)
    self.order.truncate(len - d)
    self.order_holder.truncate(len - d)
    self.order_end.truncate(len - d)
    let mut j = hi
    while j >= 0 {
      self.order_end[j] = self.order_end[j] - d
      j = self.order_holder[j]
    }
  }
  // (then put in, each where it goes as what it is among is now; one made with another put in already with its run)
  for o in self.order_ins {
    let (at, _) = o
    guard self.nodes[at].live && !self.nodes[at].slot else { continue }
    if self.in_order(at) {
      continue
    }
    guard self.order_place(at) is Some((p, hi)) else {
      self.order_whole = true
      return true
    }
    let h = self.order[hi]
    self.order_new.clear()
    self.order_new_holder.clear()
    self.order_new_end.clear()
    self.ordered_keeping(at, hi, self.tops[h], p, p)
    let made = self.order_new.length()
    let len = self.order.length()
    for _ in 0..<made {
      self.order.push(-1)
      self.order_holder.push(-1)
      self.order_end.push(-1)
    }
    self.order_moved(len - 1, p - 1, -1, made, p)
    for k in 0..<made {
      self.order.unsafe_set(p + k, self.order_new.unsafe_get(k))
      self.order_holder.unsafe_set(p + k, self.order_new_holder.unsafe_get(k))
      self.order_end.unsafe_set(p + k, self.order_new_end.unsafe_get(k))
    }
    let mut j = hi
    while j >= 0 {
      self.order_end[j] = self.order_end[j] + made
      j = self.order_holder[j]
    }
  }
  true
}

///|
/// The order the nodes are drawn in made again (Tree::ordered): from each in it that holds what changed in it
/// (Tree::order_marked_in), what it holds put in its place and the rest moved past it, all of it where the root's
/// changed, where that is not known, or where more than a few did.
fn Tree::order_again(self : Tree) -> Unit {
  self.draws_rev = self.draws_rev + 1
  self.places_rev = self.places_rev + 1
  self.draws_any_rev = self.draws_any_rev + 1
  let n = self.nodes.length()
  while self.order_of.length() < n {
    self.order_of.push(-1)
    self.tops.push(-2)
    self.order_gen.push(-1)
    self.order_was.push(-1)
  }
  while self.order_changed.length() < n {
    self.order_changed.push(-1)
  }
  // (nodes made and let go by themselves, nothing else changed in it: their own runs put in and taken out, the rest as
  // it was, Tree::order_spliced; else what held each made again as any change there is)
  if !self.order_ins.is_empty() || !self.order_outs.is_empty() {
    let alone = !self.order_whole &&
      !self.order.is_empty() &&
      self.flights.length() == 0 &&
      self.order_in.is_empty()
    if alone && self.order_spliced() && !self.order_whole {
      self.order_ins.clear()
      self.order_outs.clear()
      return
    }
    for o in self.order_outs {
      self.order_in.push(o.2)
    }
    for o in self.order_ins {
      self.order_in.push(o.1)
    }
    self.order_ins.clear()
    self.order_outs.clear()
  }
  // (all of it while anything flies: what does drawn over the rest of its layer, out of what holds it, shared.mbt)
  let from = if self.order_whole || self.order.is_empty() || self.flights.length() > 0 {
    None
  } else {
    self.order_holders()
  }
  // (what holds each change, up to the root: what is not one of them, moved or not, holds what it held, its run of the
  // order kept as it was, Tree::order_from)
  if from is Some(_) {
    self.order_stamp = self.order_stamp + 1
    for r in self.order_in {
      let mut h = r
      while h >= 0 && h < n && self.order_changed[h] != self.order_stamp {
        self.order_changed[h] = self.order_stamp
        h = self.nodes[h].parent
      }
    }
  }
  self.order_whole = false
  self.order_in.clear()
  match from {
    Some(hs) => for h in hs {
      self.order_from(h)
    }
    None => {
      self.order.clear()
      self.order_holder.clear()
      self.order_end.clear()
      for i in 0..<n {
        self.tops[i] = -2
        self.order_of[i] = -1
      }
      self.ordered(0, -1, -1)
    }
  }
}

///|
/// What holds each change since the order was last worked out (Tree::order_in) there: the first of it in the order,
/// none held by another of them; none where that is the root's or more than a few (all of it again).
fn Tree::order_holders(self : Tree) -> Array[Int]? {
  let hs : Array[Int] = []
  let nodes = self.nodes
  let nlen = nodes.length()
  while self.order_changed.length() < nlen {
    self.order_changed.push(-1)
  }
  self.order_stamp = self.order_stamp + 1
  let stamp = self.order_stamp
  let order_changed = self.order_changed
  let order_of = self.order_of
  let of_len = order_of.length()
  let olen = self.order.length()
  let mut prev_r = -1
  for r in self.order_in {
    if r == prev_r {
      continue
    }
    prev_r = r
    // (let go of since: its going said by what held it as it went)
    guard r >= 0 && r < nlen else { continue }
    if order_changed.unsafe_get(r) == stamp || !nodes.unsafe_get(r).live {
      continue
    }
    let mut h = r
    let mut already = false
    while h > 0 && (nodes.unsafe_get(h).slot || h >= of_len || order_of.unsafe_get(h) < 0) {
      if order_changed.unsafe_get(h) == stamp {
        already = true
        break
      }
      order_changed.unsafe_set(h, stamp)
      h = nodes.unsafe_get(h).parent
    }
    if already {
      continue
    }
    // (held by nothing: in no order)
    guard h >= 0 else { continue }
    if order_changed.unsafe_get(h) == stamp {
      continue
    }
    guard h > 0 && h < of_len else { return None }
    let oh = order_of.unsafe_get(h)
    guard oh >= 0 && oh < olen && self.order.unsafe_get(oh) == h else { return None }
    order_changed.unsafe_set(h, stamp)
    if hs.length() >= 4 {
      return None
    }
    hs.push(h)
  }
  let firsts = hs.filter(fn(h) {
    let i = self.order_of[h]
    !hs.iter().any(fn(g) {
      let o = self.order_of[g]
      g != h && i >= o && i < self.order_end[o]
    })
  })
  // (the last in the order first: what one made again let go of is gone from it before one made earlier in it moves
  // all after it, each where it is then, an index let go of there and made again in another taken for none of its)
  firsts.sort_by(fn(a, b) { self.order_of[b].compare(self.order_of[a]) })
  Some(firsts)
}

///|
/// The order made again from node `h` in it (Tree::order_again): what it holds worked out again in its place, what
/// comes after it moved by as many as that is longer or shorter, what holds it ending that much later.
fn Tree::order_from(self : Tree, h : Int) -> Unit {
  let p = self.order_of[h]
  let e = self.order_end[p]
  let holder = self.order_holder[p]
  for j in p..<e {
    let at = self.order.unsafe_get(j)
    // (one let go of here whose index is another's now, put in the order already where that holds it: left where it is)
    if self.order_of[at] == j {
      self.order_of[at] = -1
    }
    self.order_was[at] = j
  }
  // (its run made again aside (`order_new`, from `p`), what of it holds no change since copied from where it is now,
  // the order left as it is till then: no copy made of the run, nor of what comes after it, Tree::ordered_keeping)
  self.order_new.clear()
  self.order_new_holder.clear()
  self.order_new_end.clear()
  self.ordered_keeping(h, holder, self.tops[h], p, e)
  let len = self.order.length()
  let made = self.order_new.length()
  let d = p + made - e
  // (what comes after it moved by as many as its run is longer or shorter, in place, from the end it moves towards;
  // what holds it ending that much later)
  if d > 0 {
    for _ in 0..<d {
      self.order.push(-1)
      self.order_holder.push(-1)
      self.order_end.push(-1)
    }
    self.order_moved(len - 1, e - 1, -1, d, e)
  } else if d < 0 {
    self.order_moved(e, len, 1, d, e)
    self.order.truncate(len + d)
    self.order_holder.truncate(len + d)
    self.order_end.truncate(len + d)
  }
  // (its run put in its place)
  for k in 0..<made {
    self.order.unsafe_set(p + k, self.order_new.unsafe_get(k))
    self.order_holder.unsafe_set(p + k, self.order_new_holder.unsafe_get(k))
    self.order_end.unsafe_set(p + k, self.order_new_end.unsafe_get(k))
  }
  if d != 0 {
    let mut j = holder
    while j >= 0 {
      self.order_end[j] = self.order_end[j] + d
      j = self.order_holder[j]
    }
  }
}

///|
/// The order from `from` until `until`, one at a time `step` (from its end where it moves on), past the run made again
/// (it ended at `e`), moved `d` on (Tree::order_from): what holds each there too where that is past the run, where what
/// it holds ends with it. (Each read and written unchecked: within the order, as long as it is moved to, its three
/// arrays as long as one another, each node it names one of the tree's.)
fn Tree::order_moved(self : Tree, from : Int, until : Int, step : Int, d : Int, e : Int) -> Unit {
  let order = self.order
  let holders = self.order_holder
  let ends = self.order_end
  let of = self.order_of
  let mut j = from
  while j != until {
    let at = order.unsafe_get(j)
    let hd = holders.unsafe_get(j)
    of.unsafe_set(at, j + d)
    order.unsafe_set(j + d, at)
    holders.unsafe_set(j + d, if hd >= e { hd + d } else { hd })
    ends.unsafe_set(j + d, ends.unsafe_get(j) + d)
    j = j + step
  }
}

///|
/// What a property is: what of the node it sets (as its own: a layout property, a paint property, a place property, or
/// words: layout's and paint's). Each property's own (View::width, View::ground...), not its caller's.
priv enum Phase {
  Layout
  Paint
  Place
  Both
  /// what it says it is (View::says): read out as asked, nothing laid out, placed or drawn again for it
  Said
}

///|
/// Initialize `b.watch` with non-generic `notify` and `on_marked` closures so generic `Tree::queued[T]` and
/// `View::bind[T]` do not monomorphize these closures per `T`.
fn Tree::bound_init(self : Tree, b : Bound) -> @signals.Watch {
  let w = @signals.watch(fn() {
    if b.live && !b.queued {
      self.pointer_binding_changed(b)
      b.queued = true
      // (when what it read was told changed: its cause's moment, whatever frame works it out)
      b.told_at = if self.handing {
        // (what the hand worked out again tells, of the moment it was worked out at: Tree::hand_now)
        self.hand_at
      } else {
        match self.time {
          Some(f) => f()
          None => self.logic
        }
      }
      b.by_clock = self.ticking || self.laying || self.handing
      self.bindings_due.push(b)
      self.marked()
      // (where things stand once the change that told it is told whole, a frame drawn after or none: placed then, where
      // something asks, View::laid_before_causes)
      self.settle_after_change(b.told_at)
    }
  })
  w.on_marked(fn() {
    if b.live && has_transition_marked() {
      let told = transition_marked()
      if !told.is_empty() {
        b.moved = match b.moved {
          Some(prev) => Some(prev + told)
          None => Some(told)
        }
      } else if !self.standing && !self.laying {
        self.unsettled_clean = false
      }
    } else if !self.standing && !self.laying {
      self.unsettled_clean = false
    }
    // (marked as an answer writes what it read: what it sets as it runs is the answer's)
    // (or, where only a transition moves its node, outside one, by no clock: its change at once, transition.mbt)
    if b.live &&
      (answering_now() ||
      (b.at >= 0 && !(self.ticking || (self.laying && !self.settling_unsettled) || self.handing) && !self.transition_gate(b.at))) {
      b.answered = true
    }
    if b.live && answering_depth.val > 0 && answer_held.val.is_empty() {
      self.answer_unsettled = true
    }
    if b.live && !b.marked {
      if !b.queued {
        b.by_clock = self.ticking || self.laying || self.handing
      }
      b.marked = true
      self.pulls_marked.push(b)
    }
  })
  b.watch = Some(w)
  w
}

///|
/// Non-generic stop closure for a `Bound` binding (shared by `Tree::queued[T]` and `View::bind[T]`).
fn Tree::bound_stop_fn(self : Tree, b : Bound) -> () -> Unit {
  fn() {
    if b.live {
      b.live = false
      b.run = bound_runs_not
      match b.watch {
        Some(w) => {
          b.watch = None
          self.bindings = self.bindings - 1
          w.stop()
        }
        None => ()
      }
    }
  }
}

///|
/// A binding's work out of `read`, followed: run now, and as what it read changes, marked stale and queued for the
/// next frame (Tree::frame runs the queue first), however often it changed meanwhile; there it is read anew and its
/// value handed to `then`. What stops it (it follows nothing, runs no more, and lets go of what it holds).
fn[T] Tree::queued(
  self : Tree,
  read : () -> T,
  then : (T) -> Unit,
  at? : Int = -1,
  moves_hits? : Bool = true,
  may_draw? : Bool = false,
  set_looks? : Bool = false,
) -> () -> Unit {
  // (its one state, every way it is run read from it: queued for a frame (told as a change ended), marked as what it
  // read changed (in a change's batch too: what asks at once pulls it), live; run once it is due, by any of them, and
  // done with all of them. One object with its watch: a node's bindings are made and let go with it, each object more
  // an allocation and a free of every node)
  let b : Bound = {
    at,
    moves_hits,
    may_draw,
    pointer_pass: -1,
    queued: false,
    marked: false,
    live: true,
    told_at: -1.0,
    by_clock: false,
    answered: false,
    moved: None,
    watch: None,
    run: bound_runs_not,
  }
  let w = self.bound_init(b)
  // Keep stack save/restore order in sync with fused `View::bind`.
  b.run = fn() {
    if !self.bound_run_preflight(b, w) {
      return
    }
    let scopes = b.moved
    b.moved = None
    bound_push_scopes(scopes)
    let reading_was = self.binding_reading
    self.binding_reading = at
    let v = if set_looks {
      let looks_was = self.looks_reading
      self.looks_reading = !moves_hits
      let v = w.read(read)
      self.looks_reading = looks_was
      v
    } else {
      w.read(read)
    }
    self.binding_reading = reading_was
    let was = self.cause_at
    self.cause_at = b.told_at
    b.told_at = -1.0
    let by_clock_was = self.bound_by_clock
    self.bound_by_clock = b.by_clock
    let answered_was = self.binding_answered
    self.binding_answered = b.answered
    b.answered = false
    self.binding_running = self.binding_running + 1
    // (untracked: what it sets read by nothing that reads now)
    let was_sub = @signals.set_active_sub(None)
    then(v)
    @signals.set_active_sub(was_sub) |> ignore
    self.bound_by_clock = by_clock_was
    self.binding_answered = answered_was
    self.binding_running = self.binding_running - 1
    self.cause_at = was
    bound_pop_scopes(scopes)
    self.change_ended()
  }
  (b.run)()
  self.bindings = self.bindings + 1
  self.bound_stop_fn(b)
}

///|
fn Tree::bound_run_preflight(self : Tree, b : Bound, w : @signals.Watch) -> Bool {
  b.queued = false
  b.marked = false
  // (at rest since it was told: nothing of it worked out again till it wakes, told anew then (View::rests))
  if !b.live || w.resting() {
    if b.live {
      w.touch()
    }
    b.moved = None
    return false
  }
  self.work.bindings_run += 1
  true
}

///|
fn bound_push_scopes(scopes : Array[Int]?) -> Unit {
  match scopes {
    Some(sc) => {
      for s in sc {
        transition_scopes.push(s)
      }
      transition_depth.val += 1
    }
    None => ()
  }
}

///|
fn bound_pop_scopes(scopes : Array[Int]?) -> Unit {
  match scopes {
    Some(sc) => {
      transition_depth.val -= 1
      for _ in sc {
        transition_scopes.unsafe_pop() |> ignore
      }
    }
    None => ()
  }
}

///|
/// What a binding let go of runs: nothing.
let bound_runs_not : () -> Unit = fn() {  }

///|
/// The bindings marked since (what they read changed, told or not: a change under way, in its batch, tells them as it
/// ends) worked out now, each once, where what they read did change (a computed read the same, not): what is asked at
/// once (View::laid_size, Tree::bring_to). Nothing else run: what shows, which is picked and what effects do wait for
/// the change's end; those not marked are not looked at.
fn Tree::pull(self : Tree) -> Unit {
  if self.pulls_marked.is_empty() {
    return
  }
  let t0 = if self.bindings_timing == 0 { self.part_began() } else { -1.0 }
  self.bindings_timing += 1
  while self.pulls_marked.length() > 0 {
    let marked = self.pulls_marked.copy()
    clear_bounds(self.pulls_marked)
    for b in marked {
      match b.watch {
        Some(w) if b.live && b.marked => {
          self.work.pulled = self.work.pulled + 1
          if w.changed_now() {
            (b.run)()
          } else {
            b.marked = false
            b.moved = None
          }
        }
        _ => ()
      }
    }
  }
  self.bindings_timing -= 1
  self.part_ended("tree bindings", t0)
}

///|
/// How many bindings the tree holds (each property bound By, while its node lives): for a test to see what is let go.
pub fn Tree::bindings_held(self : Tree) -> Int {
  self.bindings
}

///|
priv struct StructuredVal[T] {
  mut last : T?
  mut changes : Int
}

///|
/// A structure's binding (what shows, which is picked, which rows): `read` worked out as what it read changes, and
/// where it came out otherwise, `then` done then (the structure's change committed with the change that caused it, at
/// that change's moment: what it makes reads the state as it is then, what leaves starts leaving then), what had left
/// by that moment let go first. Layout, words and paint of what it makes wait for the frame. Run now with the target
/// it starts at, unless not `at_start` (as of its changes alone). What stops it.
/// A frame asked for each change, unless not `draws` (what it sets draws nothing: a pointer's shape, View::cursor).
fn[T : Eq] Tree::structured(
  self : Tree,
  read : () -> T,
  then : (T) -> Unit,
  at_start? : Bool = true,
  draws? : Bool = true,
) -> () -> Unit {
  // (its work done once for every type it reads, by the count of the times what it read came out otherwise: each read
  // compared with the one before here alone, `then` given what was read last, the read that told it, as it is done at
  // once after it (Tree::structured_by). Compiled as one, not once a type: 385 of them were 15 MB of a program's C)
  let cell : StructuredVal[T] = { last: None, changes: 0 }
  self.structured_by(
    fn() {
      let v = read()
      let changed = match cell.last {
        Some(prev) => !(prev == v)
        None => true
      }
      if changed {
        cell.last = Some(v)
        cell.changes = cell.changes + 1
      }
      cell.changes
    },
    fn(_) {
      guard cell.last is Some(v) else { return }
      then(v)
    },
    at_start~,
    draws~,
  )
}

///|
priv struct StructuredState {
  mut live : Bool
  mut has_last : Bool
  mut last : Int
  mut moved : Array[Int]?
  mut watch : @signals.Watch?
  mut queued : Bool
}

///|
/// Settles a `Tree::structured_by` watch quietly at the end of an answer (`answering.mbt`). Called lazily from
/// `answer_marked` only when the watch was marked during `answering_depth > 0`.
fn Tree::structured_settle(
  self : Tree,
  st : StructuredState,
  read : () -> Int,
  then : (Int) -> Unit,
  draws : Bool,
) -> Unit {
  st.queued = false
  guard st.live && st.watch is Some(w) else { return }
  guard !self.gone else { return }
  self.at_cause(fn() {
    guard st.live else { return false }
    let v = w.read(read)
    // (settled as an answer: what it was marked within is done with)
    st.moved = None
    if !st.has_last || st.last != v {
      st.has_last = true
      st.last = v
      if st.live {
        self.structure_done(fn() {
          let was = answered.val
          answered.val = true
          then(v)
          answered.val = was
        })
      }
      draws
    } else {
      false
    }
  })
}

///|
/// Tree::structured's work, of what is read counted by its changes
fn Tree::structured_by(
  self : Tree,
  read : () -> Int,
  then : (Int) -> Unit,
  at_start~ : Bool,
  draws~ : Bool,
) -> () -> Unit {
  let st : StructuredState = {
    live: true,
    has_last: false,
    last: 0,
    // (the transitions told as what it reads was marked, kept for its next run whenever that comes: transition.mbt)
    moved: None,
    // (the watch reads anew as it is told; let go as it stops)
    watch: None,
    queued: false,
  }
  let w = @signals.watch(fn() {
    guard st.live && st.watch is Some(w) else { return }
    // (the tree let go, or being so (Tree::dispose: what its nodes' going writes tells the watches of those not let go
    // yet): nothing more made in it. What one made then was held by a node already gone, so never let go, its
    // bindings told on by what outlives the tree (an app's state) and read against nodes that are no more)
    guard !self.gone else { return }
    // (told while an answer is: a watch woken from rest tells as it wakes, answering.mbt)
    let quiet = answering_depth.val > 0
    // (read and done as of one moment, the change's that told it: what the read works out at the cause's moment is
    // of the same moment the change is committed at)
    self.at_cause(fn() {
      // (still bound once what was due by then is settled: one let go then reads nothing more, follows nothing again)
      guard st.live else { return false }
      let v = w.read(read)
      // (what this read was marked within is its own, whether it changes what is made or not: never left for a later run)
      let scopes = st.moved
      st.moved = None
      if !st.has_last || st.last != v {
        st.has_last = true
        st.last = v
        if st.live {
          self.structure_done(fn() {
            let was = answered.val
            answered.val = was || quiet
            match scopes {
              Some(s) => transition_again(s, fn() { then(v) })
              None => then(v)
            }
            answered.val = was
          })
        }
        draws
      } else {
        false
      }
    })
  })
  st.watch = Some(w)
  // (marked as it is told by an answer: settled as that ends; closure created lazily only when marked during an answer)
  w.on_marked(fn() {
    if answering_depth.val > 0 {
      if answer_held.val.is_empty() {
        self.answer_unsettled = true
      }
      if !st.queued {
        st.queued = true
        answer_marked.push((self, fn() { self.structured_settle(st, read, then, draws) }))
      }
    }
    // (marked inside a transition: its next run is that transition's, run when it may)
    let told = transition_marked()
    if !told.is_empty() {
      st.moved = match st.moved {
        Some(m) => Some(m + told)
        None => Some(told)
      }
    } else if !self.standing && !self.laying {
      self.unsettled_clean = false
    }
  })
  let v = w.read(read)
  st.has_last = true
  st.last = v
  let stop = fn() {
    st.live = false
    st.watch = None
    st.moved = None
    w.stop()
  }
  if !at_start {
    return stop
  }
  // (one change, as each after it is: Tree::at_cause)
  self.committing += 1
  let held_was = answer_held.val
  cause_open.val += 1
  @signals.start_batch()
  self.structure_done(fn() { then(v) })
  @signals.end_batch()
  cause_open.val -= 1
  answer_held.val = held_was
  self.committing -= 1
  self.modals_settled()
  if self.committing == 0 && self.cause_at < 0.0 {
    self.pairs_after(self.logic)
  }
  self.change_ended()
  stop
}

///|
/// `f` done as of the moment of the change being committed (the one being committed, else the host's now): the tree
/// brought there first (what had left by then let go), that moment its cause's for all `f` reads and does; what is
/// marked taken where `f` says it changed something.
fn Tree::at_cause(self : Tree, f : () -> Bool) -> Unit {
  let at = if self.cause_at >= 0.0 {
    self.cause_at
  } else {
    match self.time {
      Some(now) => now()
      None => self.logic
    }
  }
  self.advance_logic(at)
  // What was due has finished. Advancing the drawing clock can notify bindings too: tell it with the structure's
  // change, so a child already queued by the new data cannot run before its parent has had the chance to let it go.
  let held_was = answer_held.val
  cause_open.val += 1
  @signals.start_batch()
  self.advance_clock(at)
  let was = self.cause_at
  self.cause_at = at
  self.committing += 1
  // (one change, as an event is: what it writes told once all of it is written, never what follows it running
  // between two of its writes and seeing half of it)
  let changed = f()
  // (committed inside another's commit, its flush under way: what this one told run by that flush in its turn, not in
  // one nested in it, so that the structures one change marks are as deep on the stack at 400 as at 2; that one's end
  // still comes once all of them are told, flush_nested_wbtest)
  let in_turn = self.committing > 1
  if in_turn {
    @signals.end_batch_in_turn()
  } else {
    @signals.end_batch()
  }
  cause_open.val -= 1
  // (an answer told in it: held till it is told whole, what that told made at once, answering.mbt; told in turn, not
  // yet: held till the flush telling it is over, as it was while that flush ran nested in this one)
  if in_turn && answer_held.val.length() > held_was.length() {
    // (only what this change held let go: another's put back before it is not set again)
    let mine = answer_held.val.filter(fn(e) {
      !held_was.iter().any(fn(w) { physical_equal(w.0, e.0) && w.1 == e.1 })
    })
    @signals.after_flush(fn() {
      answer_held.val = answer_held.val.filter(fn(e) {
        !mine.iter().any(fn(m) { physical_equal(m.0, e.0) && m.1 == e.1 })
      })
    })
  } else {
    answer_held.val = held_was
  }
  self.committing -= 1
  self.modals_settled()
  self.cause_at = was
  // (paired once all of the change it is of is committed: shared.mbt)
  self.change_ended()
  if was < 0.0 {
    self.pairs_after(at)
    // (what a still pointer is over, owed as of this moment with what else the changes of it owe: worked out once,
    // before anything of another moment, an event or a frame, Tree::withins_owed_now)
    self.sights_now()
  }
  if changed {
    self.marked()
  }
  // (where things stand once the change it is of is told whole, for the next: Tree::settle_after_change)
  self.settle_after_change(at)
}

///|
/// A property of a node bound to what says it (View::bind: its one binding, one bound again let go of first), by name:
/// two that set the same thing two ways one binding (Width: View::width in points, View::width_share as a share;
/// Words: View::words, View::words_runs), any other its own, so that one bound never lets go of another's.
priv enum Prop {
  Width
  Height
  Padding
  Margin
  Row
  Grow
  Ground
  Alpha
  Offset
  Words
  RunsSet
  RunsInk
  RunsPressed
  RunsPicked
  RunsMarks
  Over
  Shift
  MovedBy
  Presses
  Modal
  Shapes
  Tint
  Radius
  Glass
  AdaptiveInk
  Says
  Hides
  Focusable
  TabStop
  Cursor
  Basis
  Ink
  Shadow
  MaxWidth
  MaxHeight
  WordsLook
  AllowEllipsis
  Shrink
  Gap
  Wraps
  WrapsLeast
  Shorter
  MinWidth
  LinesUp
  LiesAlong
  Scale
  DrawnAs
  OverAll
  Stacked
  MovesWindow
  KeepsHeld
  Clips
  BoundsInput
  OverScrim
  Measured
  WordsCentered
  EllipsisPast
  Points
  Picture
  Drop
  Fits
  OneOf
  FitWhole
  FitKeeps
  Turn
  Lines
  Fades
  Stretch
  Opens
  CutsSoftly
  DrawnOff
  GroundDrawn
  MinHeight
  Aspect
  Nowhere
  Edge
  Image
  ImageFor
  ImageCover
  ImageContain
  ImageCoverAt
  ImageFade
  ImageIn
  Corners
  Bones
  BoneWhole
  Comes
  GoneEmpty
  FillsAcross
  WordsBreaks
  WordsHalo
  WordsEdge
  GlyphsBy
  InUse
  FlipIn
  ClipsPast
  LaysAnew
  DefaultPress
  GroundOver
  Ring
  FocusRing
  BesideOf
  EdgeDashed
  Notch
  ShadowOut
  CutAcross
  Magnifies
  Sticky
  Reveals
  TakesUnseen
  Rects
  WordsOptical
  WordsTabular
  ContentLens
  CutMiddle
  QuietCycles
  ClipOut
}

///|
/// A property by its name, as a node's sources say it (source.mbt): what `derive(Show)` wrote.
impl Show for Prop with output(self, logger) {
  logger.write_string(
    match self {
      Width => "Width"
      Height => "Height"
      Padding => "Padding"
      Margin => "Margin"
      Row => "Row"
      Grow => "Grow"
      Ground => "Ground"
      Alpha => "Alpha"
      Offset => "Offset"
      Words => "Words"
      RunsSet => "RunsSet"
      RunsInk => "RunsInk"
      RunsPressed => "RunsPressed"
      RunsPicked => "RunsPicked"
      RunsMarks => "RunsMarks"
      Over => "Over"
      Shift => "Shift"
      MovedBy => "MovedBy"
      Presses => "Presses"
      Modal => "Modal"
      Shapes => "Shapes"
      Tint => "Tint"
      Radius => "Radius"
      Glass => "Glass"
      AdaptiveInk => "AdaptiveInk"
      Says => "Says"
      Hides => "Hides"
      Focusable => "Focusable"
      TabStop => "TabStop"
      Cursor => "Cursor"
      Basis => "Basis"
      Ink => "Ink"
      Shadow => "Shadow"
      MaxWidth => "MaxWidth"
      MaxHeight => "MaxHeight"
      WordsLook => "WordsLook"
      AllowEllipsis => "AllowEllipsis"
      Shrink => "Shrink"
      Gap => "Gap"
      Wraps => "Wraps"
      WrapsLeast => "WrapsLeast"
      Shorter => "Shorter"
      MinWidth => "MinWidth"
      LinesUp => "LinesUp"
      LiesAlong => "LiesAlong"
      Scale => "Scale"
      DrawnAs => "DrawnAs"
      OverAll => "OverAll"
      Stacked => "Stacked"
      MovesWindow => "MovesWindow"
      KeepsHeld => "KeepsHeld"
      Clips => "Clips"
      BoundsInput => "BoundsInput"
      OverScrim => "OverScrim"
      Measured => "Measured"
      WordsCentered => "WordsCentered"
      EllipsisPast => "EllipsisPast"
      Points => "Points"
      Picture => "Picture"
      Drop => "Drop"
      Fits => "Fits"
      OneOf => "OneOf"
      FitWhole => "FitWhole"
      FitKeeps => "FitKeeps"
      Turn => "Turn"
      Lines => "Lines"
      Fades => "Fades"
      Stretch => "Stretch"
      Opens => "Opens"
      CutsSoftly => "CutsSoftly"
      DrawnOff => "DrawnOff"
      GroundDrawn => "GroundDrawn"
      MinHeight => "MinHeight"
      Aspect => "Aspect"
      Nowhere => "Nowhere"
      Edge => "Edge"
      Image => "Image"
      ImageFor => "ImageFor"
      ImageCover => "ImageCover"
      ImageContain => "ImageContain"
      ImageCoverAt => "ImageCoverAt"
      ImageFade => "ImageFade"
      ImageIn => "ImageIn"
      Corners => "Corners"
      Bones => "Bones"
      BoneWhole => "BoneWhole"
      Comes => "Comes"
      GoneEmpty => "GoneEmpty"
      FillsAcross => "FillsAcross"
      WordsBreaks => "WordsBreaks"
      WordsHalo => "WordsHalo"
      WordsEdge => "WordsEdge"
      GlyphsBy => "GlyphsBy"
      InUse => "InUse"
      FlipIn => "FlipIn"
      ClipsPast => "ClipsPast"
      LaysAnew => "LaysAnew"
      DefaultPress => "DefaultPress"
      GroundOver => "GroundOver"
      Ring => "Ring"
      FocusRing => "FocusRing"
      BesideOf => "BesideOf"
      EdgeDashed => "EdgeDashed"
      Notch => "Notch"
      ShadowOut => "ShadowOut"
      CutAcross => "CutAcross"
      Magnifies => "Magnifies"
      Sticky => "Sticky"
      Reveals => "Reveals"
      TakesUnseen => "TakesUnseen"
      Rects => "Rects"
      WordsOptical => "WordsOptical"
      WordsTabular => "WordsTabular"
      ContentLens => "ContentLens"
      CutMiddle => "CutMiddle"
      QuietCycles => "QuietCycles"
      ClipOut => "ClipOut"
    },
  )
}

///|
/// Whether what it sets (at `phase`) may change what a point lands on (Tree::target_in's walk of what takes input:
/// where each is laid out, placed, scaled and drawn off, what bounds input, what takes presses or keeps them from what
/// is under it): so a way it reads as it goes says its end a moment that is found again at (View::hand_at_end).
/// Every property laid out (`Layout`, `Both`: its size, its place in what holds it, whether it is laid out at all);
/// of the rest, Offset, Shift, MovedBy, Scale (where it is drawn and how big: n.lx, n.ly, n.ls), DrawnOff, BoundsInput,
/// Presses, Modal, OverAll, Stacked, MovesWindow. None of the others: how it looks alone, which the walk does not read
/// (Alpha, Fades, Turn, Stretch, CutsSoftly, GroundDrawn of `Place`: a turned or stretched node is found where it is
/// unturned and unstretched; every `Paint` one but BoundsInput, Clips among them: what bounds input is BoundsInput,
/// though `Prop::may_draw` can still shift an ancestor scaled about `Pivot::Drawn` / `Pivot::DrawnSide` via `draws_of`,
/// handled in `Tree::has_withins_work`; what is said, `Said`). So not by phase alone: `Place` holds both kinds, `Paint` one that moves hits.
fn Prop::moves_hits(self : Prop, phase : Phase) -> Bool {
  match phase {
    Layout | Both => true
    _ =>
      match self {
        Offset | Shift | MovedBy | FlipIn | Scale | DrawnOff | BoundsInput | Presses | TakesUnseen | Modal | OverAll | Stacked | MovesWindow | BesideOf | Sticky =>
          true
        _ => false
      }
  }
}

///|
/// Whether changing this property can flip `draws_of(n)` and thus call `drawn_stale_from` to shift an ancestor scaled
/// about `Pivot::Drawn` / `Pivot::DrawnSide` (Tree::has_withins_work). Matches every `Paint` field read by `draws_of`.
fn Prop::may_draw(self : Prop) -> Bool {
  match self {
    Ground | GroundOver | Edge | Ring | Image | Rects | Shapes | Lines | Picture => true
    _ => false
  }
}

///|
/// Its place among the properties: what the node's table of them keeps it by, an Int (its derived hash a Hasher made for
/// each look in it, and every binding said, Is or By, looks there).
fn Prop::ord(self : Prop) -> Int {
  match self {
    Width => 0
    Height => 1
    Padding => 2
    Margin => 3
    Row => 4
    Grow => 5
    Ground => 6
    Alpha => 7
    Offset => 8
    Words => 9
    RunsSet => 10
    RunsInk => 11
    RunsPressed => 12
    RunsPicked => 13
    Over => 14
    Shift => 15
    MovedBy => 16
    Presses => 17
    Modal => 18
    Shapes => 19
    Tint => 20
    Radius => 21
    Glass => 22
    Says => 23
    Hides => 24
    Focusable => 25
    TabStop => 26
    Cursor => 27
    Basis => 28
    Ink => 29
    Shadow => 30
    MaxWidth => 31
    MaxHeight => 32
    WordsLook => 33
    AllowEllipsis => 34
    Shrink => 35
    Gap => 36
    Wraps => 37
    WrapsLeast => 38
    Shorter => 39
    MinWidth => 40
    LinesUp => 41
    LiesAlong => 42
    Scale => 43
    DrawnAs => 44
    OverAll => 45
    Stacked => 46
    MovesWindow => 47
    KeepsHeld => 48
    Clips => 49
    BoundsInput => 50
    OverScrim => 51
    Measured => 52
    WordsCentered => 53
    GlyphsBy => 86
    InUse => 88
    LaysAnew => 89
    EllipsisPast => 54
    WordsBreaks => 87
    WordsHalo => 90
    DefaultPress => 91
    FlipIn => 94
    ClipsPast => 95
    WordsEdge => 92
    Points => 55
    Picture => 56
    Drop => 57
    Fits => 58
    FitWhole => 59
    Turn => 60
    Lines => 61
    Fades => 62
    Stretch => 63
    Opens => 64
    CutsSoftly => 65
    DrawnOff => 66
    GroundDrawn => 67
    MinHeight => 68
    Aspect => 69
    Nowhere => 70
    Edge => 71
    Image => 72
    ImageFor => 73
    ImageCover => 74
    ImageContain => 75
    ImageFade => 76
    ImageIn => 77
    ImageCoverAt => 85
    Corners => 78
    Bones => 79
    BoneWhole => 80
    Comes => 81
    GoneEmpty => 82
    FillsAcross => 83
    OneOf => 84
    RunsMarks => 89
    GroundOver => 91
    Ring => 92
    FocusRing => 93
    BesideOf => 97
    EdgeDashed => 94
    Notch => 98
    ShadowOut => 99
    CutAcross => 100
    Magnifies => 101
    Sticky => 102
    Reveals => 103
    TakesUnseen => 104
    Rects => 105
    WordsOptical => 106
    WordsTabular => 107
    ContentLens => 108
    AdaptiveInk => 109
    FitKeeps => 110
    CutMiddle => 111
    QuietCycles => 112
    ClipOut => 113
  }
}

///|
/// Properties set together on one node (View::sets_together): each set as what sets them says it now (Is), all of them
/// set again in one binding as what that read changes; one bound again by another (By or Is) is theirs no more, and the
/// binding goes with the last of them. Which are theirs: a bit each, by its Prop::ord (two words: up to 128); which
/// were theirs and are no more (`gone_*`: never taken again).
priv struct SetsTogether {
  at : Int
  gen : Int
  /// whether it is setting them the first time (each it sets taken as its), else again (those still its, and one it
  /// sets for the first time that nothing else binds and that was never its)
  mut first : Bool
  mut owned_lo : Int64
  mut owned_hi : Int64
  mut gone_lo : Int64
  mut gone_hi : Int64
  mut left : Int
  mut stop : () -> Unit
}

///|
fn SetsTogether::owns(self : SetsTogether, k : Int) -> Bool {
  if k < 64 {
    (self.owned_lo & (1L << k)) != 0L
  } else {
    (self.owned_hi & (1L << (k - 64))) != 0L
  }
}

///|
/// Whether property `k` was its and is no more (bound by another).
fn SetsTogether::gone(self : SetsTogether, k : Int) -> Bool {
  if k < 64 {
    (self.gone_lo & (1L << k)) != 0L
  } else {
    (self.gone_hi & (1L << (k - 64))) != 0L
  }
}

///|
/// Property `k` its (set by it for the first time), or no more its (bound by another, or the node let go: never its
/// again): the binding stopped with the last of them.
fn SetsTogether::own(self : SetsTogether, k : Int, on : Bool) -> Unit {
  if on == self.owns(k) {
    return
  }
  if k < 64 {
    self.owned_lo = self.owned_lo ^ (1L << k)
    if !on {
      self.gone_lo = self.gone_lo | (1L << k)
    }
  } else {
    self.owned_hi = self.owned_hi ^ (1L << (k - 64))
    if !on {
      self.gone_hi = self.gone_hi | (1L << (k - 64))
    }
  }
  self.left = self.left + (if on { 1 } else { -1 })
  if !on && self.left == 0 {
    (self.stop)()
  }
}

///|
// kept across runs: set only while View::sets_together sets what it sets, put back as it ends
let setting_together : Ref[SetsTogether?] = Ref(None)

///|
/// What `set` sets on this node (its properties, each said Is: View::width and the like) out of what `read` says, set
/// together: now, and again, all of them, in the frame after what `read` read changed, where it came out otherwise
/// (Tree::queued): one binding for all, where each bound By is a binding of its own (a style: what it says changes with
/// the theme alone). One it sets for the first time only later is its from then as one set the first time is, where
/// nothing else binds it (By) and it was never its before; one set once by another with Is leaves nothing on the node,
/// so it is taken so too (the later said wins). One bound again afterwards, by another, is that one's and set by this
/// no more (By or Is: never taken again); one it sets no more stays as it last set it (what it is then is the caller's
/// to set). Once none is its (none set the first time, or all bound by others) the binding is let go. What `set` sets
/// on another node is set alone, once.
pub fn[T : Eq] View::sets_together(self : View, read : () -> T, set : (T) -> Unit) -> View {
  guard self.live() is Some(_) else { return self }
  self.mark_structure_own()
  let g : SetsTogether = {
    at: self.at,
    gen: self.gen,
    first: true,
    owned_lo: 0L,
    owned_hi: 0L,
    gone_lo: 0L,
    gone_hi: 0L,
    left: 0,
    stop: fn() {  },
  }
  let last : Ref[T?] = Ref(None)
  let stop = self.tree.queued(at=self.at, read, fn(v) {
    match last.val {
      Some(prev) if prev == v => return
      _ => ()
    }
    last.val = Some(v)
    let n = self.tree.nodes[g.at]
    if !n.live || n.gen != g.gen {
      return
    }
    let was = setting_together.val
    setting_together.val = Some(g)
    set(v)
    setting_together.val = was
    g.first = false
  })
  if g.left == 0 {
    stop()
  } else {
    g.stop = stop
  }
  self
}

///|
/// Property `prop` of the node (its one binding: one bound before is let go), set by `apply`: once, or as what it
/// reads changes (Tree::queued: as the frame takes it), set again only if it came out otherwise than it last did,
/// marking what its phase does again. Said at `loc` (kept where the tree keeps that: source.mbt).
fn[T : Eq] View::bind(
  self : View,
  prop : Prop,
  live : Live[T],
  phase : Phase,
  apply : (T) -> Unit,
  loc~ : SourceLoc,
) -> Unit {
  guard self.live() is Some(n) else { return }
  self.mark_structure_own()
  match n.source {
    Some(s) => s.said[prop.ord()] = (prop, loc)
    None => ()
  }
  let tree = self.tree
  tree.said_count += 1
  let at = self.at
  // (set among others set together on this node, View::sets_together: again, only while it is theirs)
  let together = match (live, setting_together.val) {
    (Is(_), Some(g)) if g.at == at && g.gen == self.gen => Some(g)
    _ => None
  }
  let moves_hits = prop.moves_hits(phase)
  match (together, live) {
    (Some(g), Is(v)) if !g.first => {
      if g.owns(prop.ord()) {
        apply(v)
        tree.bound_marked(at, phase, moves_hits~)
        return
      }
      // (one it sets for the first time now: taken as one set the first time is, below, where nothing binds it and it
      // was never its; else left)
      if g.gone(prop.ord()) || n.prop_has(prop.ord()) {
        return
      }
    }
    _ => ()
  }
  n.prop_stop(prop.ord())
  match live {
    Is(v) => {
      apply(v)
      tree.bound_marked(at, phase, moves_hits~)
      match together {
        Some(g) => {
          let k = prop.ord()
          g.own(k, true)
          n.prop_set(k, fn() { g.own(k, false) })
        }
        None => ()
      }
    }
    By(f) => {
      let last : Ref[T?] = Ref(None)
      let gen = self.gen
      // (read so that a way it reads as it goes says its end a moment what is under a still pointer is found again at
      // only where what it sets may move that: Prop::moves_hits)
      // (each binding says it for itself: one run inside another's run is its own)
      // Fused with `Tree::queued` using non-generic `bound_init`/`bound_stop_fn` to eliminate one inner `then`
      // closure allocation and one indirect call per property binding on mount, update, and teardown.
      let b : Bound = {
        at,
        moves_hits,
        may_draw: prop.may_draw(),
        pointer_pass: -1,
        queued: false,
        marked: false,
        live: true,
        told_at: -1.0,
        by_clock: false,
        answered: false,
        moved: None,
        watch: None,
        run: bound_runs_not,
      }
      let w = tree.bound_init(b)
      // Keep stack save/restore order in sync with `Tree::queued`.
      b.run = fn() {
        if !tree.bound_run_preflight(b, w) {
          return
        }
        let scopes = b.moved
        b.moved = None
        bound_push_scopes(scopes)
        let reading_was = tree.binding_reading
        tree.binding_reading = at
        let looks_was = tree.looks_reading
        tree.looks_reading = !moves_hits
        let v = w.read(f)
        tree.looks_reading = looks_was
        tree.binding_reading = reading_was
        let was = tree.cause_at
        tree.cause_at = b.told_at
        b.told_at = -1.0
        let by_clock_was = tree.bound_by_clock
        tree.bound_by_clock = b.by_clock
        let answered_was = tree.binding_answered
        tree.binding_answered = b.answered
        b.answered = false
        tree.binding_running = tree.binding_running + 1
        let was_sub = @signals.set_active_sub(None)
        let n = tree.nodes[at]
        if n.live && n.gen == gen {
          let work = tree.work
          work.bound = work.bound + 1
          let changed = match last.val {
            Some(prev) => !(prev == v)
            None => true
          }
          if changed {
            last.val = Some(v)
            apply(v)
            tree.bound_marked(at, phase, moves_hits~)
            if tree.binding_answered && !(phase is Said) {
              tree.answer_mark(at)
            }
          } else {
            work.same = work.same + 1
          }
        }
        @signals.set_active_sub(was_sub) |> ignore
        tree.bound_by_clock = by_clock_was
        tree.binding_answered = answered_was
        tree.binding_running = tree.binding_running - 1
        tree.cause_at = was
        bound_pop_scopes(scopes)
        tree.change_ended()
      }
      (b.run)()
      tree.bindings = tree.bindings + 1
      n.prop_set(prop.ord(), tree.bound_stop_fn(b))
    }
  }
}

///|
/// What a property of node `at` set again marks, by its phase (View::bind).
fn Tree::bound_marked(self : Tree, at : Int, phase : Phase, moves_hits? : Bool = true) -> Unit {
  match phase {
    Layout => self.layout_marked_at(at)
    Paint => self.look_marked_at(at)
    Place => self.place_marked_at(at, hits=moves_hits)
    Both => {
      self.layout_marked_at(at)
      self.look_marked_at(at)
    }
    Said => {
      // (what it is, whether it is hidden: it read out again, and what holds it, as it may come or go from what is read
      // out there)
      self.said_marked(at, state=true, kids=true)
      self.marked()
    }
  }
}

///|
/// Mark a single live node dirty for paint so its cached block and ride repaint on the next frame.
pub fn Tree::repaint_node(self : Tree, id : NodeId) -> Unit {
  if self.alive_id(id) {
    self.look_marked_at(id.at)
  }
}

///|
/// Its width (points; None: as its content and its holder make it).
#callsite(autofill(loc))
pub fn View::width(self : View, w : Live[Double?], loc~ : SourceLoc) -> View {
  self.bind(loc~, Width, w, Layout, fn(w) {
    self.tree.nodes[self.at].flex.style.set_width(match w {
      Some(w) => Pt(w)
      None => Auto
    })
    // (words as wide as said: not held to their column's width)
    self.tree.capped_applied(self.at)
  })
  self
}

///|
/// Its height (points; None: as its content and its holder make it).
#callsite(autofill(loc))
pub fn View::height(self : View, h : Live[Double?], loc~ : SourceLoc) -> View {
  self.bind(loc~, Height, h, Layout, fn(h) {
    self.tree.nodes[self.at].flex.style.set_height(match h {
      Some(h) => Pt(h)
      None => Auto
    })
  })
  self
}

///|
/// Room inside it, at its left, top, right and bottom: one property (pad and sides say it too, the last said its one
/// binding).
#callsite(autofill(loc))
pub fn View::padding(self : View, p : Live[(Double, Double, Double, Double)], loc~ : SourceLoc) -> View {
  self.bind(loc~, Padding, p, Layout, fn(p) {
    let s = self.tree.nodes[self.at].flex.style
    s.set_padding_left(Pt(p.0))
    s.set_padding_top(Pt(p.1))
    s.set_padding_right(Pt(p.2))
    s.set_padding_bottom(Pt(p.3))
    self.tree.soft_min_applied(self.at)
  })
  self
}

///|
/// Room outside it (left, top, right, bottom), as CSS's margin: negative, it reaches past where it would stand into
/// what is round it (a small panel's last row into the panel's padding at its foot), what holds it laid out as though it
/// were that much smaller (or bigger).
#callsite(autofill(loc))
pub fn View::margin(self : View, m : Live[(Double, Double, Double, Double)], loc~ : SourceLoc) -> View {
  self.bind(loc~, Margin, m, Layout, fn(m) {
    let s = self.tree.nodes[self.at].flex.style
    s.set_margin_left(Pt(m.0))
    s.set_margin_top(Pt(m.1))
    s.set_margin_right(Pt(m.2))
    s.set_margin_bottom(Pt(m.3))
  })
  self
}

///|
/// Room inside it, the same on every side (its padding).
#callsite(autofill(loc))
pub fn View::pad(self : View, p : Live[Double], loc~ : SourceLoc) -> View {
  self.padding(loc~,
    match p {
      Is(v) => Is((v, v, v, v))
      By(f) =>
        By(fn() {
          let v = f()
          (v, v, v, v)
        })
    },
  )
}

///|
/// Room inside it at its left and its right, none at its top and bottom (its padding: what it holds laid out between,
/// the window's sides beside the system's bars).
#callsite(autofill(loc))
pub fn View::sides(self : View, lr : Live[(Double, Double)], loc~ : SourceLoc) -> View {
  self.padding(loc~,
    match lr {
      Is(v) => Is((v.0, 0.0, v.1, 0.0))
      By(f) =>
        By(fn() {
          let v = f()
          (v.0, 0.0, v.1, 0.0)
        })
    },
  )
}

///|
/// What it holds laid out across (true) or down.
#callsite(autofill(loc))
pub fn View::row(self : View, across : Live[Bool], loc~ : SourceLoc) -> View {
  self.bind(loc~, Row, across, Layout, fn(a) {
    let n = self.tree.nodes[self.at]
    n.flex.style.direction = if a { Row } else { Column }
    // (what reads whether what it holds is in a row told: View::in_row)
    match n.row_cell {
      Some(s) => s.set(a)
      None => ()
    }
    // (what it holds cut short gives way along it only where it is a row: View::cuts)
    self.tree.cuts_under(self.at)
  })
  self
}

///|
/// Whether the box that lays this node out (the first holding it that is no slot: View::show, View::pick, View::each
/// skipped) lays what it holds across, followed: what reads it (a binding, View::sets_together) worked out again as
/// that box's View::row says otherwise, said after what it holds was made or changing later. False at the root and
/// once let go.
pub fn View::in_row(self : View) -> Bool {
  guard self.live() is Some(_) else { return false }
  let h = self.tree.box_holder(self.at)
  guard h >= 0 else { return false }
  let hn = self.tree.nodes[h]
  let s = match hn.row_cell {
    Some(s) => s
    None => {
      let s = @signals.signal(hn.flex.style.direction is (Row | RowReverse), same=fn(a, b) { a == b })
      hn.row_cell = Some(s)
      s
    }
  }
  s.get()
}

///|
/// How much of the room left it takes.
#callsite(autofill(loc))
pub fn View::grow(self : View, g : Live[Double], loc~ : SourceLoc) -> View {
  if self.live() is Some(n) {
    n.grow_said = true
  }
  self.bind(loc~, Grow, g, Layout, fn(g) {
    self.tree.nodes[self.at].flex.style.grow = g
    self.tree.soft_min_applied(self.at)
  })
  self
}

///|
/// Whether it is never narrower, in a row, than what it holds needs (the old views' `keep`: a bar's tools kept whole),
/// whatever its basis and least width say, as it changes: what is beside it gives way first; what it holds changing
/// (its words, their face, its parts, their gaps) lays it out so again. Layout's.
#callsite(autofill(loc))
pub fn View::keeps_held(self : View, on : Live[Bool], loc~ : SourceLoc) -> View {
  self.bind(loc~, KeepsHeld, on, Layout, fn(on) {
    self.tree.nodes[self.at].flex.style.min_held = on
    self.tree.soft_min_applied(self.at)
  })
  self
}

///|
/// How wide (in a row; tall, in a column) it is before the room left is shared out (View::grow), as it changes: None as
/// what it holds is; Some(0.0) none, so that those that grow alike are alike however much each holds (the old views'
/// Fill). It says nothing of how narrow it may come to: that is its least width's (View::min_width) or, never narrower
/// than what it holds, View::keeps_held's. Layout's.
#callsite(autofill(loc))
pub fn View::basis(self : View, b : Live[Double?], loc~ : SourceLoc) -> View {
  self.bind(loc~, Basis, b, Layout, fn(b) {
    self.tree.nodes[self.at].flex.style.set_basis(
      match b {
        Some(v) => Pt(v)
        None => Auto
      },
    )
  })
  self
}

///|
/// How big it is laid out as of the logic's moment (Tree::logic_at): what was told before it laid out first (what an event
/// changed before it asks, laid out as a frame would), as of the window's size its last frame gave (0 by 0 before the
/// first). For what is said at a moment by how big a thing is then (how long a slide across it takes), never followed.
pub fn View::laid_size(self : View) -> (Double, Double) {
  guard self.live() is Some(n) else { return (0.0, 0.0) }
  // (laid out as of the logic's moment, what the change under way set so far counted, nothing of the logic run; read,
  // not placed by: each node where it stood till the change is placed, Tree::measured_now)
  self.tree.measured_now()
  (n.flex.width, n.flex.height)
}

///|
/// When the move it is drawn by (View::moved_by) is over, its `ends` at the size it is laid out as of the logic's
/// moment (as laid_size): the move's own end, said by its data at that size, not by the frame last drawn; -1 where none
/// is said. Read only by what a test asks of when a part stops (@sf.presented_rest), never by what runs. It lays the
/// tree out as of that moment first, so it is asked between frames and handlers, never as the tree lets go of what it
/// made (an `owns`' undoing, a layer let go): there `laid=false` reads it as it was last laid out, nothing laid out anew.
pub fn View::moved_end(self : View, laid? : Bool = true) -> Double {
  guard self.live() is Some(n) else { return -1.0 }
  guard n.moved_ends is Some(ends) else { return -1.0 }
  if laid {
    self.tree.measured_now()
  }
  ends(n.flex.width, n.flex.height)
}

///|
/// The latest of the ends the ways in and out of this node and of all it holds said as each was said (View::comes:
/// `come_ends`, in each way's own data, nothing measured or seen drawn), laid out as of the logic's moment as laid_size
/// is; -1 where none of it ever made its way. Read only by what a test asks of when a part stops (@sf.presented_rest, a
/// sheet's rest: a way in of what it holds grows it as surely as its own motion does), never by what runs. It lays the
/// tree out as of that moment first, so it is asked between frames and handlers, never as the tree lets go of what it
/// made (an `owns`' undoing, a layer let go): there `laid=false` reads the ways as they were last laid out.
pub fn View::comes_end(self : View, laid? : Bool = true) -> Double {
  guard self.live() is Some(_) else { return -1.0 }
  if laid {
    self.tree.measured_now()
  }
  self.tree.comes_end_in(self.at)
}

///|
fn Tree::comes_end_in(self : Tree, at : Int) -> Double {
  let n = self.nodes[at]
  let e = n.flex.style.come_ends
  let mut end = if e == e { e } else { -1.0 }
  for k in n.kids {
    let r = self.comes_end_in(k)
    if r > end {
      end = r
    }
  }
  end
}

///|
fn Tree::room_untracked(self : Tree) -> (Double, Double) {
  (self.room_w.untracked(), self.room_h.untracked())
}

///|
/// The window's size, as its frames give it (0 by 0 before the first), followed: what is made by it (which frame its
/// width calls for) made again as it changes.
pub fn View::window(self : View) -> (Double, Double) {
  (self.tree.room_w.get(), self.tree.room_h.get())
}

///|
/// The window's width, as its frames give it (0 before the first), followed alone: changes to the window's height (a
/// soft keyboard coming or going) leave what reads only this untouched.
pub fn View::window_w(self : View) -> Double {
  self.tree.room_w.get()
}

///|
/// The window's height, as its frames give it (0 before the first), followed alone: changes to the window's width
/// leave what reads only this untouched.
pub fn View::window_h(self : View) -> Double {
  self.tree.room_h.get()
}

///|
/// How far in from the window's top, right, foot and left the system's bars reach (its safe area: Tree::clear_of), followed:
/// what is laid out over the window (a dialog in its middle, a panel's most height) keeps clear of it.
pub fn View::clear(self : View) -> (Double, Double, Double, Double) {
  self.tree.clear.get()
}

///|
/// The system's bars reach `top`, `right`, `foot` and `left` in from the window's edges now (the host's safe area, as
/// its frames give the window's size): what goes beside another placed again by it, what reads it (View::clear) made
/// again.
pub fn Tree::clear_of(self : Tree, top : Double, right : Double, foot : Double, left : Double) -> Unit {
  let now = (top, right, foot, left)
  if self.clear.untracked() == now {
    return
  }
  self.clear.set(now)
  if self.nodes.length() > 0 && self.nodes[0].live {
    self.layout_marked_at(0)
  }
}

///|
/// A box of the window's own drawn over all else of it (x, y, w, h in the window; its own buttons where they are the
/// app's to draw), `None` none: what goes beside another (View::beside, a menu by its trigger) is placed round it as
/// round the window's edges, never under it. `owner`: the overlay capsule node owning this region (excluded from
/// window-controls audits); `band`: true when the region occupies a dedicated top band across the whole window.
pub fn Tree::keeps_away(
  self : Tree,
  box : (Double, Double, Double, Double)?,
  owner? : NodeId,
  band? : Bool = false,
) -> Unit {
  let next_owner = match box {
    Some(_) => owner
    None => None
  }
  let next_band = match box {
    Some(_) => band
    None => false
  }
  if self.away == box && self.away_owner == next_owner && self.away_band == next_band {
    return
  }
  let box_changed = self.away != box
  self.away = box
  self.away_owner = next_owner
  self.away_band = next_band
  if box_changed {
    self.away_sig.set(box)
  }
  if box_changed && self.nodes.length() > 0 && self.nodes[0].live {
    self.layout_marked_at(0)
  }
}

///|
/// The window's own kept-away box (Tree::keeps_away), or `None` when none is set.
pub fn Tree::kept_away(self : Tree) -> (Double, Double, Double, Double)? {
  self.away
}

///|
/// Signal-tracked read of `Tree::kept_away()` for reactive layout bindings (such as centred dialogs).
pub fn Tree::kept_away_now(self : Tree) -> (Double, Double, Double, Double)? {
  self.away_sig.get()
}

///|
/// The node owning the kept-away overlay subtree (Tree::keeps_away `owner`), or `None`.
pub fn Tree::kept_away_owner(self : Tree) -> NodeId? {
  self.away_owner
}

///|
/// Whether the kept-away box occupies a dedicated top band across the whole window (Tree::keeps_away `band`).
pub fn Tree::kept_away_band(self : Tree) -> Bool {
  self.away_band
}

///|
/// Laid out over what holds it (true), filling all of its room whatever else it holds, or in its turn among them: what
/// lies one over another (a stack's pages, what floats over them) said so, drawn in the order they are held.
/// `from_top`: over it from its top across all of its width, as tall as what it holds rather than as tall as it (a page
/// of a stack laid aside as another shows, kept as tall as it stood). `edges`: put where it says over what holds it,
/// so far in from its left, top, right and foot (CSS's position: absolute, an old view's box `left`, `top`, `right`,
/// `bottom`), each it says none of left to its size and the others (a picture's sticker put by its corner), in place
/// of filling all of it.
#callsite(autofill(loc))
pub fn View::over(
  self : View,
  on : Live[Bool],
  from_top? : Bool = false,
  edges? : (Double?, Double?, Double?, Double?),
  loc~ : SourceLoc,
) -> View {
  self.bind(loc~, Over, on, Layout, fn(on) {
    let s = self.tree.nodes[self.at].flex.style
    let inset : @flex.Dim = if on { Pt(0.0) } else { Auto }
    let at = fn(d : Double?) -> @flex.Dim {
      match d {
        Some(p) if on => Pt(p)
        _ => Auto
      }
    }
    s.position = if on { Absolute } else { Relative }
    match edges {
      Some((l, t, r, b)) => {
        s.set_inset_left(at(l))
        s.set_inset_top(at(t))
        s.set_inset_right(at(r))
        s.set_inset_bottom(at(b))
      }
      None => {
        s.set_inset_left(inset)
        s.set_inset_top(inset)
        s.set_inset_right(inset)
        s.set_inset_bottom(if from_top { Auto } else { inset })
      }
    }
    self.tree.soft_min_applied(self.at)
  })
  self
}

///|
/// Laid over what holds it where `edges` says as it changes (View::over's `edges`, bound: a bead of an abacus where its
/// rod's figure sets it): so far in from its left, top, right and foot, each said none of left to its size and the
/// others, laid out again where it comes out otherwise, nothing made again for it.
#callsite(autofill(loc))
pub fn View::over_at(self : View, edges : Live[(Double?, Double?, Double?, Double?)], loc~ : SourceLoc) -> View {
  self.bind(loc~, Over, edges, Layout, fn(e) {
    let s = self.tree.nodes[self.at].flex.style
    let at = fn(d : Double?) -> @flex.Dim {
      match d {
        Some(p) => Pt(p)
        None => Auto
      }
    }
    s.position = Absolute
    let (l, t, r, b) = e
    s.set_inset_left(at(l))
    s.set_inset_top(at(t))
    s.set_inset_right(at(r))
    s.set_inset_bottom(at(b))
    self.tree.soft_min_applied(self.at)
  })
  self
}

///|
/// Whether what it holds is cut to it, its corners round as its own (View::radius), as an old view's box that clips is
/// (a progress bar's track cutting its part at its round ends), as it changes: paint's. How it is drawn only: where a
/// finger or the pointer is taken is as it was (what is past it still takes them), unlike an old view's clip. `down`:
/// cut at its top and its foot alone, open across (Content::clips_way 1): a block of a page's list cut to its room down
/// its column as it goes on the list's way, what of it is moved past its sides (a column on its way to another width,
/// what stands at its right with the edge drawn) drawn there.
#callsite(autofill(loc))
pub fn View::clips(self : View, on : Live[Bool], down? : Bool = false, loc~ : SourceLoc) -> View {
  self.bind(loc~, Clips, on, Paint, fn(on) {
    let n = self.tree.nodes[self.at]
    n.clips_said = on
    n.clips_down = down
    n.look.clips = on || (n.coming && !n.come_uncut)
    self.tree.soft_min_applied(self.at)
  })
  self
}

///|
/// How far past its foot what it holds is cut where it clips (View::clips), as it changes: drawn only, nothing laid out
/// again (paint's), its box as it is laid out: a block of a page's list closing on the list's way cut as tall as it is
/// drawn then, what it held fading in all the room it still takes, not cut short to where it comes to rest.
#callsite(autofill(loc))
pub fn View::clips_past(self : View, past : Live[Double], loc~ : SourceLoc) -> View {
  self.bind(loc~, ClipsPast, past, Paint, fn(past) { self.tree.nodes[self.at].look.clips_past = past })
  self
}

///|
/// What it holds drawn on past its foot into the empty room under what `within` holds (that one's own padding at its
/// foot, and `beyond` more: the room a panel leaves over its foot's buttons), faded out there by its View::fades, while
/// nothing is laid out under it in `within` (it stands at the foot of what `within` holds, as a panel's list at the end
/// of its body does); else cut at its own foot. Drawn only: where it is laid out, and what takes presses there, as
/// they are. So a box that scrolls at a panel's end goes on softly into the room under it to the panel's buttons, not
/// faded out a fade's height short of them over a band of nothing (the user, 2026-11-26: 「渐隐有点太靠上了」).
pub fn View::fades_past(self : View, within : View, beyond? : Double = 0.0) -> View {
  guard self.live() is Some(n) else { return self }
  n.look.fades_past_in = Some(within.id())
  n.look.fades_past = beyond
  self
}

///|
/// How far past its foot node `id` cuts what it holds where it clips (View::clips_past, and View::fades_past's room
/// while it stands at the foot of what holds it so; none for one let go).
pub fn Tree::clips_past_of(self : Tree, id : NodeId) -> Double {
  if self.alive_id(id) {
    self.nodes[id.at].look.clips_past + self.fades_past_now(id.at)
  } else {
    0.0
  }
}

///|
/// The room under node `at` View::fades_past gives it as laid out now: the padding at the foot of what it says it stands
/// in and that one's `beyond`, while nothing of that is laid out under it (within half a point); else none.
fn Tree::fades_past_now(self : Tree, at : Int) -> Double {
  let n = self.nodes[at]
  guard n.look.fades_past_in is Some(w) && self.alive_id(w) else { return 0.0 }
  // (its foot as laid out in `w`, what holds it on the way there each where it is laid out in what holds that)
  let mut y = n.flex.height
  let mut i = at
  while i >= 0 && i != w.at {
    let m = self.nodes[i]
    // (a slot lays out nothing of its own: what it holds is placed in the one that holds it)
    if !m.slot {
      y = y + m.flex.top
    }
    i = m.parent
  }
  guard i == w.at else { return 0.0 }
  let wn = self.nodes[w.at]
  let st = wn.flex.style
  let pb = if st.padding_bottom_kind() == @flex.LEN_PT { st.padding_bottom_value() } else { 0.0 }
  if y >= wn.flex.height - pb - 0.5 {
    dmax(0.0, wn.flex.height - y) + n.look.fades_past
  } else {
    0.0
  }
}

///|
/// What it holds laid out as tall as it comes to along its main axis, whatever room it has itself (its most, what holds
/// it), as a column that scrolls has it (CSS's overflow scroll), it scrolling nothing. Layout's. (Bound, it is laid out
/// in that room, its words cut to it: one cut by its own most from what it holds then laid out that short is laid out
/// whole again and cut again, each pass, for ever.)
pub fn View::holds_whole(self : View) -> View {
  self.mark_structure_own()
  self.tree.nodes[self.at].flex.style.overflow = @flex.Overflow::Scroll
  self.tree.soft_min_applied(self.at)
  self.tree.layout_marked_at(self.at)
  self
}

///|
/// Whether what it holds is found by a finger or the pointer within it alone, as it changes (a column that scrolls in
/// it: what is scrolled out of it takes nothing there, as an old view's clip; an old view hosted in what it holds found
/// so too, what it takes asked only there: Tree::input_bounds). Where they are found only: how it is drawn is View::clips'.
#callsite(autofill(loc))
pub fn View::bounds_input(self : View, on : Live[Bool], loc~ : SourceLoc) -> View {
  self.bind(loc~, BoundsInput, on, Paint, fn(on) {
    let n = self.tree.nodes[self.at]
    if n.bounds_input != on {
      n.bounds_input = on
      self.tree.hits_bump()
    }
  })
  self
}

///|
/// Drawn, with what it holds, over the scrim of the modal layer the old frame has up while `on` says so (a row held for
/// its menu, lifted toward the finger: an old view's Stratum OverScrim), or of a layer of the tree's whose ground is one
/// (View::scrim_under), under what that layer holds; where no scrim is up, in its place. Cut as where it is; found by a press as ever (the scrim's layer takes what lands on it). Paint's.
#callsite(autofill(loc))
pub fn View::over_scrim(self : View, on : Live[Bool], loc~ : SourceLoc) -> View {
  self.bind(loc~, OverScrim, on, Paint, fn(on) { self.tree.nodes[self.at].over_scrim = on })
  self
}

///|
/// Whether node `id` is drawn over the old frame's scrim (View::over_scrim).
pub fn Tree::over_scrim_of(self : Tree, id : NodeId) -> Bool {
  self.alive_id(id) && self.nodes[id.at].over_scrim
}

///|
/// Its ground is a modal layer's scrim (a sheet's layer of the tree's, dimming what is under it), as the old frame's
/// layers' are: what of the tree is drawn over a scrim (View::over_scrim, a row held for its menu) is drawn over its
/// ground and under what it holds, as over an old one's. Said as it is made, for as long as it lives. Paint's.
pub fn View::scrim_under(self : View) -> View {
  guard self.live() is Some(n) && !n.scrim else { return self }
  n.scrim = true
  self.tree.scrims = self.tree.scrims + 1
  self.owns(fn() { self.tree.scrims = self.tree.scrims - 1 }) |> ignore
  self
}

///|
/// Whether node `id`'s ground is a modal layer's scrim (View::scrim_under).
pub fn Tree::scrim_of(self : Tree, id : NodeId) -> Bool {
  self.alive_id(id) && self.nodes[id.at].scrim
}

///|
/// Whether any node alive has a modal layer's scrim for a ground (View::scrim_under).
pub fn Tree::scrims_up(self : Tree) -> Bool {
  self.scrims > 0
}

///|
/// Whether it takes over a hold that began on what it holds (a finger or the pointer down on one of them that takes a
/// press, on an old view hosted in it, on nothing that takes one): asked as the hold moves, given how far from where it
/// went down (dx, dy, in the window's points), the innermost that holds what it went down on first (Tree::claimer_of);
/// taken over, what had it is called off and the rest of it is this one's (View::on_drag: down where it is then).
/// One that does takes none at its own down. `scrolls`: what it takes them over for is scrolling what it holds (what
/// hosts the tree lets go of the keyboard for that, as a finger scrolling a list does: Tree::claims_scroll). `for_in`:
/// what holds the field whose choices it scrolls, its keyboard kept as a finger scrolls them
/// (Tree::scroll_keeps_typing). `from`:
/// whether it may take over a hold that went down there (in its own terms, as it was drawn then): one that went down
/// elsewhere it is not asked of (a stack's page taking a swipe back from its edge alone); none, from anywhere.
pub fn View::claims(
  self : View,
  f : (Double, Double) -> Bool,
  scrolls? : Bool = false,
  for_in? : NodeId,
  from? : (Double, Double) -> Bool,
) -> View {
  guard self.live() is Some(n) else { return self }
  n.claims = Some(f)
  self.tree.inputs_own_said(self.at)
  n.claims_from = from
  n.claims_scroll = scrolls
  n.claims_for = for_in
  n.claims_said = n.claims_said + 1
  self.tree.hits_bump()
  self
}

///|
/// What may take over a hold that goes down at (x, y) now (View::claims), as a press finds what it is on (the topmost
/// drawn there that takes a press, is held, hosts an old view or takes over holds: Tree::target_at's): it and what holds
/// it that take over holds, the innermost first, each as it is said now. `from`: that one instead of what is found
/// there (an old view a press goes on to under an empty one over it); `there`: whether one hosting an old view has
/// something of its own there (one with nothing there passed, as though it were not there: Tree::wheel_at's). Asked
/// again as the hold moves (Tree::claimer_of).
/// Whether the hold on node `id` may be taken over by what holds it as it moves (a gesture of its waiting on a tap, a
/// hold or its own slop: View::gesture), as a press of a node's may (Tree::claimer_of); one of its own (its drag begun,
/// a hold come; a node's raw on_drag: a slider, a picture zoomed, words picked), not.
pub fn Tree::yields(self : Tree, id : NodeId) -> Bool {
  self.alive_id(id) && self.nodes[id.at].yields
}

///|
pub fn Tree::claimers_at(
  self : Tree,
  x : Double,
  y : Double,
  from? : NodeId,
  there? : (NodeId) -> Bool = fn(_) { true },
) -> Array[(NodeId, Int)] {
  let out = []
  let start = match from {
    Some(id) => Some(id)
    None => {
      let found : Ref[(NodeId, Int, (Double, Double, Double, Double))?] = Ref(None)
      let at = self.logic_said()
      // (what is drawn small near it reached from round it, as a press there reaches it: Tree::target_at's)
      let least = self.least_now()
      let near : Array[Near] = []
      let order = Ref(0)
      // (the last drawn there that hides what is under it: Node::covers, as Tree::target_at)
      let covered = Ref(-1)
      self.each_drawn_scaled(fn(c, cx, cy, a, s) {
        let o = order.val
        order.val = o + 1
        let n = self.nodes[c.id.at]
        if self.finger_on(c, cx, cy, s, x, y, at, tracked=false) {
          let takes_own = !(n.points || n.hold_only is Some(_))
          if (takes_own && (n.on_drag is Some(_) || n.on_press is Some(_))) ||
            n.top_row ||
            n.claims is Some(_) ||
            (n.hosted && @signals.untracked(fn() { there(c.id) })) {
            found.val = Some((c.id, o, (cx, cy, cx + c.w * s, cy + c.h * s)))
          } else if takes_own && self.covers_at(c.id, a, x, y) {
            covered.val = o
            match found.val {
              Some((prev, _, _)) if !self.nodes[prev.at].hosted && self.covers_over(prev, c.id) => found.val = None
              _ => ()
            }
            near.retain(fn(k) {
              match k.target {
                Pressed(id) | Dragged(id) => !self.covers_over(id, c.id)
                _ => false
              }
            })
          }
        } else {
          self.near_said(n, c, cx, cy, s, x, y, least, o, near)
        }
      }, inputs_only=true)
      match found.val {
        Some((id, o, box)) => {
          let n = self.nodes[id.at]
          let top = if n.hosted { Hosted(id) } else if n.on_drag is Some(_) { Dragged(id) } else { Pressed(id) }
          match self.reached(top, o, box, near, x, y, least, covered=covered.val) {
            Pressed(r) | Dragged(r) => Some(r)
            _ => Some(id)
          }
        }
        None =>
          match self.reached(Nothing, -1, (0.0, 0.0, 0.0, 0.0), near, x, y, least) {
            Pressed(r) | Dragged(r) => Some(r)
            _ => None
          }
      }
    }
  }
  guard start is Some(id) && self.alive_id(id) else { return out }
  let mut i = id.at
  while i >= 0 {
    let n = self.nodes[i]
    // (one taking over only holds that went down where it says: asked where this one went down, in its terms)
    let there = match n.claims_from {
      Some(f) => {
        let (nx, ny, _, s) = self.projected(i)
        @signals.untracked(fn() { f((x - nx) / dmax(s, 1.0e-6), (y - ny) / dmax(s, 1.0e-6)) })
      }
      None => true
    }
    if n.claims is Some(_) && there {
      out.push(({ at: i, gen: n.gen }, n.claims_said))
    }
    i = n.parent
  }
  out
}

///|
/// Whether node `id` takes over holds to scroll what it holds (View::claims' `scrolls`).
pub fn Tree::claims_scroll(self : Tree, id : NodeId) -> Bool {
  self.alive_id(id) && self.nodes[id.at].claims_scroll
}

///|
/// Whether a finger setting off scrolling node `id` keeps the keyboard of the focused field in `focus` (`None`: one of
/// the old frame's own at its root): either `id` scrolls choices for what `for_in` holds and `focus` is in it
/// (View::scrolls' `for_in`, as Ctx::capped's `for_field`), or `id` lies in a layer that leaves what is typed to a
/// field outside it (View::leaves_typing, with no modal layer taking typing between) and `focus` is outside that layer.
pub fn Tree::scroll_keeps_typing(self : Tree, id : NodeId, focus : NodeId?) -> Bool {
  guard self.alive_id(id) && self.nodes[id.at].claims_scroll else { return false }
  match (self.nodes[id.at].claims_for, focus) {
    (Some(scope), Some(f)) if self.holds(scope, f) => return true
    _ => ()
  }
  let mut q = id.at
  while q >= 0 {
    let ln = self.nodes[q]
    if ln.live && (ln.leaves_typing || ln.modal) && !self.leaving_at(q) {
      if ln.leaves_typing {
        let lid : NodeId = { at: q, gen: ln.gen }
        let outside = match focus {
          Some(f) => !self.holds(lid, f)
          None => true
        }
        if outside {
          return true
        }
      } else {
        break
      }
    }
    q = ln.parent
  }
  false
}

///|
/// What of `chain` (Tree::claimers_at, as the hold went down) takes it over now it has moved (dx, dy) in the window's
/// points since: the first, innermost first, still as it was then (living, the same node, said to take over holds as it
/// was then), taking input, that says it does; none, none.
pub fn Tree::claimer_of(self : Tree, chain : Array[(NodeId, Int)], dx : Double, dy : Double) -> NodeId? {
  for e in chain {
    let (id, said) = e
    guard self.nodes.length() > 0 && self.nodes[0].live else { return None }
    guard self.alive_id(id) && !self.pressless_at(id.at) else { continue }
    let n = self.nodes[id.at]
    match n.claims {
      Some(f) if n.claims_said == said && @signals.untracked(fn() { f(dx, dy) }) => return Some(id)
      _ => ()
    }
  }
  None
}

///|
/// It, and what it holds, drawn clear of how `by` (what holds it) draws what it holds: fading it out towards its edges
/// (View::fades, View::cuts_softly), stretching it (View::stretches); and of that alone: what lies over what is so drawn
/// and is no part of it (a column's bar over what it holds, faded at its ends, stretched past them), drawn as ever by
/// what holds both. Paint's.
pub fn View::drawn_clear_of(self : View, by : View) -> View {
  guard self.live() is Some(n) else { return self }
  n.drawn_clear = Some(by.id())
  self.tree.marked()
  self
}

///|
/// Whether node `id` is drawn clear of how node `by` draws what it holds (View::drawn_clear_of: it, or what holds it
/// under `by`, said clear of `by`'s).
pub fn Tree::drawn_clear_of(self : Tree, id : NodeId, by : NodeId) -> Bool {
  guard self.alive_id(id) else { return false }
  let mut i = id.at
  while i >= 0 && i != by.at {
    if self.nodes[i].drawn_clear == Some(by) {
      return true
    }
    i = self.nodes[i].parent
  }
  false
}

///|
/// Where in the window what node `id` holds is found by a finger or the pointer, as what holds it bounds it
/// (View::bounds_input): (x0, y0, x1, y1), the window where nothing does (or it is gone).
pub fn Tree::input_bounds(self : Tree, id : NodeId) -> (Double, Double, Double, Double) {
  let mut b = (-1.0e9, -1.0e9, 1.0e9, 1.0e9)
  guard self.alive_id(id) else { return b }
  let m = self.nodes[id.at]
  // (tucked out of sight over the top of what scrolls it, it or what holds it: found below what covers that alone,
  // Scroll::tucks)
  if m.tucked_under is Some(t) {
    b = self.tucked_bound(t, b)
  }
  if !self.section_slots.is_empty() {
    match self.section_clip_of(id) {
      Some((sx0, sy0, sx1, sy1)) => b = (dmax(b.0, sx0), dmax(b.1, sy0), dmin(b.2, sx1), dmin(b.3, sy1))
      None => ()
    }
  }
  // (on a flight's way, it or what holds it: bound by nothing that holds that, shared.mbt)
  let mut i = if m.lift is Some(_) { -1 } else { m.parent }
  while i >= 0 {
    let n = self.nodes[i]
    if n.tucked_under is Some(t) {
      b = self.tucked_bound(t, b)
    }
    if n.bounds_input {
      let (x, y, sc) = self.placed(i, drawn=true)
      let (x1, y1) = (x + n.flex.width * sc, y + n.flex.height * sc)
      b = (dmax(b.0, x), dmax(b.1, y), dmin(b.2, x1), dmin(b.3, y1))
    }
    if n.lift is Some(_) {
      break
    }
    i = n.parent
  }
  b
}

///|
/// Where in the window what node `id` draws is clipped by its clipping ancestors (`View::clips`, `View::clips_past`,
/// `View::cut_across`, matching `view_host.mbt` paint clipping): `(x0, y0, x1, y1)`, unbounded where no ancestor
/// clips (or `id` is gone). Unlike `Tree::input_bounds`, this tracks paint clipping rather than `bounds_input`.
pub fn Tree::draw_clip_bounds(self : Tree, id : NodeId) -> (Double, Double, Double, Double) {
  let mut b = (-1.0e9, -1.0e9, 1.0e9, 1.0e9)
  guard self.alive_id(id) else { return b }
  let m = self.nodes[id.at]
  if m.tucked_under is Some(t) {
    b = self.tucked_bound(t, b)
  }
  if !self.section_slots.is_empty() {
    match self.section_clip_of(id) {
      Some((sx0, sy0, sx1, sy1)) => b = (dmax(b.0, sx0), dmax(b.1, sy0), dmin(b.2, sx1), dmin(b.3, sy1))
      None => ()
    }
  }
  let mut i = if m.lift is Some(_) { -1 } else { m.parent }
  while i >= 0 {
    let n = self.nodes[i]
    if n.tucked_under is Some(t) {
      b = self.tucked_bound(t, b)
    }
    if n.look.clips {
      let (x, y, sc) = self.placed(i, drawn=true)
      let ch = dmax(0.0, n.flex.height + n.look.clips_past + self.fades_past_now(i)) * sc
      let (x1, y1) = (x + n.flex.width * sc, y + ch)
      b = if n.clips_down {
        (b.0, dmax(b.1, y), b.2, dmin(b.3, y1))
      } else {
        (dmax(b.0, x), dmax(b.1, y), dmin(b.2, x1), dmin(b.3, y1))
      }
      let nid : NodeId = { at: i, gen: n.gen }
      match self.cut_across_of(nid) {
        Some((from, to)) => {
          let w = n.flex.width
          let cf = dmax(0.0, dmin(from, w))
          let ct = dmax(0.0, dmin(to, w))
          b = (dmax(b.0, x + cf * sc), b.1, dmin(b.2, x + dmax(cf, ct) * sc), b.3)
        }
        None => ()
      }
    }
    if n.lift is Some(_) {
      break
    }
    i = n.parent
  }
  b
}

///|
/// `b` (x0, y0, x1, y1 in the window) cut, for a node tucked over the top of what scrolls it (Scroll::tucks: that node,
/// how far down its top what covers it reaches), to below what covers that top (a phone's top bar over Home's list):
/// what lies under it is out of sight, found by no finger nor pointer, as what is scrolled out of a list is not
/// (View::bounds_input). As placed now, nothing followed.
fn Tree::tucked_bound(
  self : Tree,
  tucked : (Int, () -> Double),
  b : (Double, Double, Double, Double),
) -> (Double, Double, Double, Double) {
  let (host, cover) = tucked
  let (_, hy, _) = self.placed(host, drawn=true)
  (b.0, dmax(b.1, hy + @signals.untracked(cover)), b.2, b.3)
}

///|
/// Whether its words' lines each stand in the middle of its width (as wide as it is as it is drawn: a line wrapped,
/// each part of it), as an old view's centred words do (Ctx::text's `center`): how they are drawn only, measured and
/// wrapped as ever, a change of it drawn again, nothing laid out again.
#callsite(autofill(loc))
pub fn View::words_centered(self : View, on : Live[Bool], loc~ : SourceLoc) -> View {
  self.bind(loc~, WordsCentered, on, Paint, fn(on) {
    self.tree.nodes[self.at].look.words_center = on
    self.words_told()
  })
  self
}

///|
/// Whether its words, on one line cut short where even their ellipsis has not the room in its box, have that ellipsis
/// drawn past its box (true), as an old view's words cut short (`w=Cut`) are, or cut to its box (false, by default: no
/// glyph of them past it, the room beside it kept). What holds it that clips cuts it either way. How they are drawn
/// only, their words and runs alike: measured, laid out, found by a press and read out as ever, a change of it drawn
/// again, nothing laid out again; not View::clips.
#callsite(autofill(loc))
pub fn View::ellipsis_past(self : View, on : Live[Bool], loc~ : SourceLoc) -> View {
  self.bind(loc~, EllipsisPast, on, Paint, fn(on) { self.tree.nodes[self.at].look.ellipsis_past = on })
  self
}

///|
/// The picture it draws over its ground (None: none), after its shapes, as wide as it is laid out (its height for that
/// width given it as its own: View::height): its curves cut fine enough for the pixels the window is
/// drawn at (its screen's, at the zoom it is drawn at), cut again as those or its width change, kept while they do not.
/// In its tint where it has one (View::tint), each of its paths keeping its own opacity; a tint changed draws it again
/// in it, its curves not cut again. Paint's.
#callsite(autofill(loc))
pub fn View::picture(self : View, picture : Live[@pixels.Vector?], loc~ : SourceLoc) -> View {
  self.bind(loc~, Picture, picture, Paint, fn(p) { self.tree.nodes[self.at].look.picture = p })
  self
}

///|
/// Its ground (0: none): paint's.
#callsite(autofill(loc))
pub fn View::ground(self : View, ink : Live[Int64], loc~ : SourceLoc) -> View {
  // (where the tree keeps sources alone (a Tester's): what it reads of what shows it, each time it is worked out,
  // Node's ground_read; elsewhere bound as it is said)
  let ink = if self.tree.sources {
    match ink {
      By(f) => {
        let (at, gen) = (self.at, self.gen)
        By(fn() {
          let was = ground_reading.val
          ground_reading.val = 0
          let k = f()
          let n = self.tree.nodes[at]
          if n.live && n.gen == gen {
            n.ground_read = ground_reading.val
          }
          ground_reading.val = was
          k
        })
      }
      Is(_) => {
        match self.live() {
          Some(n) => n.ground_read = 0
          None => ()
        }
        ink
      }
    }
  } else {
    ink
  }
  self.bind(loc~, Ground, ink, Paint, fn(k) { self.tree.nodes[self.at].look.ground = k })
  self
}

///|
/// A surface overlay composited directly over `ground` on the same box and corners (hover, press, flash wash): neither
/// replaces `ground` nor makes a child box; paint's.
#callsite(autofill(loc))
pub fn View::ground_over(self : View, ink : Live[Int64], loc~ : SourceLoc) -> View {
  let ink = if self.tree.sources {
    match ink {
      By(f) => {
        let (at, gen) = (self.at, self.gen)
        By(fn() {
          let was = ground_reading.val
          ground_reading.val = 0
          let k = f()
          let n = self.tree.nodes[at]
          if n.live && n.gen == gen {
            n.ground_over_read = ground_reading.val
          }
          ground_reading.val = was
          k
        })
      }
      Is(_) => {
        match self.live() {
          Some(n) => n.ground_over_read = 0
          None => ()
        }
        ink
      }
    }
  } else {
    ink
  }
  self.bind(loc~, GroundOver, ink, Paint, fn(k) { self.tree.nodes[self.at].look.ground_over = k })
  self
}

///|
/// Colour `top` composited over `under` (each 0xRRGGBBAA).
pub fn blend_ground(under : Int64, top : Int64) -> Int64 {
  let ta = (top & 0xFFL).to_double() / 255.0
  if ta <= 0.0 {
    return under
  }
  let ua = (under & 0xFFL).to_double() / 255.0
  if ua <= 0.0 || ta >= 1.0 {
    return top
  }
  let a = ta + ua * (1.0 - ta)
  let mix = fn(shift : Int) -> Int64 {
    let t = ((top >> shift) & 0xFFL).to_double()
    let u = ((under >> shift) & 0xFFL).to_double()
    let c = (t * ta + u * ua * (1.0 - ta)) / a
    (c + 0.5).to_int64() & 0xFFL
  }
  (mix(24) << 24) | (mix(16) << 16) | (mix(8) << 8) | ((a * 255.0 + 0.5).to_int64() & 0xFFL)
}

///|
/// What a ground being worked out read of what shows it (View::ground, where the tree keeps sources): set by what it
/// reads (Tree::ground_reads), asked and put back by View::ground.
// kept across runs: set only while a ground is worked out where the tree keeps sources, put back as it ends
let ground_reading : Ref[Int] = Ref(0)

///|
/// What node `id`'s ground read: the hand on a node (View::pointed, View::pressed, View::pointed_in).
pub let ground_read_hand : Int = 1

///|
/// What node `id`'s ground read: the keyboard's focus (View::focused, View::focus_shown).
pub let ground_read_focus : Int = 2

///|
/// (What reads `what` of what shows a ground, told where the tree keeps sources and a ground is being worked out.)
fn Tree::ground_reads(self : Tree, what : Int) -> Unit {
  if self.sources {
    ground_reading.val = ground_reading.val | what
  }
}

///|
/// What node `id`'s ground, as last worked out, read of what shows it (ground_read_hand, ground_read_focus), where the
/// tree keeps sources (a Tester's); 0 elsewhere.
pub fn Tree::ground_read(self : Tree, id : NodeId) -> Int {
  if self.alive_id(id) {
    let n = self.nodes[id.at]
    n.ground_read | n.ground_over_read
  } else {
    0
  }
}

///|
/// Whether node `id` lights up its ground under the hand (its ground binding read the hand or the focus, or it binds a
/// ground while watching the hand on itself), whether pointer movement on it chooses it (`on_pointer_moved`), and
/// whether the hand is on it now.
pub fn Tree::lit_row_state(self : Tree, id : NodeId) -> (Bool, Bool, Bool) {
  if !self.alive_id(id) {
    return (false, false, false)
  }
  let n = self.nodes[id.at]
  let has_ground_bind = n.prop_has(Ground.ord()) || n.prop_has(GroundOver.ord())
  let watches_hand = n.pointed_cell is Some(_) ||
    n.pressed_cell is Some(_) ||
    n.pointed_in_cell is Some(_) ||
    self.press_shown_watched(id)
  let lights = ((n.ground_read | n.ground_over_read) & (ground_read_hand | ground_read_focus)) != 0 ||
    (has_ground_bind && watches_hand)
  let chooses = n.on_pointer_moved is Some(_)
  let hand_on = self.pointed == Some(id) ||
    self.pressing == Some(id) ||
    self.press_shown_id() == Some(id) ||
    self.pointed_within_at(id.at)
  (lights, chooses, hand_on)
}

///|
/// The shapes it draws over its ground, in its own terms from its top left (@paint.Shape: outlines filled and stroked):
/// paint's. What they come to as they are drawn is worked out once for the shapes said (their outlines), whatever colour
/// they are drawn in (View::tint).
#callsite(autofill(loc))
pub fn View::shapes(self : View, shapes : Live[Array[@paint.Shape]], loc~ : SourceLoc) -> View {
  self.bind(loc~, Shapes, shapes, Paint, fn(s) { self.tree.nodes[self.at].look.shapes = s })
  self
}

///|
/// The one colour its shapes are drawn in (0: each its own): paint's; a change of it draws them again in it, nothing of
/// their outlines worked out again.
#callsite(autofill(loc))
pub fn View::tint(self : View, ink : Live[Int64], loc~ : SourceLoc) -> View {
  self.bind(loc~, Tint, ink, Paint, fn(k) { self.tree.nodes[self.at].look.tint = k })
  self
}


///|
/// How round its corners are (its ground's and its glass's; a linked corner's as worked out where it is said): paint's.
#callsite(autofill(loc))
pub fn View::radius(self : View, r : Live[Double], loc~ : SourceLoc) -> View {
  self.bind(loc~, Radius, r, Paint, fn(r) { self.tree.nodes[self.at].look.radius = r })
  self
}

///|
/// Its corners each (top left, then round it; None: all as its radius, View::radius), as an old view's box's radius
/// may be four (@ui.Radius::Corners): its ground's, its glass's, its edge's and its cut's (View::clips): paint's.
#callsite(autofill(loc))
pub fn View::corners(self : View, corners : Live[(Double, Double, Double, Double)?], loc~ : SourceLoc) -> View {
  self.bind(loc~, Corners, corners, Paint, fn(k) { self.tree.nodes[self.at].look.corners = k })
  self
}

///|
/// How round its corners are said to be now, each (top left, then round it; its radius at each where it says none
/// each: View::radius, View::corners), as what it is laid out to be is drawn: for what draws its ground on its way to
/// it, read as that is drawn.
pub fn View::corners_said(self : View) -> (Double, Double, Double, Double) {
  guard self.live() is Some(n) else { return (0.0, 0.0, 0.0, 0.0) }
  match n.look.corners {
    Some(k) => k
    None => (n.look.radius, n.look.radius, n.look.radius, n.look.radius)
  }
}

///|
/// How round its corners were drawn as it was last drawn, each (top left, then round it), as corners_said has them;
/// as they are said now where it was never drawn: what its ground goes from as a change told now sets it off, said
/// once at that moment.
pub fn View::corners_drawn(self : View) -> (Double, Double, Double, Double) {
  guard self.live() is Some(n) else { return (0.0, 0.0, 0.0, 0.0) }
  match n.content {
    Some({ corners: Some(k), .. }) => k
    Some({ radius, .. }) => (radius, radius, radius, radius)
    None => self.corners_said()
  }
}

///|
/// The edge drawn round its ground, inside it (how wide, its colour; 0 wide: none), as an old view's box's border is
/// drawn with its ground (one rect, filled and edged), its corners its ground's: paint's.
#callsite(autofill(loc))
pub fn View::edge(self : View, e : Live[(Double, Int64)], loc~ : SourceLoc) -> View {
  self.bind(loc~, Edge, e, Paint, fn(e) {
    self.tree.nodes[self.at].look.edge = e
    self.tree.soft_min_applied(self.at)
  })
  self
}

///|
/// Its edge (View::edge) drawn as dashes round its ground, not one line (an old view's box's `dashed` border: a file
/// named where it is and not going): paint's.
#callsite(autofill(loc))
pub fn View::edge_dashed(self : View, on : Live[Bool], loc~ : SourceLoc) -> View {
  let id = self.id()
  let tree = self.tree
  self.owns(fn() {
    if dashed_edges.contains(id) {
      dashed_edges.remove(id)
      tree.paint_map_clear(id.at, PAINT_MAP_EDGE_DASHED)
    }
  }) |> ignore
  self.bind(loc~, EdgeDashed, on, Paint, fn(on) {
    if on {
      dashed_edges[id] = true
      tree.paint_map_set(id.at, PAINT_MAP_EDGE_DASHED)
    } else {
      dashed_edges.remove(id)
      tree.paint_map_clear(id.at, PAINT_MAP_EDGE_DASHED)
    }
  })
  self
}

///|
/// The nodes whose edge is drawn as dashes (View::edge_dashed), kept beside the tree, not in a node's look, the
/// window's own (ui's window_kept: one window's node ids are not another's): only a few nodes ever say it.
let dashed_edges : Map[NodeId, Bool] = Map([])

///|
/// What ui keeps of each window's of the nodes whose edge is dashed (its window_kept), as one window or another comes in.
pub fn dashed_edges_kept() -> Map[NodeId, Bool] {
  dashed_edges
}

///|
/// Whether node `id`'s edge is drawn as dashes (View::edge_dashed).
pub fn Tree::edge_dashed_of(self : Tree, id : NodeId) -> Bool {
  !dashed_edges.is_empty() &&
  self.paint_map_has(id.at, PAINT_MAP_EDGE_DASHED) &&
  self.alive_id(id) &&
  dashed_edges.get(id).unwrap_or(false)
}

///|
/// The notch cut into its top, as it changes: a circle about the middle of its top, its middle `y` below the edge
/// (above it when negative), of radius `r`, met by the edge through fillets of `f` (a radius of 0 or less: none); its
/// ground, its frosted glass and its edge cut alike, none of its shadow, as an old view's box's (Ctx::box `notch_y`,
/// `notch_r`, `notch_fillet`): paint's.
#callsite(autofill(loc))
pub fn View::notch(self : View, notch : Live[(Double, Double, Double)], loc~ : SourceLoc) -> View {
  let id = self.id()
  let tree = self.tree
  self.owns(fn() {
    if notches.contains(id) {
      notches.remove(id)
      tree.paint_map_clear(id.at, PAINT_MAP_NOTCH)
    }
  }) |> ignore
  self.bind(loc~, Notch, notch, Paint, fn(n) {
    if n.1 > 0.0 {
      notches[id] = n
      tree.paint_map_set(id.at, PAINT_MAP_NOTCH)
    } else {
      notches.remove(id)
      tree.paint_map_clear(id.at, PAINT_MAP_NOTCH)
    }
  })
  self
}

///|
/// Its shadow (View::shadow) cast outside its outline only, none under it (what is under it seen through it), as an old
/// view's box's `shadow_out`, as it changes: paint's.
#callsite(autofill(loc))
pub fn View::shadow_outside(self : View, out : Live[Bool], loc~ : SourceLoc) -> View {
  let id = self.id()
  let tree = self.tree
  self.owns(fn() {
    if shadows_out.contains(id) {
      shadows_out.remove(id)
      tree.paint_map_clear(id.at, PAINT_MAP_SHADOW_OUT)
    }
  }) |> ignore
  self.bind(loc~, ShadowOut, out, Paint, fn(o) {
    if o {
      shadows_out[id] = true
      tree.paint_map_set(id.at, PAINT_MAP_SHADOW_OUT)
    } else {
      shadows_out.remove(id)
      tree.paint_map_clear(id.at, PAINT_MAP_SHADOW_OUT)
    }
  })
  self
}

///|
/// Where across it cuts what it holds, where it clips (View::clips), as it changes (from and to in its own terms; none
/// between them: nothing of what it holds drawn; None: all of it), as an old view's Ctx::cut_across_by: paint's.
#callsite(autofill(loc))
pub fn View::cut_across(self : View, across : Live[(Double, Double)?], loc~ : SourceLoc) -> View {
  let id = self.id()
  let tree = self.tree
  self.owns(fn() {
    if cuts_across.contains(id) {
      cuts_across.remove(id)
      tree.paint_map_clear(id.at, PAINT_MAP_CUT_ACROSS)
    }
  }) |> ignore
  self.bind(loc~, CutAcross, across, Paint, fn(a) {
    match a {
      Some(a) => {
        cuts_across[id] = a
        tree.paint_map_set(id.at, PAINT_MAP_CUT_ACROSS)
      }
      None => {
        cuts_across.remove(id)
        tree.paint_map_clear(id.at, PAINT_MAP_CUT_ACROSS)
      }
    }
  })
  self
}

///|
/// A rounded capsule/rect excluded (punched out) from descendants painted inside `self` (like `View::clips` and
/// `View::cut_across`, not `self`'s own ground/glass; visual-only, does not alter pointer hit-testing). Shares the
/// single outer-clip slot (`40..51`) with ancestor rounded outer clips, so an instance intersecting the exclusion hole
/// replaces any ancestor rounded outer clip with this cutout (and nested `clip_out` cutouts do not stack), while
/// preserving its inner clip (`16..19` / `24..31`) and leaving disjoint siblings' ancestor rounded outer clip intact:
/// `Some((x, y, w, h, r))` in `self`'s local coordinates (scaled with `self` like `ground_drawn`; `w > 0 && h > 0`, `r`
/// clamped to `[1e-4, min(w, h) / 2]`), `None` for no exclusion. Paint's.
#callsite(autofill(loc))
pub fn View::clip_out(
  self : View,
  cutout : Live[(Double, Double, Double, Double, Double)?],
  loc~ : SourceLoc,
) -> View {
  let id = self.id()
  let tree = self.tree
  self.owns(fn() {
    if clip_outs.contains(id) {
      clip_outs.remove(id)
      tree.paint_map_clear(id.at, PAINT_MAP_CLIP_OUT)
    }
  }) |> ignore
  self.bind(loc~, ClipOut, cutout, Paint, fn(a) {
    match a {
      Some(a) => {
        clip_outs[id] = a
        tree.paint_map_set(id.at, PAINT_MAP_CLIP_OUT)
      }
      None => {
        clip_outs.remove(id)
        tree.paint_map_clear(id.at, PAINT_MAP_CLIP_OUT)
      }
    }
  })
  self
}

///|
/// What the frame drew before it round (`x`, `y`) in the window (points), `zoom` times as large, shown in it over its
/// ground, cut to it (None: nothing), as it changes, as an old view's Ctx::magnified (a loupe over what a finger hides):
/// drawn anew each frame it is drawn, what is under it drawn before it (said last of what the root holds:
/// View::over_all). Paint's.
#callsite(autofill(loc))
pub fn View::magnifies(self : View, m : Live[(Double, Double, Double)?], loc~ : SourceLoc) -> View {
  let id = self.id()
  let tree = self.tree
  self.owns(fn() {
    if magnifiers.contains(id) {
      magnifiers.remove(id)
      tree.paint_map_clear(id.at, PAINT_MAP_MAGNIFIES)
    }
  }) |> ignore
  self.bind(loc~, Magnifies, m, Paint, fn(m) {
    match m {
      Some(m) => {
        magnifiers[id] = m
        tree.paint_map_set(id.at, PAINT_MAP_MAGNIFIES)
      }
      None => {
        magnifiers.remove(id)
        tree.paint_map_clear(id.at, PAINT_MAP_MAGNIFIES)
      }
    }
  })
  self
}

///|
/// The nodes cut by a notch (View::notch), cast a shadow outside alone (View::shadow_outside), cut across
/// (View::cut_across) and magnifying (View::magnifies), kept beside the tree as dashed edges are (only a few nodes ever
/// say them), each the window's own (ui's window_kept).
let notches : Map[NodeId, (Double, Double, Double)] = Map([])

///|
let shadows_out : Map[NodeId, Bool] = Map([])

///|
let cuts_across : Map[NodeId, (Double, Double)] = Map([])

///|
let magnifiers : Map[NodeId, (Double, Double, Double)] = Map([])

///|
let clip_outs : Map[NodeId, (Double, Double, Double, Double, Double)] = Map([])

///|
/// What ui keeps of each window's of those (its window_kept), as one window or another comes in.
pub fn notches_kept() -> Map[NodeId, (Double, Double, Double)] {
  notches
}

///|
pub fn shadows_out_kept() -> Map[NodeId, Bool] {
  shadows_out
}

///|
pub fn cuts_across_kept() -> Map[NodeId, (Double, Double)] {
  cuts_across
}

///|
pub fn magnifiers_kept() -> Map[NodeId, (Double, Double, Double)] {
  magnifiers
}

///|
pub fn clip_outs_kept() -> Map[NodeId, (Double, Double, Double, Double, Double)] {
  clip_outs
}

///|
/// Node `id`'s notch (View::notch): where its circle's middle is below its top, its radius, its fillets' (a radius of
/// 0: none).
pub fn Tree::notch_of(self : Tree, id : NodeId) -> (Double, Double, Double) {
  if notches.is_empty() || !self.paint_map_has(id.at, PAINT_MAP_NOTCH) || !self.alive_id(id) {
    return (0.0, 0.0, 0.0)
  }
  notches.get(id).unwrap_or((0.0, 0.0, 0.0))
}

///|
/// Whether node `id`'s shadow is cast outside its outline alone (View::shadow_outside).
pub fn Tree::shadow_outside_of(self : Tree, id : NodeId) -> Bool {
  !shadows_out.is_empty() &&
  self.paint_map_has(id.at, PAINT_MAP_SHADOW_OUT) &&
  self.alive_id(id) &&
  shadows_out.get(id).unwrap_or(false)
}

///|
/// Where across node `id` cuts what it holds (View::cut_across; None: all of it).
pub fn Tree::cut_across_of(self : Tree, id : NodeId) -> (Double, Double)? {
  if cuts_across.is_empty() || !self.paint_map_has(id.at, PAINT_MAP_CUT_ACROSS) || !self.alive_id(id) {
    return None
  }
  cuts_across.get(id)
}

///|
/// What node `id` magnifies (View::magnifies): round where in the window, how many times as large.
pub fn Tree::magnifies_of(self : Tree, id : NodeId) -> (Double, Double, Double)? {
  if magnifiers.is_empty() || !self.paint_map_has(id.at, PAINT_MAP_MAGNIFIES) || !self.alive_id(id) {
    return None
  }
  magnifiers.get(id)
}

///|
/// Rounded capsule/rect excluded from what node `id` paints (View::clip_out; None: no exclusion).
pub fn Tree::clip_out_of(self : Tree, id : NodeId) -> (Double, Double, Double, Double, Double)? {
  if clip_outs.is_empty() || !self.paint_map_has(id.at, PAINT_MAP_CLIP_OUT) || !self.alive_id(id) {
    return None
  }
  clip_outs.get(id)
}

///|
/// An outer concentric ring round the node (`(width, gap, colour)`; `0` wide: none), drawn after what it holds and
/// outside its clip, concentric with its own corners: paint's.
#callsite(autofill(loc))
pub fn View::ring(self : View, r : Live[(Double, Double, Int64)], loc~ : SourceLoc) -> View {
  self.bind(loc~, Ring, r, Paint, fn(r) { self.tree.nodes[self.at].look.ring = r })
  self
}

///|
/// The concentric ring shown while the keyboard's focus is on the node (`View::focus_shown`), with no child box or
/// signal cell needed when said `Is(...)`; `width < 0` uses the host theme's `focus_w`, `focus_gap` and `focus`: paint's.
#callsite(autofill(loc))
pub fn View::focus_ring(self : View, r : Live[(Double, Double, Int64)?], loc~ : SourceLoc) -> View {
  self.bind(loc~, FocusRing, r, Paint, fn(r) { self.tree.nodes[self.at].look.focus_ring = r })
  self
}

///|
/// Marks this node to draw the theme's concentric focus ring whenever keyboard focus is shown on it (`Is`, zero bindings).
#callsite(autofill(loc))
pub fn View::focus_ring_theme(self : View, loc~ : SourceLoc) -> View {
  self.focus_ring(loc~, Is(Some((-1.0, 0.0, 0L))))
}

///|
/// The picture it shows over its ground (its source as what hosts the tree keeps pictures by, what stands in for it
/// till it is decoded at the size it is drawn ("" none), the most pixels it is asked at; None: none), all of it filled,
/// its corners its ground's: drawn by what hosts the tree as the frame composes it where it is drawn and as big, each
/// frame, its decode the one for that size, asked for and followed as an old view's is (ui's draw_image: a decode said
/// done draws the frame again), which of the two decided then: paint's.
#callsite(autofill(loc))
pub fn View::image(self : View, image : Live[(String, String, Int)?], loc~ : SourceLoc) -> View {
  self.bind(loc~, Image, image, Paint, fn(i) { self.tree.nodes[self.at].look.image = i })
  self
}

///|
/// Its picture (View::image) covering it as it changes, its middle shown and what is past it cut where it is not as wide
/// for as tall (an old view's FitCover: a face, a mark put up); else, as said none, filling it; paint's.
#callsite(autofill(loc))
pub fn View::image_covers(self : View, on : Live[Bool], loc~ : SourceLoc) -> View {
  self.bind(loc~, ImageCover, on, Paint, fn(on) { self.tree.nodes[self.at].look.image_cover = on })
  self
}

///|
/// Its picture (View::image) covering it as it changes, cut where it is not as wide for as tall, as much of it as shows
/// taken from `at`, across and down (0: its start, as a long screenshot is shown from its top and a wide strip from its
/// left; 1: its end; 0.5: its middle, as covering it is; only the side that is cut moves; an old view's FitCoverFrom):
/// what the box shows of it, its box the picture drawn; None, as View::image_covers says. Said, it covers it whatever else is said. Paint's.
#callsite(autofill(loc))
pub fn View::image_covers_at(self : View, at : Live[(Double, Double)?], loc~ : SourceLoc) -> View {
  self.bind(loc~, ImageCoverAt, at, Paint, fn(at) { self.tree.nodes[self.at].look.image_cover_at = at })
  self
}

///|
/// Its picture (View::image) contained in it as it changes: all of it shown, as wide for as tall as it is, in its
/// middle, what it does not fill left bare (an old view's FitContain: a site's icon in its square); else, as said none,
/// filling it; covering it said too, covering it. Paint's.
#callsite(autofill(loc))
pub fn View::image_contains(self : View, on : Live[Bool], loc~ : SourceLoc) -> View {
  self.bind(loc~, ImageContain, on, Paint, fn(on) { self.tree.nodes[self.at].look.image_contain = on })
  self
}

///|
/// Its picture (View::image) fading in over image_fade_ms as it is decoded (an old view's picture's way by default:
/// Ctx::image's `fade`), as it changes; else, as said none, there at once once it is; paint's.
#callsite(autofill(loc))
pub fn View::image_fades(self : View, on : Live[Bool], loc~ : SourceLoc) -> View {
  self.bind(loc~, ImageFade, on, Paint, fn(on) { self.tree.nodes[self.at].look.image_fade = on })
  self
}

///|
/// The room its picture is judged ready for (View::image): its whole picture shown, not what stands in for it, once it is
/// decoded for that room ((0, 0): for where it is drawn), as a picture on its way somewhere (a flight) is judged by
/// where it goes, its decode for that room asked for as it sets out; paint's.
#callsite(autofill(loc))
pub fn View::image_for(self : View, room : Live[(Double, Double)], loc~ : SourceLoc) -> View {
  self.bind(loc~, ImageFor, room, Paint, fn(r) { self.tree.nodes[self.at].look.image_for = r })
  self
}

///|
/// Where in it its picture lies (View::image: x, y, w, h, in its own terms) and the colour filling the rest of it, as
/// changes: its picture and that matte drawn as one instance (its edge cut once, its corners its own), the matte alone
/// over its box till the picture is decoded, as an old view's picture at a rect of its own in a matte (Ctx::picture's
/// `matte`); None, the picture filling it. Its picture fills that rect, or covers it where View::image_covers or
/// View::image_covers_at says so (a still of other proportions than the rect cut, never stretched to it). Paint's.
#callsite(autofill(loc))
pub fn View::image_in(self : View, at : Live[((Double, Double, Double, Double), Int64)?], loc~ : SourceLoc) -> View {
  self.bind(loc~, ImageIn, at, Paint, fn(i) { self.tree.nodes[self.at].look.image_in = i })
  self
}

///|
/// The glass it is drawn as, under its ground and what it draws (@paint.Glass: frosted or liquid; None: none): paint's.
/// What it frosts is what the frame drew under it, wherever it is composed (its capture told as the frame is).
#callsite(autofill(loc))
pub fn View::glass(self : View, g : Live[@paint.Glass?], loc~ : SourceLoc) -> View {
  self.bind(loc~, Glass, g, Paint, fn(g) { self.tree.nodes[self.at].look.glass = g })
  self
}

///|
/// Opts a node into adaptive ink luminance:
/// - Outside an adaptive liquid glass capsule: creates a bare adaptive ink scope for text (`kind == 7`) without a
///   glass capsule (does not adapt icons `kind == 10/11` or fills `kind == 0`; backdrop capture expands after `kind == 5`
///   or unmerged `kind == 6` glass and does not span across `merged_liquid` groups).
/// - Inside an adaptive liquid glass capsule: allows an explicit opaque `kind == 0` fill (such as a scrubber progress
///   fill) to inherit the enclosing capsule's adaptive state while shielding descendants beneath an opaque ground.
#callsite(autofill(loc))
pub fn View::adaptive_ink(self : View, on : Live[Bool], loc~ : SourceLoc) -> View {
  self.bind(loc~, AdaptiveInk, on, Paint, fn(on) { self.tree.nodes[self.at].look.adaptive_ink = on })
  self
}

///|
/// How opaque it is drawn, what it holds with it: its place's.
#callsite(autofill(loc))
pub fn View::alpha(self : View, a : Live[Double], loc~ : SourceLoc) -> View {
  match a {
    Is(v) => {
      match self.live() {
        Some(n) => n.alpha_animating = false
        None => ()
      }
      self.bind(loc~, Alpha, Is(v), Place, fn(a) { self.tree.nodes[self.at].look.alpha = a })
    }
    By(f) => {
      let tree = self.tree
      let at = self.at
      let gen = self.gen
      self.bind(
        loc~,
        Alpha,
        By(fn() {
          let prev = tree.clock_read_now
          tree.clock_read_now = false
          let v = f()
          let anim = tree.clock_read_now
          tree.clock_read_now = prev || anim
          let n = tree.nodes[at]
          if n.live && n.gen == gen && n.alpha_animating != anim {
            n.alpha_animating = anim
            if v <= unseen_alpha {
              tree.hits_bump()
            }
          }
          v
        }),
        Place,
        fn(a) { self.tree.nodes[self.at].look.alpha = a },
      )
    }
  }
  self
}

///|
/// How far it is drawn off where it is laid out, what it holds with it: its place's (a move on the compositor: never
/// laid out again).
#callsite(autofill(loc))
pub fn View::offset(self : View, d : Live[(Double, Double)], loc~ : SourceLoc) -> View {
  if self.live() is Some(n) && n.offset_snap {
    n.offset_snap = false
    self.tree.place_marked_at(self.at)
  }
  self.bind(loc~, Offset, d, Place, fn(d) {
    let n = self.tree.nodes[self.at]
    n.look.dx = d.0
    n.look.dy = d.1
  })
  self
}

///|
/// Like `View::offset`, snapping `dx`/`dy` onto the host's device pixel grid (half-up, matching `View::shift`) in
/// `Tree::place` so sliding whole panes or message columns never shift retained rows or text onto fractional pixels
/// (avoiding four-phase glyph re-phasing and `ride_kept_for` misses mid-drag or mid-slide).
#callsite(autofill(loc))
pub fn View::offset_snapped(self : View, d : Live[(Double, Double)], loc~ : SourceLoc) -> View {
  if self.live() is Some(n) && !n.offset_snap {
    n.offset_snap = true
    self.tree.place_marked_at(self.at)
  }
  self.bind(loc~, Offset, d, Place, fn(d) {
    let n = self.tree.nodes[self.at]
    n.look.dx = d.0
    n.look.dy = d.1
  })
  self
}

///|
/// Moved off where it is laid out by what `f` gives from how big it is laid out and the moment it is drawn at (w, h, t),
/// what it holds with it: its place's, as big as it is laid out in the frame drawing it (a sheet rising by its own
/// height over a time its own height says). Asked as it is placed, nothing laid out again for it, and a frame laying
/// it out another size places it by that size. `ends`: the moment its move is over at that size (said, as a motion's
/// end is: Anim::over), worked out as `f` is; the clock followed till then, each frame drawn placing it again, and from
/// then on not (nothing to draw anew for it: what hosts the tree asks for no frames for it), `f` asked at the moment
/// drawn as what else it reads changes (a move said again: followed again till its own end). `holds_leaving`: what is
/// leaving that holds it (View::show's, View::leave) is let go no sooner than its move is over, `ends` asked at the
/// size it is laid out as that leaving's end is worked out (a sheet sinking away by its own height: its layer gone as
/// it is out of sight, however tall it is). `f` reads no clock
/// itself; it gives the same for the same state, time and size, however often asked. Ctx::moved_by's, a node's: what
/// that becomes once old views go.
#callsite(autofill(loc))
pub fn View::moved_by(
  self : View,
  f : (Double, Double, Double) -> (Double, Double),
  ends : (Double, Double) -> Double,
  holds_leaving? : Bool = false,
  loc~ : SourceLoc,
) -> View {
  guard self.live() is Some(n) else { return self }
  n.moved_by = Some(f)
  // (what is leaving that holds it kept till its move is over, its end said: Tree::leave_ends)
  n.moved_holds = if holds_leaving { Some(ends) } else { None }
  n.moved_ends = Some(ends)
  if holds_leaving && !self.tree.leave_holders.contains(self.id()) {
    self.tree.leave_holders.push(self.id())
  }
  let tree = self.tree
  let at = self.at
  self.bind(loc~,
    MovedBy,
    // (followed at the size it is laid out, told as all of it is laid out and worked out again in that same pass
    // (Tree::sizes_told): what `f` and `ends` read at that size followed from the frame it comes to it; none laid out
    // yet, as nothing big. The clock followed only till its end, as that is drawn: View::drawn_past, told once then)
    By(fn() {
      let (w, h) = self.laid_size_told().unwrap_or((0.0, 0.0))
      // (a move's end: what is under a still pointer worked out again then, not as it goes)
      tree.hand_at_end(ends(w, h))
      let t = if self.drawn_past(ends(w, h)) {
        tree.clock.untracked()
      } else {
        tree.clock.get()
      }
      f(w, h, t)
    }),
    Place,
    fn(d) { tree.nodes[at].moved = d },
  )
  self
}

///|
/// How far node `n` of `tree` is moved by what moves it by how big it is laid out (View::moved_by), as laid out now, at
/// the moment drawn.
fn Tree::moved_of(self : Tree, n : Node) -> (Double, Double) {
  match n.moved_by {
    Some(f) => @signals.untracked(fn() { f(n.flex.width, n.flex.height, self.clock.get()) })
    None => (0.0, 0.0)
  }
}

///|
/// How far node `n` is drawn off where it is laid out across (off_y: down; each its own, no pair made for each node
/// placed): its offset, its shift by how big it is laid out, and how far what moves it by that moved it as it was
/// placed (View::moved_by).
fn off_x(n : Node) -> Double {
  n.look.dx + n.look.sx * n.flex.width + n.moved.0 + n.flip_across.0
}

///|
/// How far node `n` is drawn off where it is laid out down (off_x's other).
fn off_y(n : Node) -> Double {
  n.look.dy + n.look.sy * n.flex.height + n.moved.1 + n.flip_in.0
}

///|
/// How far node `n` is drawn off where it is laid out as it is laid out now (Tree::measured_now), what moves it by how
/// big it is asked at that size: where it goes, not where it was placed.
fn Tree::off_now(self : Tree, n : Node) -> (Double, Double) {
  let (mx, my) = self.moved_of(n)
  // (and as far as a column scrolls it now: Node's scroll_off)
  let (sx, sy) = self.scroll_off_now(n)
  (n.look.dx + n.look.sx * n.flex.width + mx + sx, n.look.dy + n.look.sy * n.flex.height + my + sy)
}

///|
/// How far it is drawn off where it is laid out in its own widths and heights, what it holds with it: its place's, as
/// big as it is laid out in the frame drawing it (a page slid off by its width moves with its room as that changes).
/// `ends`: when the slide carrying what it holds is over (-1 at rest), read by Tree::on_way_at.
#callsite(autofill(loc))
pub fn View::shift(self : View, d : Live[(Double, Double)], ends? : () -> Double, loc~ : SourceLoc) -> View {
  if ends is Some(e) {
    self.carried_by(e)
  }
  self.bind(loc~, Shift, d, Place, fn(d) {
    let n = self.tree.nodes[self.at]
    n.look.sx = d.0
    n.look.sy = d.1
  })
  self
}

///|
/// Declare when a motion of this node carrying what it holds (an entrance offset or scale, a place switch) ends (-1 at
/// rest), so Tree::on_way_at treats a layout jump inside it while it goes as a mid-motion jolt.
pub fn View::carries_until(self : View, ends : () -> Double) -> View {
  self.carried_by(ends)
  self
}

///|
/// The rounded rectangles it draws over its ground, under its shapes (@paint.Rect: native kind 0 rounded rectangles
/// from its top left, each in its own colour and corner radii): paint's.
#callsite(autofill(loc))
pub fn View::rects(self : View, rects : Live[Array[@paint.Rect]], loc~ : SourceLoc) -> View {
  self.bind(loc~, Rects, rects, Paint, fn(r) { self.tree.nodes[self.at].look.rects = r })
  self
}

///|
/// The lines it draws over its shapes (@paint.Line: round-capped strokes through points from its top left, each in its
/// own colour, as far along as it says), as an old view's box draws them (Ctx::lines): paint's.
#callsite(autofill(loc))
pub fn View::lines(self : View, lines : Live[Array[@paint.Line]], loc~ : SourceLoc) -> View {
  self.bind(loc~, Lines, lines, Paint, fn(l) { self.tree.nodes[self.at].look.lines = l })
  self
}

///|
/// How far what it draws itself is turned (radians), as it changes: about its middle, or where `drawn` about the middle
/// of what it draws (the box round its pieces as they are made, worked out as they are, not as it turns: a ring of
/// line pieces turned as an old view's cycle turns it, Ctx::cycle_look). Where it is drawn, not what it is (nothing of
/// it made again), nor where it takes a press, nor what it holds (a spinner's ring turning by the clock, View::cycle).
/// Place's.
#callsite(autofill(loc))
pub fn View::turn(self : View, r : Live[Double], drawn? : Bool = false, loc~ : SourceLoc) -> View {
  self.bind(loc~, Turn, r, Place, fn(r) {
    let n = self.tree.nodes[self.at]
    n.look.turn = r
    n.look.turn_drawn = drawn
  })
  self
}

///|
/// How far before its edges what it holds fades out towards them, each pixel by where it is (its start, top, end and
/// foot; 0: up to it whole), as it changes: not its own drawing, what it holds where it goes on past what shows of it
/// (a room opening on what comes, cut softly at both ends: as an old view's Ctx::fade_to). Where it is drawn, nothing
/// of it made again. Place's.
#callsite(autofill(loc))
pub fn View::fades(self : View, f : Live[(Double, Double, Double, Double)], loc~ : SourceLoc) -> View {
  self.bind(loc~, Fades, f, Place, fn(f) { self.tree.nodes[self.at].look.fades = f })
  self
}

///|
/// What it holds drawn stretched as Android's list is at an end as that changes (EdgeEffect's intensity `ov`, from its
/// top positive, from its foot negative; 0 none: HWUI's StretchEffect, each point of it where @view.stretch_map puts
/// it, its clips and fades inside it with it), as what draws it says; placement's (a scrolling page's list's:
/// Scroll::list).
#callsite(autofill(loc))
pub fn View::stretches(self : View, ov : Live[Double], loc~ : SourceLoc) -> View {
  self.bind(loc~, Stretch, ov, Place, fn(ov) { self.tree.nodes[self.at].look.stretch = ov })
  self
}

///|
/// How node `id` draws what it holds stretched (View::stretches; 0 for one let go).
pub fn Tree::stretch_of(self : Tree, id : NodeId) -> Double {
  if self.alive_id(id) {
    self.nodes[id.at].look.stretch
  } else {
    0.0
  }
}

///|
/// How far before its edges what node `id` holds fades out towards them (View::fades; none for one let go).
pub fn Tree::fades_of(self : Tree, id : NodeId) -> (Double, Double, Double, Double) {
  if self.alive_id(id) {
    self.nodes[id.at].look.fades
  } else {
    (0.0, 0.0, 0.0, 0.0)
  }
}

///|
/// Where node `at` is drawn bigger or smaller about, laid out `w` by `h` (View::scale's pivot): the middle of what it
/// and what it holds draw where it says `Drawn`; where `DrawnSide`, across the side of it what they draw is laid from, as
/// laid out now (Tree::drawn_side_of_box; where it shows none, the side it is laid at in what holds it:
/// Tree::pivot_held_side).
fn Tree::pivot_of(self : Tree, at : Int, w : Double, h : Double) -> (Double, Double) {
  let n = self.nodes[at]
  guard n.look.pivot.drawn() else { return n.pivot_at(w, h) }
  if n.drawn_stale {
    let words = Ref(0)
    n.drawn_box = self.drawn_box_of(at, lines=n.look.pivot is DrawnSide(_), words~)
    n.drawn_words = words.val
    n.drawn_stale = false
  }
  let (x0, y0, x1, y1) = n.drawn_box
  match n.look.pivot {
    // (DrawnSide: down, its share of its height, whatever is drawn)
    DrawnSide(fy) => (self.drawn_side_of_box(at, w, x0, x1, n.drawn_words), fy * h)
    _ => if x1 < x0 { (w / 2.0, h / 2.0) } else { ((x0 + x1) / 2.0, (y0 + y1) / 2.0) }
  }
}

///|
/// Across node `at`, `w` wide, the side what it and what it holds draw (from `x0` to `x1`, in its own terms) is laid
/// from (Pivot's DrawnSide), as Tree::drawn_box_of tells it in `words`: 1 its start (`x0`), 2 its middle, 3 its end (`x1`:
/// a reply, one's own bubble); told none, where the rooms either side of all it draws are the same within a point (one
/// short line of words filling it, nothing else drawn: a fader round it), the side it is laid at in what holds it
/// (Tree::pivot_held_side), else its middle (a line across with a label in its middle; a thing centred by what holds
/// it). The pivot is always all it draws' `x0`, `x1` or their middle; nothing drawn, its own middle. A line laid from an
/// edge belongs to that edge (the coordinator of the migration, 2026-11-14).
fn Tree::drawn_side_of_box(self : Tree, at : Int, w : Double, x0 : Double, x1 : Double, words : Int) -> Double {
  if x1 < x0 {
    w / 2.0
  } else if words == 1 {
    x0
  } else if words == 2 {
    (x0 + x1) / 2.0
  } else if words == 3 {
    x1
  } else if (x0 - (w - x1)).abs() <= 1.0 {
    self.pivot_held_side(at, x0, x1)
  } else {
    (x0 + x1) / 2.0
  }
}

///|
/// The side of node `at` (drawing from `x0` to `x1` across, in its own terms) that it is laid at in what holds it,
/// where it shows none of its own (Tree::drawn_side_of_box: as wide as what it draws, its words on one line): from it
/// out to the first column that holds it, its margin and that column's padding and border aside, with room to spare
/// across by more than a point (what lays out nothing of its own, a slot, passed), its start where the room before it
/// there is less by more than a point (a column's start), its end where the room after it is (a column laid at its end:
/// a reply's time under one's own bubble), else its middle. Room it is set in from a side by (its margin, a column's
/// padding hugging it: an indented step, a capsule round a short line) is no room to spare: the side is taken further
/// out, and where none further out shows one, its start where it is set in more from one side than the other by more
/// than a point (an indent at its start; a gutter kept at its end: what fills the rest stays at the start), else its
/// middle. Only across a column (what lays it out down its height): not past a row, whatever its structure says (its
/// place along the row is what is beside it, not a side: its middle), nor past a node that scrolls (where it is in what
/// is scrolled is no side of what shows).
/// Grown or shrunk about that side, it stays laid at it as it changes (the user, 2026-11-17: what is laid out is where
/// things rest; a short line at the end of its column shrinking about its middle drifted off that end each frame).
fn Tree::pivot_held_side(self : Tree, at : Int, x0 : Double, x1 : Double) -> Double {
  let mid = (x0 + x1) / 2.0
  // (how far it is set in from each side by margins and paddings hugging it, out to where it is now)
  let mut indent_l = 0.0
  let mut indent_r = 0.0
  let mut cur = at
  while true {
    let hi = self.box_holder(cur)
    guard hi >= 0 else { break }
    let h = self.nodes[hi]
    guard h.live else { return mid }
    // (a row: where along it is what is beside it, no side)
    guard h.flex.style.direction is (Column | ColumnReverse) else { return mid }
    // (what scrolls: what it holds is laid where it is scrolled, no side of what shows)
    guard h.scroll_held < 0 else { break }
    let c = self.nodes[cur]
    let (inset_l, inset_r) = self.insets_across(hi)
    let in_w = h.flex.width - inset_l - inset_r
    let cs = c.flex.style
    let ml = inset_across(cs.get_margin_left(), in_w)
    let mr = inset_across(cs.get_margin_right(), in_w)
    let cw = c.flex.width
    // (room to spare across past it and its margin: it is laid at a side of it, or its middle)
    if in_w - (cw + ml + mr) > 1.0 {
      let before = c.flex.left - inset_l - ml
      let after = h.flex.width - inset_r - mr - (c.flex.left + cw)
      return if before < after - 1.0 {
        x0
      } else if after < before - 1.0 {
        x1
      } else {
        mid
      }
    }
    indent_l = indent_l + inset_l + ml
    indent_r = indent_r + inset_r + mr
    cur = hi
  }
  if (indent_l - indent_r).abs() > 1.0 {
    x0
  } else {
    mid
  }
}

///|
/// How wide a padding or border across said `d` is, of a box whose holder is `outer` wide (a share of that, as CSS's).
fn inset_across(d : @flex.Dim, outer : Double) -> Double {
  match d {
    Pt(v) => v
    Pct(p) => if outer == outer { outer * p / 100.0 } else { 0.0 }
    Within(v) => if outer == outer { dmin(v, outer) } else { v }
    Auto => 0.0
  }
}

///|
/// How far in from its left and its right node `at` lays out what it holds: its padding and border there, as laid out
/// now (a share, of what holds it: the first holding it that is no slot).
fn Tree::insets_across(self : Tree, at : Int) -> (Double, Double) {
  let n = self.nodes[at]
  let st = n.flex.style
  let hh = self.box_holder(at)
  let outer = if hh >= 0 { self.nodes[hh].flex.width } else { n.flex.width }
  (
    inset_across(st.get_padding_left(), outer) + inset_across(st.get_border_left(), outer),
    inset_across(st.get_padding_right(), outer) + inset_across(st.get_border_right(), outer),
  )
}

///|
/// The one node `at` lays out in its flow (live, not left out of its row; a slot passed, what it holds laid out in
/// `at`), or -1 where it lays out none or several, or holds one laid out apart from its flow (Absolute: drawn where it
/// says, not where `at`'s room is).
fn Tree::only_laid(self : Tree, at : Int) -> Int {
  let one = Ref(-1)
  let many = Ref(false)
  fn see(i : Int) -> Unit {
    for k in self.nodes[i].kids {
      let c = self.nodes[k]
      if !c.live {
        continue
      }
      if c.slot {
        see(k)
      } else if c.flex.style.position is Absolute {
        many.val = true
      } else if !c.flex.left_out() {
        if one.val >= 0 {
          many.val = true
        }
        one.val = k
      }
    }
  }
  see(at)
  if many.val {
    -1
  } else {
    one.val
  }
}

///|
/// The room across node `at` (in its own terms) that what it draws is laid out in: down the one each holds that fills
/// its room across within a point (its margin with it), each drawing nothing of its own, inside the paddings and
/// borders of those, to the first that draws (its box) or lays out none or several (inside its own). An indent of what
/// holds what it draws (a column set in at its start, a step under its title) is no room of what it draws.
fn Tree::drawn_room_of(self : Tree, at : Int) -> (Double, Double) {
  let mut cur = at
  let mut x = 0.0
  let mut cw = self.nodes[at].flex.width
  while true {
    let n = self.nodes[cur]
    if !n.live || n.slot || draws_of(n) {
      break
    }
    let (il, ir) = self.insets_across(cur)
    let (l, r) = (x + il, x + cw - ir)
    let k = self.only_laid(cur)
    guard k >= 0 else { return (l, r) }
    let c = self.nodes[k]
    let cs = c.flex.style
    let ml = inset_across(cs.get_margin_left(), r - l)
    let mr = inset_across(cs.get_margin_right(), r - l)
    guard c.flex.width + ml + mr >= r - l - 1.0 else { return (l, r) }
    x = x + c.flex.left + off_x(c)
    cw = c.flex.width
    cur = k
  }
  (x, x + cw)
}

///|
/// How node `c` is laid across in `p`, the first holding it that is no slot (Tree::drawn_box_of's sides): 0 filling
/// its room there (its margin with it), told by what it holds; in a column, 1 at its start, 2 in its middle, 3 at its
/// end, by the room either side of it (a bubble laid at a column's end: its end); laid apart (Absolute), the side its
/// insets hold it to, else as in a column; in a row, 3 laid at its end (the row's lies_along End, its margin before it
/// taking all room left), 2 in its middle, else 4 one of a row laid from its start (its first, and what is beside that),
/// or 5 at its end past room left before it (beside an empty spacer growing: at its end only where nothing of the row
/// laid from its start draws).
fn Tree::laid_side(self : Tree, p : Int, c : Int) -> Int {
  let pn = self.nodes[p]
  let cn = self.nodes[c]
  let ps = pn.flex.style
  let cs = cn.flex.style
  let (il, ir) = self.insets_across(p)
  let (l, r) = (il, pn.flex.width - ir)
  let ml = inset_across(cs.get_margin_left(), r - l)
  let mr = inset_across(cs.get_margin_right(), r - l)
  let before = cn.flex.left - l - ml
  let after = r - mr - (cn.flex.left + cn.flex.width)
  let by_room = fn() {
    if cn.flex.width + ml + mr >= r - l - 1.0 {
      0
    } else if before < after - 1.0 {
      1
    } else if after < before - 1.0 {
      3
    } else {
      2
    }
  }
  let auto_l = cs.get_margin_left() is Auto
  let auto_r = cs.get_margin_right() is Auto
  if cs.position is Absolute {
    let held_l = !(cs.get_inset_left() is Auto)
    let held_r = !(cs.get_inset_right() is Auto)
    if held_r && !held_l {
      3
    } else if held_l && !held_r {
      1
    } else {
      by_room()
    }
  } else if ps.direction is (Column | ColumnReverse) {
    by_room()
  } else if ps.direction is RowReverse {
    // (laid from its right: its start is its end across)
    if ps.justify is FlexEnd {
      4
    } else if ps.justify is Center {
      2
    } else {
      3
    }
  } else if (ps.justify is FlexEnd && before > 1.0) || (auto_l && !auto_r) {
    3
  } else if ps.justify is Center || (auto_l && auto_r) {
    2
  } else if after <= 1.0 && before > 1.0 {
    5
  } else {
    4
  }
}

///|
/// Whether node `n` draws something of its own: a ground, words, shapes, lines, a picture, or an old view it hosts.
fn draws_of(n : Node) -> Bool {
  let l = n.look
  // (a ground of no opacity draws nothing: ui's paint of it, an old view's box's grounded)
  (l.ground & 0xFFL) != 0L ||
  (l.ground_over & 0xFFL) != 0L ||
  (l.edge.0 > 0.0 && (l.edge.1 & 0xFFL) != 0L) ||
  (l.ring.0 > 0.0 && (l.ring.2 & 0xFFL) != 0L) ||
  l.image is Some(_) ||
  l.words != "" ||
  !l.runs.is_empty() ||
  !l.rects.is_empty() ||
  !l.shapes.is_empty() ||
  !l.lines.is_empty() ||
  l.picture is Some(_) ||
  n.hosted
}

///|
/// Whether node `n` draws its words and nothing else of its own (draws_of's).
fn words_alone(n : Node) -> Bool {
  let l = n.look
  (l.words != "" || !l.runs.is_empty()) &&
  (l.ground & 0xFFL) == 0L &&
  !(l.edge.0 > 0.0 && (l.edge.1 & 0xFFL) != 0L) &&
  l.image is None &&
  l.rects.is_empty() &&
  l.shapes.is_empty() &&
  l.lines.is_empty() &&
  l.picture is None &&
  !n.hosted
}

///|
/// The box round what node `at` and what it holds draw, where it is its own: the boxes of those with a ground or an
/// edge, words, shapes, lines, a picture or an old view of their own, each where it is laid out and drawn off
/// (View::offset, View::shift); none (its left past its right) where nothing does. `lines` (Pivot's DrawnSide): one
/// that draws words alone across as its lines are laid out, not as its box is (a reply's words in a node as wide as its
/// column); and told `words` the side it is laid from (Tree::drawn_side_of_box's: 1 its start, 2 its middle, 3 its end,
/// 0 none shown), in this order, the rooms taken inside the room what it draws is laid out in (Tree::drawn_room_of: an
/// indent of what holds it is no room of its): 1. where the rooms before and after all it draws differ by more than a
/// point, the side with less: its start; its end only where something drawn is laid at an end (a bubble at a column's
/// end, at a row's end), else its start where it is laid from a row's start or set in at its start (a row's icon with
/// room round it in its box, its time at the row's end; an indented step); 2. else the side with less room of what it
/// draws that does not itself fill across (a ground as wide as the column with short words at its start: its start;
/// a reply whose paragraph fills, its avatar and name at its start: its start), its end again only so laid; 3. else as
/// its widest words drawn alone are laid where that shows (several lines, or one shorter than its node by more than a
/// point): from their start, its start; centred, its middle; 4. else its start where it is set in at its start or laid
/// from a row's start with nothing at an end; else none. How each is laid (Tree::laid_side) is taken where it is first
/// laid in less than its holder's room, or along a row, down from `at`, what it holds laid as it is. Each thing drawn
/// kept across as it is walked (`lines` only), looked over once at the end.
fn Tree::drawn_box_of(
  self : Tree,
  at : Int,
  lines? : Bool = false,
  words? : Ref[Int] = Ref(0),
) -> (Double, Double, Double, Double) {
  self.work.drawn_boxes = self.work.drawn_boxes + 1
  let box = [1.0e30, 1.0e30, -1.0e30, -1.0e30]
  // (the widest words drawn alone: their lines' width, where they lie, whether how they are laid shows in their node,
  // whether centred)
  let widest = Ref((0.0, 0.0, 0.0, false, false))
  // (where each thing it draws lies across, for the side what does not fill across lies nearer: `lines` only)
  let spans : Array[(Double, Double)] = []
  // (something drawn laid at an end; something drawn laid from a row's start; something drawn at a row's end past room
  // left before it: `lines` only, Tree::laid_side's)
  let end_laid = Ref(false)
  let row_start = Ref(false)
  let row_end = Ref(false)
  // (`p`: the first holding `i` that is no slot, -1 none; `side`: how what holds it is laid, 0 none yet)
  fn take(i : Int, ox : Double, oy : Double, p : Int, side : Int) -> Unit {
    let m = self.nodes[i]
    if !m.live {
      return
    }
    let side = if lines && side == 0 && p >= 0 && !m.slot { self.laid_side(p, i) } else { side }
    let draws = draws_of(m)
    m.drew = draws
    m.drawn_off = (m.look.dx + m.moved.0 + m.flip_across.0, m.look.dy + m.moved.1 + m.flip_in.0, m.look.sx, m.look.sy)
    if draws && m.flex.width > 0.0 && m.flex.height > 0.0 {
      // (lines: one that draws only words draws its lines across, not its box: as wide as the widest, at its start or
      // in its middle as its words stand)
      let (x0, x1) = match (lines, m.flex.measure) {
        (true, Some(f)) if words_alone(m) => {
          let (lw, lh) = f(m.flex.width, @flex.MeasureMode::AtMost, m.flex.height, @flex.MeasureMode::Exactly)
          let lw = if lw < m.flex.width { lw } else { m.flex.width }
          let at = if m.look.words_center { (m.flex.width - lw) / 2.0 } else { 0.0 }
          // (the widest: how it is laid shows where it is on several lines, or on one shorter than its node by more than
          // a point)
          let line = m.look.words_look.line * (if m.words_as_said { 1.0 } else { (self.env.words_scale)() })
          if lw > widest.val.0 {
            widest.val = (lw, ox + at, ox + at + lw, lw < m.flex.width - 1.0 || lh > line * 1.5, m.look.words_center)
          }
          (ox + at, ox + at + lw)
        }
        _ => (ox, ox + m.flex.width)
      }
      if lines {
        spans.push((x0, x1))
        match side {
          3 => end_laid.val = true
          4 => row_start.val = true
          5 => row_end.val = true
          _ => ()
        }
      }
      box[0] = if x0 < box[0] { x0 } else { box[0] }
      box[1] = if oy < box[1] { oy } else { box[1] }
      box[2] = if x1 > box[2] { x1 } else { box[2] }
      box[3] = if oy + m.flex.height > box[3] { oy + m.flex.height } else { box[3] }
    }
    let q = if m.slot { p } else { i }
    for k in m.kids {
      let c = self.nodes[k]
      // (a slot lays out nothing of its own: what it holds is placed in this one, as Tree::place places it)
      if c.slot {
        take(k, ox, oy, q, side)
      } else {
        take(k, ox + c.flex.left + off_x(c), oy + c.flex.top + off_y(c), q, side)
      }
    }
  }
  take(at, 0.0, 0.0, if self.nodes[at].slot { self.box_holder(at) } else { -1 }, 0)
  words.val = 0
  guard lines && box[2] >= box[0] else { return (box[0], box[1], box[2], box[3]) }
  let w = self.nodes[at].flex.width
  let (in_l, in_r) = self.drawn_room_of(at)
  // (set in at its start: an indent of what holds what it draws)
  let set_in = in_l > w - in_r + 1.0
  let has_end = end_laid.val || (row_end.val && !row_start.val)
  let from_start = row_start.val || set_in
  let (lo, hi) = (box[0], box[2])
  let (before, after) = (lo - in_l, in_r - hi)
  let mut a = 1.0e30
  let mut b = -1.0e30
  for sp in spans {
    if !(sp.0 <= lo + 1.0 && sp.1 >= hi - 1.0) {
      a = if sp.0 < a { sp.0 } else { a }
      b = if sp.1 > b { sp.1 } else { b }
    }
  }
  let (lw, _, _, shows, centred) = widest.val
  words.val = if before < after - 1.0 {
    1
  } else if after < before - 1.0 && has_end {
    3
  } else if after < before - 1.0 && from_start {
    1
  } else if b >= a && a - lo < hi - b - 1.0 {
    1
  } else if b >= a && hi - b < a - lo - 1.0 && has_end {
    3
  } else if lw > 0.0 && shows {
    if centred {
      2
    } else {
      1
    }
  } else if set_in || (row_start.val && !has_end) {
    1
  } else {
    0
  }
  (box[0], box[1], box[2], box[3])
}

///|
/// A room opening on what it holds (`share` of it open, 0 … 1; None: as tall as what it holds, or as said), as it
/// changes: as tall as that share of what it holds comes to at its width, what it holds laid out whole in its middle
/// (past it at both ends as it is not all open), its height and what it holds's of the same layout, whatever that
/// comes to as it opens (its words or its width changed meanwhile); `from_foot`: what it holds laid out at its foot instead,
/// past its top (what stands on its foot stays as it opens and closes). Layout's.
#callsite(autofill(loc))
pub fn View::opens(self : View, share : Live[Double?], from_foot? : Bool = false, loc~ : SourceLoc) -> View {
  self.bind(loc~, Opens, share, Layout, fn(k) {
    let st = self.tree.nodes[self.at].flex.style
    match k {
      Some(k) => {
        st.content_share = k
        st.justify = if from_foot { FlexEnd } else { Center }
      }
      None => {
        st.content_share = 0.0 / 0.0
        st.justify = FlexStart
      }
    }
  })
  self
}

///|
/// Whether what it holds past its edges fades out towards them, each pixel by where it is (View::fades), as far before
/// each as it reaches past it and no further than half of what shows (an old view's cut_soft), worked out where it is
/// laid out as it is composed: a room opening on what it holds cut softly at both ends. Place's.
#callsite(autofill(loc))
pub fn View::cuts_softly(self : View, on : Live[Bool], loc~ : SourceLoc) -> View {
  self.bind(loc~, CutsSoftly, on, Place, fn(on) { self.tree.nodes[self.at].look.cut_soft = on })
  self
}

///|
/// What node `id` holds past its top and its foot as it is laid out, and how tall it is (where it cuts softly:
/// View::cuts_softly; None where it does not, or is let go).
pub fn Tree::cut_soft_of(self : Tree, id : NodeId) -> (Double, Double, Double)? {
  guard self.alive_id(id) && self.nodes[id.at].look.cut_soft else { return None }
  let h = self.nodes[id.at].flex.height
  // (the top and foot of what it holds, as laid out in it)
  let (top, foot) = (Ref(0.0), Ref(h))
  fn reach(i : Int, oy : Double) -> Unit {
    for k in self.nodes[i].kids {
      let c = self.nodes[k]
      if !c.live {
        continue
      }
      if c.slot {
        reach(k, oy)
      } else {
        let y = oy + c.flex.top
        if y < top.val {
          top.val = y
        }
        if y + c.flex.height > foot.val {
          foot.val = y + c.flex.height
        }
      }
    }
  }
  reach(id.at, 0.0)
  Some((-top.val, foot.val - h, h))
}

///|
/// How far it, and what it holds with it, is drawn off where it is laid out (points), as it changes: where it is drawn
/// only, pressed and found where it is laid out (a thing on its way from where its cause found it to where it is laid
/// out now: @motion's Moves::moves_with). Place's: nothing of it laid out or made again. Drawn off by whole pixels of
/// the host's, so that words carried with it stay crisp; `exact`: by as far as is said, parts of a pixel too, for what
/// goes so slowly that a pixel is many frames (a thin line following a clock: by whole pixels it is seen to step). What
/// it holds is carried by the same, its words too: off the pixels while it is, as crisp as ever where it comes to rest
/// on them.
#callsite(autofill(loc))
pub fn View::drawn_off(self : View, d : Live[(Double, Double)], exact? : Bool = false, loc~ : SourceLoc) -> View {
  let look = self.tree.nodes[self.at].look
  if look.drawn_exact != exact {
    look.drawn_exact = exact
    self.tree.places_rev = self.tree.places_rev + 1
  }
  self.bind(loc~, DrawnOff, d, Place, fn(d) {
    self.tree.nodes[self.at].look.drawn_off = d
    self.tree.places_rev = self.tree.places_rev + 1
  })
  self
}

///|
/// How a node's own ground is drawn other than as it is laid out (View::ground_drawn): how far off where it is laid out
/// across and down, how much wider and taller (points, from its top left), and how round its corners are drawn (top
/// left, then round it; None: as it says, View::radius and View::corners).
#derive(Eq, Debug)
pub(all) struct GroundShape {
  dx : Double
  dy : Double
  dw : Double
  dh : Double
  corners : (Double, Double, Double, Double)?
}

///|
/// A ground drawn as it is laid out: off by nothing, as big, as round as it says.
pub let ground_as_laid : GroundShape = { dx: 0.0, dy: 0.0, dw: 0.0, dh: 0.0, corners: None }

///|
/// Whether it says the ground is drawn other than as it is laid out.
pub fn GroundShape::reshaped(self : GroundShape) -> Bool {
  self.dx != 0.0 || self.dy != 0.0 || self.dw != 0.0 || self.dh != 0.0 || self.corners is Some(_)
}

///|
/// How its own ground is drawn other than as it is laid out (GroundShape: off, bigger, rounder; points, from its top
/// left), as it changes: all of its ground (its shadow, its glass, its fill, its edge), as a shape going on its own; not
/// what it holds, which is where its layout puts it (each said to go itself); pressed where it is laid out (a thing
/// changing shape for its cause: @motion's Moves::reshapes). Place's: nothing of it made again.
#callsite(autofill(loc))
pub fn View::ground_drawn(self : View, d : Live[GroundShape], loc~ : SourceLoc) -> View {
  self.bind(loc~, GroundDrawn, d, Place, fn(d) { self.tree.nodes[self.at].look.ground_drawn = d })
  self
}

///|
/// Foreground optical lens applied to what this node holds (ContentLens: offscreen Gaussian defocus, spherical bevel
/// refraction, alpha, clipped to the node's drawn rounded-rect SDF). Zero overhead when resting (`blur <= 0.05` and
/// `refraction <= 0.05`). Place's: nothing of it made again.
#callsite(autofill(loc))
pub fn View::content_lens(self : View, lens : Live[@paint.ContentLens], loc~ : SourceLoc) -> View {
  self.bind(loc~, ContentLens, lens, Place, fn(l) { self.tree.nodes[self.at].look.content_lens = l })
  self
}

///|
/// Foreground optical lens of node `id` (View::content_lens; none for one let go).
pub fn Tree::content_lens_of(self : Tree, id : NodeId) -> @paint.ContentLens {
  if self.alive_id(id) {
    self.nodes[id.at].look.content_lens
  } else {
    @paint.ContentLens::none()
  }
}

///|
/// How node `id` draws its own ground other than as it is laid out (View::ground_drawn; as laid out for one let go).
pub fn Tree::ground_drawn_of(self : Tree, id : NodeId) -> GroundShape {
  if self.alive_id(id) {
    let n = self.nodes.unsafe_get(id.at)
    // (by how tall the one it follows shows, given it where it is drawn: View::shown_by)
    let g = if !self.paint_map_has(id.at, PAINT_MAP_SHOWN_BY) {
      n.look.ground_drawn
    } else {
      match self.shown_bys.get(id.at) {
        Some((of, f)) if self.alive_id(of) => f(self.nodes[of.at].flex.height)
        _ => n.look.ground_drawn
      }
    }
    // (drawn shorter as what it holds changes in a block of a page's list said `flips`, View::flip_in; and narrower,
    // its corners on their way, where the block is as wide as it was)
    let less = n.flip_in.1
    let less_w = n.flip_across.1
    let g = if less != 0.0 || less_w != 0.0 { { ..g, dh: g.dh - less, dw: g.dw - less_w } } else { g }
    match n.flip_round {
      Some(r) => { ..g, corners: Some(r) }
      None => g
    }
  } else {
    ground_as_laid
  }
}

///|
/// How much shorter than it is laid out node `id` is cut as it is drawn: a leaf grown inside a block of a page's list
/// said `flips` (View::scrolls_window's flip_in), drawn at its size from the first frame and cut as tall as its way has
/// it, opened from its top, never drawn over what is under it in its block as that comes down; none for any other.
pub fn Tree::grown_cut_of(self : Tree, id : NodeId) -> Double {
  guard self.alive_id(id) else { return 0.0 }
  self.grown_cut_at(id.at)
}

///|
/// Tree::grown_cut_of's, of the node at `at`: one that draws something (words, pieces, a picture, shapes); a ground
/// alone (a box that holds nothing, its ground its look) is drawn as tall as it is grown, its ground shorter
/// (Tree::ground_drawn_of), cut by nothing.
fn Tree::grown_cut_at(self : Tree, at : Int) -> Double {
  let n = self.nodes[at]
  let less = n.flip_in.1
  if less > 0.0 &&
    (n.look.words.length() > 0 ||
    n.look.runs.length() > 0 ||
    n.look.image is Some(_) ||
    n.look.shapes.length() > 0) &&
    !n.kids.iter().any(fn(k) { self.nodes[k].live }) {
    less
  } else {
    0.0
  }
}

///|
/// What hosts the tree draws it at `g` device pixels a point (0: none said): what is drawn off where it is laid out is
/// drawn off by whole pixels (View::drawn_off).
pub fn Tree::set_pixel_grid(self : Tree, g : Double) -> Unit {
  if g != self.pixel_grid {
    self.places_rev = self.places_rev + 1
  }
  self.pixel_grid = g
}

///|
/// The thumbs of its columns' bars living now (View::scroll_bar's), for a test: where each takes the pointer is
/// Tree::input_bounds'.
pub fn Tree::thumbs_now(self : Tree) -> Array[NodeId] {
  self.thumbs.values().filter(fn(id) { self.is_thumb(id) }).collect()
}

///|
/// Whether node `id` is the thumb of one of its columns' bars (View::scroll_bar's), living.
pub fn Tree::is_thumb(self : Tree, id : NodeId) -> Bool {
  self.thumbs.get(id.at) == Some(id) && self.nodes[id.at].live
}

///|
/// How many device pixels a point its host sets a page's list's rows on (0: anywhere: a Tester's, unless it says
/// otherwise; ui's Ctx::rows_on_grid), said as each frame begins, before anything of it is laid out: each such list's
/// rows (View::scrolls with Scroll::list, up and down) laid out as tall as whole pixels (@flex.Style's rows_grid: what
/// is laid out, read and scrolled by all that reads it), and moved alike so the first one's top is on one (rows_placed),
/// as an old view's list's are (ui's Ctx::row_slot, Ctx::rows_on_pixels). Changed, each such list laid out and placed
/// again, and what reads how tall its rows are (rows_slot) told.
pub fn Tree::set_rows_grid(self : Tree, g : Double) -> Unit {
  if self.rows_grid == g {
    return
  }
  self.rows_grid = g
  for at in self.rows_lists {
    if self.nodes[at].live && self.nodes[at].list_rows {
      self.nodes[at].flex.style.rows_grid = g
      self.layout_marked_at(at)
      self.place_marked_at(at)
    }
  }
  self.rows_grid_said.set(g)
}

///|
/// How tall a row `h` laid out as tall is laid out in a page's list (Tree::set_rows_grid): as tall as whole pixels where
/// its host sets its rows on them, else as it is; followed, told as that changes.
pub fn Tree::rows_slot(self : Tree, h : Double) -> Double {
  rows_slot_on(h, self.rows_grid_said.get())
}

///|
/// The pixels a point where a page's list sets its rows on them (Tree::rows_slot's grid; 0: none), followed.
pub fn Tree::rows_grid_now(self : Tree) -> Double {
  self.rows_grid_said.get()
}

///|
/// How tall a row `h` laid out as tall is laid out on a grid of `g` pixels a point (Tree::rows_slot; 0: as it is).
pub fn rows_slot_on(h : Double, g : Double) -> Double {
  if g > 0.0 {
    (h * g - 0.000001).ceil() / g
  } else {
    h
  }
}

///|
/// How tall a row `h` tall on its way (`st`'s come_*, at `at`) to `goal` is laid out on a grid of `g` pixels a point: as
/// flex lays it there (flex's rows_on_way), between its rests as laid, its end where not laid out yet as it will be; as
/// rows_slot_on past its end.
fn rows_way_on(st : @flex.Style, h : Double, goal : Double, at : Double, g : Double) -> Double {
  if st.come_curtain() is Some(_) {
    if g > 0.0 {
      (h * g + 0.5).floor() / g
    } else {
      h
    }
  } else if !(st.come_ends == st.come_ends && at >= st.come_ends) {
    @flex.rows_on_way(h, st.come_from, goal, g)
  } else {
    rows_slot_on(h, g)
  }
}

///|
/// Node `at` a page's list's rows' holder (Tree::set_rows_grid), its rows laid out on the grid there is; those let go
/// since no more counted. Made in a row of another such list, a fault (rows_list_nested_said).
fn Tree::rows_list(self : Tree, at : Int) -> Unit {
  let keep = self.rows_lists.filter(fn(i) { i != at && self.nodes[i].live && self.nodes[i].list_rows })
  self.rows_lists.clear()
  self.rows_lists.append(keep)
  self.rows_lists.push(at)
  self.nodes[at].list_rows = true
  self.nodes[at].flex.style.rows_grid = self.rows_grid
  self.layout_marked_at(at)
  match self.rows_list_nested_said(at) {
    Some(said) => self.fault({ at, gen: self.nodes[at].gen }, said)
    None => ()
  }
}

///|
/// Where node `at`, a page's list's rows' holder, is made in a row of another's, what is wrong said: which two lists
/// and the row, each where it was made (Tree::source_of). The walk puts a list's rows on its host's grid by the holder it
/// last came to (Tree::each_drawn_in_order's `rows_at`), so the outer's rows after the inner would be drawn where their
/// sums put them, not on the grid's own numbers; asked once, as the inner is made, never as a frame is drawn.
fn Tree::rows_list_nested_said(self : Tree, at : Int) -> String? {
  let mut row = at
  let mut p = self.nodes[at].parent
  while p >= 0 {
    if self.nodes[p].list_rows {
      let place = fn(i : Int) {
        let (made, part) = self.source_of({ at: i, gen: self.nodes[i].gen })
        if part == "" || part == made {
          made
        } else {
          "\{made} (in a part asked for at \{part})"
        }
      }
      let list_of = fn(i : Int) { if self.nodes[i].parent >= 0 { self.nodes[i].parent } else { i } }
      return Some(
        "a page's list made in a row of another page's list (View::scrolls_window in a row of one): the outer's rows after it would not be put on its host's grid; the inner made at \{place(list_of(at))}, in the row made at \{place(row)}, of the list made at \{place(list_of(p))}",
      )
    }
    if !self.nodes[p].slot {
      row = p
    }
    p = self.nodes[p].parent
  }
  None
}

///|
/// The first row of the list node `at` holds: what it holds first, through any slot, not left out of its row (-1: none).
fn Tree::first_row(self : Tree, at : Int) -> Int {
  for k in self.nodes[at].kids {
    let m = self.nodes[k]
    if m.slot {
      let r = self.first_row(k)
      if r >= 0 {
        return r
      }
    } else if !m.flex.left_out() {
      return k
    }
  }
  -1
}

///|
/// Where node `at` is laid out down the window, each that holds it where it is laid out, those a column scrolls moved
/// as far as it scrolls them, nothing drawn off (an old view's place in its layout, an old list's scrolled).
fn Tree::rows_laid_y(self : Tree, at : Int) -> Double {
  let mut y = 0.0
  let mut i = at
  while i >= 0 {
    let m = self.nodes[i]
    if !m.slot {
      y = y + m.flex.top
      if m.parent >= 0 && self.nodes[m.parent].scroll_held == i {
        y = y + m.look.dy + self.scroll_off_now(m).1
      }
    }
    i = m.parent
  }
  y
}

///|
/// Where a page's list's row is drawn down the window, `y` as it was summed there, on its host's grid of `g` pixels a
/// point (Tree::set_rows_grid): the grid's own number for the pixel it is on. Its top is on one wherever it is scrolled
/// (Tree::rows_placed), but come to as a sum of where the list is, how far it is scrolled and where the row is laid
/// out in it, numbers each path to a state (scrolled there, asked there, made there) comes to otherwise, so its last
/// bits went by the path; put on the grid's own number after the last of the sum, the same however it came there
/// (list_three_paths_test).
pub fn row_on_grid(y : Double, g : Double) -> Double {
  (y * g).round() / g
}

///|
/// Node `at`'s row in the page's list whose rows' holder is `rows_at` in the drawn order (Node's grid_put), and the
/// lowest top, as drawn in the walk whose tops are `wy`, of what cuts it on the way up to that row (the row's own
/// among them, where it cuts): what it is in a row of, -1 where it is in none.
fn Tree::grid_row_of(self : Tree, at : Int, rows_at : Int, wy : FixedArray[Double]) -> (Int, Double) {
  let mut top = @double.neg_infinity
  let mut i = self.nodes[at].parent
  while i >= 0 {
    let o = self.order_of[i]
    if o >= 0 && self.nodes[i].look.clips && wy.unsafe_get(o) > top {
      top = wy.unsafe_get(o)
    }
    if o >= 0 && self.order_holder[o] == rows_at {
      return (i, top)
    }
    i = self.nodes[i].parent
  }
  (-1, top)
}

///|
/// Node `at` placed `y` down in what holds it, as a page's list's rows are (Tree::set_rows_grid): such a list moved less
/// than a pixel so its first row's top is on the grid, that row where it is laid out, the list where it is scrolled to
/// (ui's Ctx::rows_on_pixels); else where it is.
fn Tree::rows_placed(self : Tree, at : Int, y : Double) -> Double {
  let n = self.nodes[at]
  let g = self.rows_grid
  guard n.list_rows && g > 0.0 else { return y }
  let first = self.first_row(at)
  guard first >= 0 else { return y }
  let top = self.rows_laid_y(n.parent) + y + self.nodes[first].flex.top
  y + (top * g).round() / g - top
}


///|
/// Each change told the tree from now on (a signal set outside or a batch of them, an event, a moment come on the
/// timeline) laid out and placed once it is told whole (a frame drawn after or none): where things stand as the next
/// comes is where that one left them (View::placed_window_now), for what moves from there for its cause. As long as
/// this node lives, and is not put by at rest (View::on_rest): none while it rests, again as it wakes.
pub fn View::laid_before_causes(self : View) -> Unit {
  guard self.alive() else { return }
  self.when_active(fn() {
    self.tree.before_causes = self.tree.before_causes + 1
    fn() { self.tree.before_causes = self.tree.before_causes - 1 }
  })
  |> ignore
}

///|
/// Like `View::laid_before_causes`, for `@motion.moves_for`: settles eagerly when `transitions_only_set == 0`
/// (un-gated trees) and defers settlement until a frame or the entry of `@view.transition` when `transitions_only` is
/// active, avoiding redundant synchronous full-tree layout at the end of non-transition events.
pub fn View::laid_before_moves(self : View) -> Unit {
  guard self.alive() else { return }
  self.when_active(fn() {
    self.tree.moves_causes = self.tree.moves_causes + 1
    fn() { self.tree.moves_causes = self.tree.moves_causes - 1 }
  })
  |> ignore
}

///|
/// Where it was last placed in the window, and how big (each that holds it where it was placed too: its layout's place
/// and its offset), drawn off and grown or shrunk by nothing: as it stood before a change told now is laid out, in the
/// terms of laid_window_now (for what moves from there for that change's cause, said once at that moment).
pub fn View::placed_window_now(self : View) -> (Double, Double, Double, Double) {
  if self.transition_gate() && self.tree.moves_causes > 0 && self.tree.unsettled_at >= 0.0 && self.tree.unsettled_clean {
    @signals.start_batch()
    self.tree.settle_unsettled_layout_now()
    @signals.end_batch_in_turn()
  }
  guard self.live() is Some(n) else { return (0.0, 0.0, 0.0, 0.0) }
  let mut x = 0.0
  let mut y = 0.0
  let mut i = self.at
  while i >= 0 {
    let m = self.tree.nodes[i]
    if !m.slot {
      x = x + m.lx
      y = y + m.ly
      // (and as far as a column scrolled it as it was placed (Node's scroll_shown): what it was placed by, not what the
      // column was told since (a page's list at its foot, reaching further by the keys a change brings before it is laid
      // out again: what was drawn did not move by it); never placed so, as far as it scrolls it now)
      if m.scroll_off is Some(_) {
        let (sx, sy) = match m.scroll_shown {
          Some(o) => o
          None => self.tree.scroll_off_now(m)
        }
        x = x + sx
        y = y + sy
      }
    }
    i = m.parent
  }
  (x, y, n.lw, n.lh)
}

///|
/// Node `id` as it was last placed against how it is laid out now, for a Tester's check that what a frame draws was
/// placed by the layout it draws by (tester_placed.mbt): whether it was placed at all, how big it was placed, how big it
/// is laid out. None: no such node.
pub fn Tree::placed_against_laid(self : Tree, id : NodeId) -> (Bool, Double, Double, Double, Double)? {
  guard id.at >= 0 && id.at < self.nodes.length() else { return None }
  let n = self.nodes[id.at]
  guard n.live && n.gen == id.gen else { return None }
  Some((n.placed, n.lw, n.lh, n.flex.width, n.flex.height))
}

///|
/// The clock set to `ms` and what is bound to it worked out there (what follows a way: View::drawn_while), as the
/// layout at that moment asks (Tree::measured_now, View::grows_now); untracked, its caller's.
fn Tree::bound_at(self : Tree, ms : Double) -> Unit {
  self.clock_to(ms, beat=true)
  self.pull()
  self.draining += 1
  let mut i = 0
  while i < self.bindings_due.length() {
    let b = self.bindings_due[i]
    if b.queued {
      (b.run)()
    }
    i = i + 1
  }
  self.draining -= 1
  clear_bounds(self.bindings_due)
  self.after_bindings_run()
}

///|
fn Tree::after_bindings_run(self : Tree) -> Unit {
  while !self.after_bindings.is_empty() {
    let batch = self.after_bindings.copy()
    clear_runs(self.after_bindings)
    for f in batch {
      f()
    }
  }
}

///|
/// Whether it was ever placed: where it stood before a change told now (placed_window_now) is somewhere, not nowhere
/// (none of what is made for that change, or since the last was placed).
pub fn View::was_placed(self : View) -> Bool {
  guard self.live() is Some(n) else { return false }
  n.placed
}

///|
/// What was told worked out and laid out as of the logic's moment, nothing placed by it (each node where it was placed
/// till a frame or a change's end places things, by this same layout): where a change under way lays things out, read
/// by what goes from where they stood to there for its cause (View::laid_window_now), the same for all that read it in
/// that change.
fn Tree::measured_now(self : Tree) -> Unit {
  // (asked as that layout is under way, by what a room's fill makes in it reading how tall it is laid out as it is made
  // (reveal_node): that layout as it stands, none begun inside it, which would place what it lays out from its own
  // generation and leave what the one under way laid out unplaced)
  if self.last_w <= 0.0 || self.measuring {
    return
  }
  // (asked in a change holding its boxes: those put first)
  self.boxes_flushed()
  let at = self.logic_said()
  let shown = self.clock.untracked()
  // (its clock set to the moment and back: what that tells is no change of its own to settle after)
  let was_standing = self.standing
  self.standing = true
  @signals.untracked(fn() {
    self.bound_at(at)
    self.flush_soft_min()
    if self.layout_due && self.measured_gen < 0 {
      let g = @flex.computes() + 1
      self.alone_laid_out()
      let root = self.nodes[0].flex
      if root.dirty || !root.p_ok || root.p_kw != self.last_w || root.p_kh != self.last_h {
        self.work.computes = self.work.computes + 1
        self.measuring = true
        self.laids = self.laids + 1
        @flex.compute(root, width=self.last_w, height=self.last_h, round=false, reuse=true)
        self.layout_marks_invalidate()
        self.measuring = false
      }
      // (what goes beside another as wide as it, as wide as that is laid out now, laid out so: Tree::besides_widened_now)
      self.besides_widened_now()
      self.measured_gen = g
      // (placed by once things are placed, whatever is laid out again before that: from the first of what was laid out
      // and not placed yet)
      if self.walk_from < 0 || g < self.walk_from {
        self.walk_from = g
      }
    }
  })
  if shown != at {
    @signals.untracked(fn() {
      self.clock_to(shown, beat=true)
    })
  }
  self.standing = was_standing
}

///|
/// Where it is laid out in the window as of the logic's moment, and how big (as laid_place_now, each that holds it where
/// it is laid out too, drawn off and grown or shrunk by nothing): where a change told now puts it, said once at that
/// moment, never followed. What goes beside another (View::beside), it or what holds it, where it goes beside it as
/// that is laid out then (Tree::laid_window_at), not where it is laid out of its own (its holder's top left).
pub fn View::laid_window_now(self : View) -> (Double, Double, Double, Double) {
  guard self.live() is Some(n) else { return (0.0, 0.0, 0.0, 0.0) }
  self.tree.measured_now()
  let (x, y) = self.tree.laid_window_at(self.at, [])
  (x, y, self.tree.laid_width_of(self.at), n.flex.height)
}

///|
/// Where it was last placed in what holds it, and how big (its layout's place and its offset: the frame's, or a
/// change's brought to its moment), drawn off nothing: as it stood before a change told now is laid out (for what moves
/// from there for that change's cause, said once at that moment, never followed).
pub fn View::placed_now(self : View) -> (Double, Double, Double, Double) {
  guard self.live() is Some(n) else { return (0.0, 0.0, 0.0, 0.0) }
  (n.lx, n.ly, n.lw, n.lh)
}

///|
/// Where it is laid out in what holds it as of the logic's moment, and how big (what the change under way set so far
/// counted, as a frame would lay it out; its offset with it): where it goes for that change's cause, said once at that
/// moment (View::laid_size's terms), never followed.
pub fn View::laid_place_now(self : View) -> (Double, Double, Double, Double) {
  guard self.live() is Some(n) else { return (0.0, 0.0, 0.0, 0.0) }
  self.tree.measured_now()
  // (beside another: where it goes beside it, in what holds it's terms, Tree::beside_laid)
  if self.tree.beside_laid(self.at, []) is Some((bx, by)) {
    let (hx, hy) = if n.parent >= 0 { self.tree.laid_window_at(n.parent, []) } else { (0.0, 0.0) }
    return (bx - hx, by - hy, self.tree.laid_width_of(self.at), n.flex.height)
  }
  let (dx, dy) = self.tree.off_now(n)
  (n.flex.left + dx, n.flex.top + dy, n.flex.width, n.flex.height)
}

///|
/// How far node `id` turns what it draws itself, and whether about the middle of what it draws (View::turn; 0 for one
/// let go).
pub fn Tree::turn_of(self : Tree, id : NodeId) -> (Double, Bool) {
  (self.turn_angle_of(id), self.turns_about_drawn(id))
}

///|
/// How far node `id` turns what it draws itself (View::turn; 0 for one let go): Tree::turn_of's first, read alone with
/// nothing made for it, as each node painted reads it.
pub fn Tree::turn_angle_of(self : Tree, id : NodeId) -> Double {
  if self.alive_id(id) {
    self.nodes[id.at].look.turn
  } else {
    0.0
  }
}

///|
/// Whether node `id` turns about the middle of what it draws, not of its box (View::turn; not for one let go).
pub fn Tree::turns_about_drawn(self : Tree, id : NodeId) -> Bool {
  self.alive_id(id) && self.nodes[id.at].look.turn_drawn
}

///|
/// How big it is drawn, what it holds with it, as it changes (1: as it is laid out), about the point of it `about` says
/// (Pivot: At, shares of its width and height, (0.5, 0.5) its middle; FromBeside, the edge it goes out from beside
/// its anchor, on the side it went to, lined up as it is: a popover's, grown from what opened it): its place's. Drawn,
/// pressed, taken (View::takes, what a host under it is told covers it) and read out where it is drawn, as big: one
/// projection of it and its holders (Tree::projected); laid out as before. Where what it holds cuts them, cut as far
/// in; its words, its shapes and its corners drawn as big. An old view it holds (View::hosted) laid out as big as its
/// node, drawn, pressed, typed into and read out as big where it is drawn, by what hosts the tree (ui's island_proj).
/// `max_shift`, where above 0: the most its corner farthest from `about` stands off where it is laid out, in points, as
/// it is placed (where it went beside its anchor included): one small enough to stay within it drawn as big as it says;
/// a bigger one's whole swing narrowed in proportion (the widest it has swung under this binding, its way in from its
/// first frame), so it eases in and out as before, never held still at the cap; one going smaller from whole with no
/// way in held at the cap once past it.
#callsite(autofill(loc))
pub fn View::scale(
  self : View,
  s : Live[Double],
  about? : Pivot = At(0.5, 0.5),
  max_shift? : Double = 0.0,
  moves_besides? : Bool = true,
  loc~ : SourceLoc,
) -> View {
  if self.live() is Some(n) {
    n.look.scale_peak = 0.0
    if n.look.scale_for_beside != moves_besides {
      n.look.scale_for_beside = moves_besides
      self.tree.places_rev = self.tree.places_rev + 1
    }
  }
  self.bind(loc~, Scale, s, Place, fn(s) {
    let n = self.tree.nodes[self.at]
    n.look.scale = s
    n.look.scale_shift = max_shift
    n.look.scale_for_beside = moves_besides
    let d = (s - 1.0).abs()
    if d > n.look.scale_peak {
      n.look.scale_peak = d
    }
    // (grown about another point: what it draws worked out afresh for the middle of it, where it says so)
    if n.look.pivot != about {
      n.drawn_stale = true
      let was_drawn = n.look.pivot.drawn()
      let now_drawn = about.drawn()
      if was_drawn != now_drawn {
        self.tree.drawn_pivots_add(if now_drawn { 1 } else { -1 })
      }
    }
    n.look.pivot = about
  })
  self
}

///|
/// Whether it, and what it holds, take presses (false: drawn only, as a page going back or one covered as another comes
/// in): what the tree finds at a point passes over it, as of the moment of the press.
pub fn View::presses(self : View, on : Live[Bool]) -> View {
  // (whether it takes input is the logic's: said at the moment it changes, as a structure's change is, a finger held on
  // it or in it let go of then; said anew, what was said before let go of, as any property's binding is)
  guard self.live() is Some(n) else { return self }
  self.mark_structure_own()
  n.prop_stop(Prop::Presses.ord())
  let set = fn(on : Bool) {
    guard self.live() is Some(n) else { return }
    n.inert = !on
    self.tree.soft_min_applied(self.at)
    self.tree.soft_min_applied_kids(self.at)
    self.tree.said_marked(self.at, words=false, state=true)
    self.tree.hits_bump()
    if !on {
      self.tree.hold_lost_in(self.at)
      self.tree.focus_lost_in(self.at)
      self.tree.back_lost_in(self.at)
      self.tree.forward_lost_in(self.at)
    }
    // (what hosts it holds in it told, at this cause, once the change is committed whole: Tree::on_modals)
    self.tree.modals_told(within=self.at)
  }
  match on {
    Is(v) => set(v)
    By(f) =>
      self.owning(fn() {
        let stop = self.tree.structured(f, fn(v) { self.owning(fn() { set(v) }) })
        n.prop_set(Prop::Presses.ord(), stop)
      })
  }
  self
}

///|
/// The composed opacity at or below which a node is unseen and skipped by pointer hit-testing and hover unless it opts
/// in via `View::takes_unseen`.
let unseen_alpha : Double = 0.001

///|
/// Whether it still takes presses and pointer hover when drawn completely unseen (composed opacity <= 0.001): false by
/// default so faded-out controls let clicks and hover pass through.
pub fn View::takes_unseen(self : View, on : Live[Bool]) -> View {
  guard self.live() is Some(n) else { return self }
  n.prop_stop(Prop::TakesUnseen.ord())
  let set = fn(on : Bool) {
    guard self.live() is Some(n) else { return }
    if n.takes_unseen == on {
      return
    }
    n.takes_unseen = on
    self.tree.hits_bump()
  }
  match on {
    Is(v) => set(v)
    By(f) =>
      self.owning(fn() {
        let stop = self.tree.structured(f, fn(v) { self.owning(fn() { set(v) }) })
        n.prop_set(Prop::TakesUnseen.ord(), stop)
      })
  }
  self
}

///|
/// Whether node `id` is opted in to take presses and hover while unseen (View::takes_unseen).
pub fn Tree::takes_unseen(self : Tree, id : NodeId) -> Bool {
  self.alive_id(id) && self.nodes[id.at].takes_unseen
}

///|
/// Whether node `at` is unseen at rest (its resting composed opacity <= `unseen_alpha`, ignoring ancestors or itself
/// whose `View::alpha` binding is mid-fade on the animation clock, and stopping at lifted flight roots).
fn Tree::unseen_at_rest(self : Tree, at : Int) -> Bool {
  let mut rest_a = 1.0
  let mut q = at
  let mut steps = 0
  while q >= 0 && q < self.nodes.length() && steps < 256 {
    let nd = self.nodes[q]
    if !nd.alpha_animating && !nd.takes_unseen {
      rest_a = rest_a * nd.look.alpha
    }
    if nd.lift is Some(_) {
      break
    }
    q = nd.parent
    steps = steps + 1
  }
  rest_a <= unseen_alpha
}

///|
/// Over all else of the window while `on` holds (a toast's), where it is one of what the root holds (elsewhere, nothing):
/// it and what it holds the window's top, after all else the root holds whatever was made after it (the root's own
/// that are kept in the order they were made, after the rest), what an old frame hosted in the tree puts over all of
/// it at its root (its menus, sheets, dialogs) under it; so drawn, found by a press, the pointer and the wheel, read out
/// and gone to by Tab, the tree's and the old frame's in that one order: no modal layer under it keeping input from it.
/// A modal layer of its own holds the rest of it, as any. Said at the moment it changes, as whether a layer is modal is.
pub fn View::over_all(self : View, on : Live[Bool]) -> View {
  guard self.live() is Some(n) else { return self }
  n.prop_stop(Prop::OverAll.ord())
  let set = fn(on : Bool) {
    guard self.live() is Some(n) else { return }
    n.over_all = on
    self.tree.top_last()
    // (read out among the root's at its place, over what a modal layer holds or not: Tree::said_pass)
    self.tree.said_marked(self.at, words=false, state=true, kids=true)
    self.tree.places_told()
    self.tree.hits_bump()
    self.tree.modals_told()
  }
  match on {
    Is(v) => set(v)
    By(f) =>
      self.owning(fn() {
        let stop = self.tree.structured(f, fn(v) { self.owning(fn() { set(v) }) })
        n.prop_set(Prop::OverAll.ord(), stop)
      })
  }
  self
}

///|
/// Whether node `id` is over all else of the window (in what the root holds that says so: View::over_all). One let go,
/// not.
pub fn Tree::over_all(self : Tree, id : NodeId) -> Bool {
  self.alive_id(id) && self.over_all_at(id.at)
}

///|
/// (Whether what of the root's holds node `at`, or is it, says it is over all else: View::over_all.)
fn Tree::over_all_at(self : Tree, at : Int) -> Bool {
  let top = self.top_of(at)
  top >= 0 && self.nodes[top].over_all
}

///|
/// (The node of the root's that node `at` is, or is in: the outermost that is a node of its own, what holds it up to
/// the root slots alone (show, pick, each); -1 where it is held by no such one.)
fn Tree::top_of(self : Tree, at : Int) -> Int {
  // (as the order was last worked out, while it is not due again: Tree::ordered)
  if !self.order_due && at >= 0 && at < self.tops.length() && self.tops[at] != -2 {
    return self.tops[at]
  }
  let mut i = at
  let mut top = -1
  while i > 0 {
    if !self.nodes[i].slot {
      top = i
    }
    i = self.nodes[i].parent
  }
  if i == 0 {
    top
  } else {
    -1
  }
}

///|
/// At `stack` in the window's stack of layers while `on` says so, where it is one of what the root holds, or in a slot of
/// its (show, pick, each) alone (elsewhere,
/// nothing): over what the root holds that is in none, with the old frame's layers at their places in it
/// (Ctx::stacked), one over another by their places, under what is over all else (View::over_all); so drawn, found by a
/// press and the pointer, read out, gone to by Tab and given the keys; the topmost modal one, the tree's or the old
/// frame's, holding all under it. -1: in none.
#callsite(autofill(loc))
pub fn View::stacked(self : View, stack : Live[Int], loc~ : SourceLoc) -> View {
  self.bind(loc~, Stacked, stack, Layout, fn(k) {
    self.tree.nodes[self.at].stack = k
    self.tree.top_last()
    // (read out among the root's at its place, over what a modal layer holds or not: Tree::said_pass)
    self.tree.said_marked(self.at, words=false, state=true, kids=true)
    self.tree.places_told()
    self.tree.hits_bump()
    self.tree.modals_told()
  })
  self
}

///|
/// Whether node `id` is one the root holds (its own, not in another).
pub fn Tree::root_holds(self : Tree, id : NodeId) -> Bool {
  self.alive_id(id) && self.top_of(id.at) == id.at
}

///|
/// Where in the window's stack of layers its topmost modal layer is (View::stacked; -1 in none), -2 none: what of what
/// hosts it is under that takes no input.
pub fn Tree::modal_stack(self : Tree) -> Int {
  match self.modal_top() {
    Some(m) => self.stack_at(m.at)
    None => -2
  }
}

///|
/// Where in the window's stack of layers what takes a finger at (x, y) is (Tree::target_at's; -1 in none), -2 nothing
/// of the tree's taking it.
pub fn Tree::stack_takes(self : Tree, x : Double, y : Double) -> Int {
  match self.target_at(x, y) {
    Pressed(id) | Dragged(id) | Hosted(id) | TopRow(id) => self.stack_at(id.at)
    Nothing => -2
  }
}

///|
/// How what hosts it says where its own topmost modal layer is in the window's stack of layers as it is, whenever it is
/// asked (an input's moment: one it dismissed at that moment holding nothing from then; Tree::hold_under says it as each
/// frame ends, what follows it told then).
pub fn Tree::held_under_by(self : Tree, f : () -> Int) -> Unit {
  self.held_under_of = Some(f)
}

///|
/// What hosts it says where in the window's stack of layers its own topmost modal layer is (an old frame's, built at
/// `stack` there: Ctx::stacked; -1 at none, over what is in none alone), -2 none: what of the tree is not over that takes no press, focus or key, and is read
/// out hidden, as under a modal layer of its own (Tree::allows). Said as it changes, each frame.
pub fn Tree::hold_under(self : Tree, stack : Int) -> Unit {
  if self.held_under != stack {
    self.held_under = stack
    self.hits_bump()
    self.modals_told()
  }
}

///|
/// Where node `id` is in the window's stack of layers (what of the root's holds it, or is it, says: View::stacked,
/// View::over_all): -1 in none, Int's most over all else. One let go, -1.
pub fn Tree::stack_of(self : Tree, id : NodeId) -> Int {
  guard self.alive_id(id) else { return -1 }
  self.stack_at(id.at)
}

///|
fn Tree::stack_at(self : Tree, at : Int) -> Int {
  let top = self.top_of(at)
  if top < 0 {
    return -1
  }
  let n = self.nodes[top]
  if n.over_all {
    2147483647
  } else {
    n.stack
  }
}

///|
/// What the root holds ordered again by its places in the window's stack of layers (View::stacked, View::over_all:
/// Tree::root_layers), as one says it or is made.
fn Tree::top_last(self : Tree) -> Unit {
  // (the order they are drawn, found and read out in is worked out again: Tree::root_layers)
  self.order_marked()
}

///|
/// What the root holds put at another place in the window's stack of layers: told to what read where they are
/// (Tree::places_read).
fn Tree::places_told(self : Tree) -> Unit {
  self.places.set(self.places.untracked() + 1)
}

///|
/// Where what the root holds is in the window's stack of layers (Tree::stack_of) followed by what reads it here: told
/// as any is put at another place (View::stacked, View::over_all).
pub fn Tree::places_read(self : Tree) -> Unit {
  self.places.get() |> ignore
}

///|
/// Whether what takes a finger at (x, y) is over all else of the window (Tree::target_at's, View::over_all): what of
/// the old frame's is put over all of it there under it, taking none of it.
pub fn Tree::over_all_takes(self : Tree, x : Double, y : Double) -> Bool {
  match self.target_at(x, y) {
    Pressed(id) | Dragged(id) | Hosted(id) | TopRow(id) => self.over_all_at(id.at)
    Nothing => false
  }
}

///|
/// A modal layer while `on` holds (said at the moment it changes, as whether it takes presses is: View::presses): the
/// topmost such of the tree's (by the order it is drawn in) takes all input; what it does not hold, drawn under it,
/// takes none (no press, no finger, no menu, no wheel: Tree::allows, and what a host asks of it: an old view's keys,
/// its stops for Tab, what of it is read out). Its turning off is at once, as it is said (a viewer closing gives the
/// pages their input back as it begins to go, whatever is still drawn of it).
pub fn View::modal(self : View, on : Live[Bool]) -> View {
  guard self.live() is Some(n) else { return self }
  n.prop_stop(Prop::Modal.ord())
  let set = fn(on : Bool) {
    guard self.live() is Some(n) else { return }
    n.modal = on
    self.tree.hits_bump()
    match self.tree.modals.search(self.at) {
      Some(i) if !on => self.tree.modals.remove(i) |> ignore
      None if on => self.tree.modals.push(self.at)
      _ => ()
    }
    self.tree.modals_told()
  }
  match on {
    Is(v) => set(v)
    By(f) =>
      self.owning(fn() {
        let stop = self.tree.structured(f, fn(v) { self.owning(fn() { set(v) }) })
        n.prop_set(Prop::Modal.ord(), stop)
      })
  }
  self
}

///|
/// A modal layer said on or off, or where what is drawn is among what holds it changed (one made, let go, moved, back
/// from leaving): a finger held on what the topmost no longer lets take input called off, and what hosts the tree told
/// (Tree::on_modals), once the change doing it is committed whole, at that change's moment (Tree::modals_settled).
fn Tree::modals_told(self : Tree, within? : Int = -1) -> Unit {
  self.inputs_marked(within)
  self.modals_marked()
}

///|
/// What takes input to be told anew where the change is node `within` and what it holds (one made, moved, leaving, said
/// to take no press, left out of its row or back in it) alone: whether each else takes input reads only what holds it
/// and modal layers, none of which it changed while no modal layer is said, nor the old frame's moved; else (-1) all of
/// it (Tree::inputs_told).
fn Tree::inputs_marked(self : Tree, within : Int) -> Unit {
  if within < 0 || !self.modals.is_empty() || self.held_under_now() != self.held_under {
    self.inputs_whole = true
  } else if !self.inputs_whole {
    self.inputs_mark_within(within)
  }
}

///|
/// What a modal layer says, and what takes input where it was marked (Tree::inputs_marked), told: at once, or once the
/// change being committed is committed whole (Tree::modals_told).
fn Tree::modals_marked(self : Tree) -> Unit {
  // (what takes input changed: which column's bar the pointer is along told anew too, at this change's end)
  if !self.bar_cols.is_empty() {
    self.bars_due = true
  }
  if self.committing > 0 {
    self.modals_due = true
    return
  }
  self.modals_now()
}

///|
/// A change committed whole (the outermost Tree::at_cause or event ending, its moment still the cause's): what a modal
/// layer said in it told now; and where things are under the pointer, unless another change of the same moment comes
/// next (`withins` false: Tree::advance_loop), settled once that one is.
fn Tree::modals_settled(self : Tree, withins? : Bool = true) -> Unit {
  if self.committing == 0 && self.modals_due {
    self.modals_due = false
    self.modals_now()
  }
  if withins {
    self.withins_settled()
  }
}

///|
/// Whether node `at` or any ancestor has a `Drawn` / `DrawnSide` scale pivot whose placement depends on `draws_of`.
fn Tree::has_drawn_pivot_ancestor(self : Tree, at : Int) -> Bool {
  if !self.has_drawn_pivots() {
    return false
  }
  let mut i = at
  while i >= 0 && i < self.nodes.length() {
    let n = self.nodes[i]
    if n.look.pivot.drawn() {
      return true
    }
    i = n.parent
  }
  false
}

///|
/// Whether any pending layout, hit-moving place, or hit-moving binding can change what is under the pointer.
fn Tree::has_withins_work(self : Tree) -> Bool {
  if self.layout_due || self.hits_place_due {
    return true
  }
  for b in self.bindings_due {
    if b.live && b.queued && (b.moves_hits || (b.may_draw && self.has_drawn_pivot_ancestor(b.at))) {
      return true
    }
  }
  for b in self.pulls_marked {
    if b.live && b.marked && (b.moves_hits || (b.may_draw && self.has_drawn_pivot_ancestor(b.at))) {
      return true
    }
  }
  false
}

///|
/// A change committed whole (outside any other being committed): where what is under the pointer is read
/// (View::pointer_within) and the change laid out or placed anything again, laid out as of the change's moment
/// (Tree::laid_now: what it told pulled in, laid out, placed; what is under the pointer told then, laid_out's), so what
/// reads it next has it as the change left it, no frame waited for. Nothing laid out where nothing reads it. In an
/// event or a moment of the timeline at once; a change of its own outside them (a core's answer, a signal set) owes it
/// (`withins_owed`), and the changes of one moment so told are settled once, as of that moment, before anything of
/// another moment, an event or a frame comes (Tree::withins_owed_now): told one by one at one moment they are not laid
/// out one by one, and no rate of frames moves the moment they are settled at.
fn Tree::withins_settled(self : Tree) -> Unit {
  // A clock reaction can commit another structure while an immediate layout is standing. That layout will finish
  // the work; entering it again here can alternate the drawn clock and exhaust the stack.
  if self.committing == 0 &&
    !self.standing &&
    !self.withins_passing &&
    (!self.withins_at.is_empty() || !self.bar_cols.is_empty()) &&
    self.has_withins_work() {
    if self.in_events == 0 && !self.advancing {
      self.withins_owed = true
    } else {
      self.withins_laid()
    }
  }
  // (what takes input changed with nothing else to lay out: which column's bar the pointer is along told now, at the
  // change's end)
  if self.committing == 0 && !self.standing && !self.withins_passing && self.bars_due {
    self.pointer_still_holds() |> ignore
    self.withins_passing = true
    self.bars_near_told() |> ignore
    self.withins_passing = false
  }
}

///|
/// Laid out as of the change's moment for what is under the pointer (Tree::withins_settled), and finished at the clock
/// put back where that laid out or placed anything (nothing so, nothing under the pointer moved: what putting the
/// clock back told is the next frame's).
fn Tree::withins_laid(self : Tree) -> Unit {
  if self.laid_now(via=if self.advancing { 6 } else { 5 }) {
    if self.advancing {
      self.withins_restore_due = true
    } else {
      self.withins_restored()
    }
  }
}

///|
/// What the changes of the moment the tree's logic is at owe of what is under the pointer (Tree::withins_settled) and of
/// what a still pointer is over (Tree::hand_now), settled now, as of that moment: before anything of another moment, an
/// event or a frame.
fn Tree::withins_owed_now(self : Tree) -> Unit {
  guard self.withins_owed else {
    self.hand_now()
    return
  }
  self.withins_owed = false
  if self.committing == 0 &&
    !self.standing &&
    !self.withins_passing &&
    (!self.withins_at.is_empty() || !self.bar_cols.is_empty()) &&
    self.has_withins_work() {
    self.withins_laid()
  }
  self.hand_now()
}

///|
/// Finish pointer work told as an immediate layout restored the drawn clock. The original layout was needed at the
/// change's moment; this pass uses the restored clock without switching it back and recursively entering that layout.
fn Tree::withins_restored(self : Tree) -> Unit {
  if self.committing != 0 || self.withins_passing || self.last_w <= 0.0 {
    return
  }
  if (!self.withins_at.is_empty() || !self.bar_cols.is_empty()) && self.has_withins_work() {
    let was_standing = self.standing
    self.standing = true
    @signals.untracked(fn() {
      self.pull()
      self.pass_via = 4
      self.laid_out(self.clock.get())
    })
    self.standing = was_standing
  }
  if !self.withins_passing && self.bars_due {
    self.pointer_still_holds() |> ignore
    self.withins_passing = true
    self.bars_near_told() |> ignore
    self.withins_passing = false
  }
}

///|
/// Let the finger held on the opener finish its drag into this panel.
pub fn View::continue_drag_from(self : View, opener : View) -> Unit {
  if physical_equal(self.tree, opener.tree) && self.tree.held == Some(opener.id()) {
    self.tree.drag_destination = Some(self.id())
  }
}

///|
fn Tree::drag_continues(self : Tree) -> Bool {
  self.drag_destination is Some(to) && self.modal_top() is Some(layer) &&
    self.holds(layer, to) && self.allows(to)
}

///|
fn Tree::modals_now(self : Tree) -> Unit {
  // (the layers that give the focus: given back from those gone, then to the topmost of those opened, what had it kept
  // first, before what a modal layer keeps from the focus lets it go)
  self.layers_focus_told()
  if !self.modals.is_empty() {
    match self.held {
      Some(h) if !self.allows(h) && !self.drag_continues() => self.hold_lost_in(0)
      _ => ()
    }
    match self.focused {
      // (a node under a modal layer that leaves what is typed to a field under it keeps the focus while its own part
      // still takes keys: View::leaves_typing)
      Some(h) if !self.allows(h) && !(self.typing_left_under() && self.keys_own(h)) => self.focus_lost_in(0)
      _ => ()
    }
    match self.backing {
      // (one the topmost modal layer over it lets go on: View::held_back_goes_on)
      Some((b, _)) if !self.allows(b) && !(self.modal_top_lets_back() && self.presses_here(b)) => self.back_lost_in(0)
      _ => ()
    }
    match self.forwarding {
      Some((f, _)) if !self.allows(f) => self.forward_lost_in(0)
      _ => ()
    }
  }
  // (whether each node asked takes input now told it, at this cause: View::takes_input)
  self.inputs_told()
  // (what hosts it holds of its own, asked whether it may still take input, whatever changed it: a modal layer, a node
  // let go, leaving, said to take no press)
  (self.on_modals)()
}

///|
/// Whether the topmost modal layer now leaves what is typed to the field under it that has the focus
/// (View::leaves_typing).
pub fn Tree::typing_left_under(self : Tree) -> Bool {
  match self.modal_top() {
    Some(m) => self.nodes[m.at].leaves_typing
    None => false
  }
}

///|
/// Whether layer `layer`, opened, takes the keyboard's focus from what under it has it (a modal layer's: one that leaves
/// what is typed to a field under it (View::leaves_typing) does not, nor one not modal).
pub fn Tree::takes_focus_under(self : Tree, layer : NodeId) -> Bool {
  self.alive_id(layer) && self.nodes[layer.at].modal && !self.nodes[layer.at].leaves_typing
}

///|
/// Whether the topmost modal layer now lets a back gesture under way go on (View::held_back_goes_on).
pub fn Tree::modal_top_lets_back(self : Tree) -> Bool {
  match self.modal_top() {
    Some(m) => self.nodes[m.at].back_goes_on
    None => false
  }
}

///|
/// The topmost modal layer now (View::modal: on, living, not leaving), if one is: of those, the one drawn last, by
/// where each is among what holds it as the tree is now (as Tree::ordered makes the order the next frame draws in),
/// whether a frame made that order since or not.
pub fn Tree::modal_top(self : Tree) -> NodeId? {
  let mut top = -1
  let mut top_path : Array[Int] = []
  for at in self.modals {
    let n = self.nodes[at]
    if !n.live || !n.modal || self.leaving_at(at) {
      continue
    }
    guard self.layer_path(at) is Some(path) else { continue }
    if top < 0 || drawn_after(path, top_path) {
      top = at
      top_path = path
    }
  }
  if top < 0 {
    None
  } else {
    Some({ at: top, gen: self.nodes[top].gen })
  }
}

///|
/// Whether the node at `a` (a path: Tree::path_of) is drawn after the one at `b`: after what it is held by, after what
/// is before it among what holds them both.
fn drawn_after(a : Array[Int], b : Array[Int]) -> Bool {
  for i in 0..<a.length() {
    if i >= b.length() {
      return true
    }
    if a[i] != b[i] {
      return a[i] > b[i]
    }
  }
  false
}

///|
/// Whether node `id` may take input now: it lives, and no modal layer is on, or the topmost holds it (or is it). One
/// let go (its index free or made another's since) takes none.
pub fn Tree::allows(self : Tree, id : NodeId) -> Bool {
  if id.at < 0 || id.at >= self.nodes.length() {
    return false
  }
  let n = self.nodes[id.at]
  if !n.live || n.gen != id.gen {
    return false
  }
  self.allows_at(id.at)
}

///|
/// Where the old frame's topmost modal layer is in the window's stack of layers (Tree::hold_under): as it is as asked
/// where what hosts it said how to ask it, else as last told.
fn Tree::held_under_now(self : Tree) -> Int {
  match self.held_under_of {
    Some(f) => f()
    None => self.held_under
  }
}

///|
fn Tree::allows_at(self : Tree, at : Int, held? : Bool = true) -> Bool {
  // (an old frame's modal layer over it in the window's stack of layers: Tree::held_under)
  let under = if !held { -2 } else { self.held_under_now() }
  if under > -2 && self.stack_at(at) <= under {
    return false
  }
  match self.modal_top() {
    None => true
    Some(m) => {
      // (over it in the window's stack of layers, over all else among them: View::stacked, View::over_all)
      if self.stack_at(at) > self.stack_at(m.at) {
        return true
      }
      let mut i = at
      while i >= 0 {
        if i == m.at {
          return true
        }
        i = self.nodes[i].parent
      }
      false
    }
  }
}

///|
/// Whether node `id` is where presses are taken, a modal layer over it or not: it lives, and neither it nor what holds
/// it is leaving or said to take none (where an old view's hits are placed: whether a modal layer lets them take the
/// input is asked as it comes, Tree::allows).
pub fn Tree::presses_here(self : Tree, id : NodeId) -> Bool {
  if id.at < 0 || id.at >= self.nodes.length() {
    return false
  }
  let n = self.nodes[id.at]
  n.live && n.gen == id.gen && !self.pressless_own_at(id.at)
}

///|
/// Whether node `id` takes presses now: it lives, and neither it nor what holds it is leaving or said to take none.
///|
/// Whether a modal layer of the tree's own over node `id` keeps it from input (Tree::allows, whatever an old frame's
/// modal layer over it says: what the old frame keeps itself, its focus on a field under a menu it opened, asks this).
pub fn Tree::allows_as_its_own(self : Tree, id : NodeId) -> Bool {
  if id.at < 0 || id.at >= self.nodes.length() {
    return false
  }
  let n = self.nodes[id.at]
  n.live && n.gen == id.gen && self.allows_at(id.at, held=false)
}

///|
/// Whether node `id` takes presses now as the tree's own modal layers have it, whatever an old frame's modal layer over
/// it says (Tree::held_under): what the old frame orders itself (its back, said in the old view the node hosts, after
/// what its layer said or under it: the old frame's own chain) asks this, not Tree::takes_presses.
pub fn Tree::takes_presses_as_its_own(self : Tree, id : NodeId) -> Bool {
  if id.at < 0 || id.at >= self.nodes.length() {
    return false
  }
  let n = self.nodes[id.at]
  n.live && n.gen == id.gen && self.allows_at(id.at, held=false) && !self.pressless_own_at(id.at)
}

///|
pub fn Tree::takes_presses(self : Tree, id : NodeId) -> Bool {
  if id.at < 0 || id.at >= self.nodes.length() {
    return false
  }
  let n = self.nodes[id.at]
  n.live && n.gen == id.gen && !self.pressless_at(id.at)
}

///|
/// The words it shows: layout's (their size) and paint's, in `ink` (View::ink as it changes), set as `look` says.
/// `one_line=true` forces `{ ..look, wrap: false }`; `optical=true` enables single-line vertical optical centering
/// (`View::words_optical`).
#callsite(autofill(loc))
pub fn View::words(
  self : View,
  words : Live[String],
  ink? : Int64 = ink_theme,
  look? : WordsLook = words_plain,
  one_line? : Bool = false,
  optical? : Bool = false,
  loc~ : SourceLoc,
) -> View {
  guard self.live() is Some(n) else { return self }
  n.look.ink = ink
  n.look.words_look = if one_line { { ..look, wrap: false } } else { look }
  if optical {
    n.look.words_optical = true
  }
  let tree = self.tree
  let at = self.at
  // (cut short as said before its words were: what of them is kept, as they look now)
  tree.cut_applied(at)
  // (it measures what the node holds now, by its index: dropped as it is let go)
  n.flex.measure = Some(fn(w, wm, _h, _hm) {
    let offered = match wm {
      Exactly | AtMost => w
      Undefined => -1.0
    }
    tree.work.measured = tree.work.measured + 1
    let nd = tree.nodes[at]
    let look = nd.look
    let t0 = tree.part_began()
    // (at its own size of words: View::words_scale's)
    let scale = if nd.words_as_said { 1.0 } else { (tree.env.words_scale)() }
    let prev_tabular = tree.measuring_tabular
    let prev_origin_x = tree.measuring_origin_x
    let prev_origin_known = tree.measuring_origin_known
    let aux = tree.perf_aux()
    let prev_measuring_at = aux.measuring_at
    let prev_measuring_ready = aux.measuring_ox_ready
    tree.measuring_tabular = look.words_tabular
    aux.measuring_at = at
    aux.measuring_ox_ready = false
    tree.measuring_origin_known = true
    // (its line breaks kept where it says so, View::words_breaks: measured on their lines as written)
    let (mw, mh) = if look.runs.is_empty() {
      (if look.words_breaks { tree.measure_kept } else { tree.measure })(look.words, look.words_look, offered, scale)
    } else {
      (if look.words_breaks { tree.measure_runs_kept } else { tree.measure_runs })(
        look.runs,
        look.words_look,
        look.runs_look,
        offered,
        scale,
      )
    }
    if t0 >= 0.0 {
      let t1 = tree.part_began()
      if t1 > t0 {
        tree.measured_ms += t1 - t0
      }
    }
    // (on one line wider than it may be, saying shorter ones: as wide as what of them would be drawn there, as an old
    // view's leaf_size has it; what is drawn chosen once it is laid out, Tree::shorter_in, not by this)
    let mw = if look.runs.is_empty() &&
      !look.words_look.wrap &&
      nd.shorter.length() > 0 &&
      wm == AtMost &&
      mw > offered + 0.5 {
      (tree.measure_shorter)(look.words, nd.shorter, look.words_look, offered, scale)
    } else {
      mw
    }
    tree.measuring_tabular = prev_tabular
    tree.measuring_origin_x = prev_origin_x
    tree.measuring_origin_known = prev_origin_known
    aux.measuring_at = prev_measuring_at
    aux.measuring_ox_ready = prev_measuring_ready
    match wm {
      Exactly => (w, mh)
      _ => (mw, mh)
    }
  })
  self.bind(loc~, Words, words, Both, fn(s) {
    tree.nodes[at].look.words = s
    tree.nodes[at].look.runs = []
    // (on one line in a column: no wider than it, Tree::capped_applied)
    tree.capped_applied(at)
    // (words alone again: whether its shorter words hold, how it gives way with them, as they do now)
    if tree.nodes[at].shorter.length() > 0 {
      tree.give_way_applied(at)
    }
    // (how its words are set said: what follows it told, once this is)
    self.words_told()
  })
  self
}

///|
/// What it says in place of its words (View::words), in order, where they have not the room on their line: the first
/// of these that has, else the last ("": nothing), chosen as it is laid out, as an old view's text's `shorter`; its own
/// words where they have the room. Saying them, it gives way along a row (not down a column) down to the last of them,
/// as its words look now, where how it gives way and how narrow it may be are not said of it (View::shrink,
/// View::cuts, View::min_width: theirs where said, whichever is said first); saying none, as ever. As it changes:
/// layout's.
#callsite(autofill(loc))
pub fn View::shorter(self : View, alts : Live[Array[String]], loc~ : SourceLoc) -> View {
  let at = self.at
  let tree = self.tree
  // (how narrow it may be follows how its words look as the system's size of words changes: worked out again then)
  if self.live() is Some(n) && !n.prop_has(Prop::Shorter.ord()) {
    self.reacts(fn() { self.words_redone() }, fn(_) { tree.give_way_applied(at) })
  }
  self.bind(loc~, Shorter, alts, Layout, fn(a) {
    tree.nodes[at].shorter = a
    tree.give_way_applied(at)
  })
  self
}
///|
/// Left out of its row where the row has not the room for all it holds (`k` > 0: the k-th to go, the last in the row
/// first of the same k; -1: there only while something of its row is left out, its ⋯; 0: always there), as it
/// changes: laid out nowhere while it is, none of it drawn, pressed or read out; back where it was as the room comes.
/// Its row says it lets them go so (View::fits). Layout's.
#callsite(autofill(loc))
pub fn View::drops(self : View, k : Live[Int], loc~ : SourceLoc) -> View {
  self.bind(loc~, Drop, k, Layout, fn(k) {
    self.tree.nodes[self.at].flex.style.drop = k
    self.tree.soft_min_applied(self.at)
  })
  self
}

///|
/// A row that leaves out of what it holds what has not the room (View::drops), as it changes. Layout's.
#callsite(autofill(loc))
pub fn View::fits(self : View, on : Live[Bool], loc~ : SourceLoc) -> View {
  self.bind(loc~, Fits, on, Layout, fn(on) { self.tree.nodes[self.at].flex.style.fits = on })
  self
}

///|
/// A row of ways of saying one thing, each shorter than the one before (the old views' `one_of`, ui's node.mbt), as
/// it changes: of what it holds only the first that fits its room whole is laid out and drawn, the last where none
/// does; it needs at least what the last needs. Which it is, is worked out by the width the row is given as it is laid
/// out (flex's first_fit), told back to nothing: a width that changes makes it another at once (no coming or going: an
/// arrangement by the room, not something shown or hidden). Those not laid out are left out as a row that fits leaves
/// them (View::fits, which it says too, as the old views' does): drawn, pressed and read out nowhere. Layout's.
#callsite(autofill(loc))
pub fn View::one_of(self : View, on : Live[Bool], loc~ : SourceLoc) -> View {
  self.bind(loc~, OneOf, on, Layout, fn(on) {
    let n = self.tree.nodes[self.at]
    n.flex.style.one_of = on
    // (a row that fits as well, what it does not lay out left out; turned off, fits as View::fits says, none where it
    // says nothing)
    if on {
      n.flex.style.fits = true
    } else if !n.prop_has(Prop::Fits.ord()) {
      n.flex.style.fits = false
    }
  })
  self
}

///|
/// Kept whole in a row that leaves out what has not the room (View::fits): what may leave (View::drops) leaves for it
/// first; once nothing more may, it gives way as it otherwise would (its words cut short: View::cuts), as it changes.
/// The old views' `keep` on words cut short: a bar's title cut only after what is beside it has gone. Cut last, not
/// never: View::keeps_held is never narrower than what it holds, whatever the room, so its words are never cut. Layout's.
#callsite(autofill(loc))
pub fn View::fit_whole(self : View, on : Live[Bool], loc~ : SourceLoc) -> View {
  self.bind(loc~, FitWhole, on, Layout, fn(on) { self.tree.nodes[self.at].flex.style.fit_whole = on })
  self
}

///|
/// How wide a row that leaves out what has not the room (View::fits) keeps it before what may leave (View::drops)
/// does (None: its least width), as it changes: what is beside it shown only while it has that much, its least width
/// still what it comes to once they have gone, so the row never runs past its room for it (an old view's `fit_need`).
/// Kept no wider than a basis it says (flex's fit_item_build): with one of 0 it keeps nothing, so leave its basis
/// unsaid. Layout's.
#callsite(autofill(loc))
pub fn View::fit_keeps(self : View, w : Live[Double?], loc~ : SourceLoc) -> View {
  self.bind(loc~, FitKeeps, w, Layout, fn(w) {
    self.tree.nodes[self.at].flex.style.fit_need = match w {
      Some(w) => w
      None => 0.0 / 0.0
    }
  })
  self
}

///|
/// Whether its row left it out as it was last laid out (View::drops), followed: told once all of the layout is done, as
/// one change of all its rows left out.
pub fn View::left_out(self : View) -> Bool {
  self.tree.outs_said.get() |> ignore
  match self.live() {
    Some(n) => n.out
    None => false
  }
}

///|
/// How big it is as what it hosts (the node View::hosted made: nothing of the tree's own in it) is laid out, as `content` says what
/// that is as it changes: `size` given it and the width it is offered (None: none offered, as wide as it comes to),
/// answering how wide and tall; offered exactly a width, as wide as that. `size` reads nothing that changes but what
/// `content` gives it (run with nothing followed): measured again only as `content` comes out otherwise, as the room
/// offered changes, or as all words are measured anew (Tree::words_again). Laid out by what holds it as words are.
#callsite(autofill(loc))
pub fn[K : Eq] View::measured(
  self : View,
  content : Live[K],
  size : (K, Double?) -> (Double, Double),
  loc~ : SourceLoc,
) -> View {
  guard self.live() is Some(n) else { return self }
  let tree = self.tree
  let k : Ref[K?] = Ref(None)
  n.flex.measure = Some(fn(w, wm, _h, _hm) {
    tree.work.measured = tree.work.measured + 1
    match k.val {
      Some(v) => {
        let (mw, mh) = @signals.untracked(fn() {
          size(v, match wm {
            Exactly | AtMost => Some(w)
            Undefined => None
          })
        })
        match wm {
          Exactly => (w, mh)
          _ => (mw, mh)
        }
      }
      None => (0.0, 0.0)
    }
  })
  self.bind(loc~, Measured, content, Layout, fn(v) { k.val = Some(v) })
  tree.soft_min_applied(self.at)
  self
}

///|
/// The words it shows in pieces, each set its own way (a weight, an ink: @text.Run), one paragraph laid out as one
/// (View::words otherwise: read out, found and measured as the pieces' words one after another), as they change.
#callsite(autofill(loc))
pub fn View::words_runs(
  self : View,
  runs : Live[Array[@text.Run]],
  ink? : Int64 = ink_theme,
  look? : WordsLook = words_plain,
  loc~ : SourceLoc,
) -> View {
  let tree = self.tree
  let at = self.at
  self.words(loc~, Is(""), ink~, look~) |> ignore
  self.bind(loc~, Words, runs, Both, fn(rs) {
    let words = StringBuilder()
    for r in rs {
      words.write_string(r.text)
    }
    tree.nodes[at].look.words = words.to_string()
    tree.nodes[at].look.runs = rs
    tree.capped_applied(at)
    // (in pieces: its shorter words hold of words alone, how it gives way without them, as now)
    if tree.nodes[at].shorter.length() > 0 {
      tree.give_way_applied(at)
    }
    // (how its words are set said: what follows it told, once this is)
    self.words_told()
  })
  // (what of them is picked with the pointer, where what holds it says so: View::runs_picker's)
  match self.lent(runs_picker) {
    Some(f) => self.runs_picked(loc~, f(self)) |> ignore
    None => ()
  }
  self
}

///|
/// Where the pointer's secondary button was pressed on a node (View::on_menu): in its own terms as it is drawn then, in
/// the window's, and when (the event's own moment).
#derive(Eq, Debug)
pub(all) struct Menu {
  x : Double
  y : Double
  wx : Double
  wy : Double
  at : Double
}

///|
/// What the pointer's secondary button pressed on it asks for (its menu, where it was pressed): run as one change at
/// the press's moment, outside any tracking. Its primary press and a finger are its on_press's and on_drag's, as ever.
pub fn View::on_menu(self : View, f : (Menu) -> Unit) -> View {
  guard self.live() is Some(n) else { return self }
  n.on_menu = Some(f)
  self
}

///|
/// The pointer's secondary button pressed at (x, y) in the window at `at`: the menu of the topmost node drawn there that
/// takes a press, where it asks for one (View::on_menu), else of the first that holds it and does, out from it (a row's,
/// pressed on its name or a button in it), as one event of that moment; true then. None asks where none out to one
/// hosting the old view (its own), the edge of a modal layer or the root does, or nothing is there.
pub fn Tree::menu_at(self : Tree, x : Double, y : Double, at : Double) -> Bool {
  self.asked_at(x, y, at, fn(n) { n.on_menu is Some(_) }, fn(n, lx, ly, t) {
    match n.on_menu {
      Some(f) => f({ x: lx, y: ly, wx: x, wy: y, at: t })
      None => ()
    }
  })
}

///|
/// Hand a secondary press on this view to what is now at its place, once the event that closed it is committed. It
/// goes no further while this view still takes presses; another modal layer remains in the way as usual.
pub fn View::menu_behind(self : View, m : Menu) -> Unit {
  let tree = self.tree
  let id = self.id()
  tree.after_event(fn() {
    if !tree.alive_id(id) || tree.pressless_own_at(id.at) {
      tree.menu_at(m.wx, m.wy, m.at) |> ignore
    }
  })
}

///|
/// A wheel turned over a node at (x, y): how far across and down (`dx`, `dy`, as the host says it), what was held
/// with it (`mods`, the host's wheel_mod_*), in the node's own terms as it is drawn then, in the window's, and when;
/// how wide and how tall the node is laid out as of then, in its own terms (`w`, `h`: a Drag's, what the wheel zooms or
/// pans within, nothing of its layout read back for it).
#derive(Eq, Debug)
pub(all) struct Wheel {
  x : Double
  y : Double
  wx : Double
  wy : Double
  dx : Double
  dy : Double
  mods : Int
  at : Double
  w : Double
  h : Double
}

///|
/// What a wheel turned over it does (its own, at the wheel's moment, as one change outside any tracking): what is
/// under it sees none of it.
pub fn View::on_wheel(self : View, f : (Wheel) -> Unit) -> View {
  guard self.live() is Some(n) else { return self }
  n.on_wheel = Some(fn(w) {
    f(w)
    true
  })
  n.wheel_said = n.wheel_said + 1
  self
}

///|
/// What a wheel turned over it moves (its own, at the wheel's moment, as one change outside any tracking): true where it
/// moved it; false where it is at its end that way (or moves nothing by it), the wheel going on to what holds it, as a
/// column scrolled to its end leaves the wheel to the one it is in (Tree::wheel_at).
pub fn View::on_wheel_moves(self : View, f : (Wheel) -> Bool) -> View {
  guard self.live() is Some(n) else { return self }
  n.on_wheel = Some(f)
  n.wheel_said = n.wheel_said + 1
  self
}

///|
/// A wheel that nothing in it moves goes on to what is drawn under it, not to what holds it: a card floating over a page
/// (in a layer of the window, so the page is none of what holds it) leaves the page to scroll under the pointer. What is
/// kept from input by a modal layer over the page is not asked, unless that layer (the topmost) is this one: then the
/// page under it scrolls by the wheel while presses and keys stay the layer's (Tree::wheelless_at).
pub fn View::wheel_passes(self : View) -> View {
  guard self.live() is Some(n) else { return self }
  n.wheel_passes = true
  self
}

///|
/// A wheel turned at (x, y) in the window at `at` (`dx`, `dy`, `mods` as the host says them), as one event of that
/// moment: asked of the topmost node drawn there that takes a press or the wheel (or hosts an old view with something of
/// its own there, `there` says: one with nothing there is passed, as though it were not there), then of what holds it,
/// each in turn, till one takes it (View::on_wheel: all of it; View::on_wheel_moves: where it moved what it
/// moves, not at its end that way); where one hosts an old view, `old` of it first (whether what of that old view's is
/// there took it: a list of its own not at its end). Each asked as it was when the wheel came, what holds it then, as
/// it was said then, only while it still is so (one asked before may have let it go, said anew, or its index another's
/// since). True where it was the tree's: one was asked (took it, or none did: nothing moves by it, nothing under what
/// is drawn there asked); none where none was (nothing there takes the wheel, nor hosts an old view: what is under it
/// the old frame's, as ever; or the tree is gone).
///|
/// The last wheel a tree was asked of (Tree::wheel_at): the node found under it and the one that took it (its
/// `on_wheel`, or the old view it hosts), each by its place and generation (-1: none). What a scripted run says of its
/// `wheel` (ui's drive.mbt); nothing reads it to decide anything. Numbers written in place: a wheel turned on a
/// device makes nothing for it.
pub(all) struct WheelLast {
  mut found_at : Int
  mut found_gen : Int
  mut took_at : Int
  mut took_gen : Int
}

///|
// kept across runs: each wheel writes it anew
pub let wheel_last : WheelLast = { found_at: -1, found_gen: 0, took_at: -1, took_gen: 0 }

///|
pub fn Tree::wheel_at(
  self : Tree,
  x : Double,
  y : Double,
  dx : Double,
  dy : Double,
  mods : Int,
  at : Double,
  old? : (NodeId) -> Bool = fn(_) { false },
  there? : (NodeId) -> Bool = fn(_) { true },
) -> Bool {
  let t = if self.cause_at >= 0.0 { self.cause_at } else { at }
  if self.cause_at < 0.0 {
    self.bring_to(t)
  }
  let theirs = Ref(false)
  wheel_last.found_at = -1
  wheel_last.took_at = -1
  self.event(t, fn() {
    // (where things are as of then, what the change under way set before it counted: Tree::asked_at's)
    self.laid_now(via=7) |> ignore
    // (all that takes it there, in the order drawn: the last the topmost)
    let hits : Array[NodeId] = []
    let now = self.logic_said()
    self.each_drawn_scaled(fn(c, cx, cy, _, s) {
      if self.finger_on(c, cx, cy, s, x, y, now, tracked=false, wheel=true) {
        let n = self.nodes[c.id.at]
        if n.on_wheel is Some(_) ||
          n.on_drag is Some(_) ||
          n.on_press is Some(_) ||
          n.top_row ||
          (n.hosted && @signals.untracked(fn() { there(c.id) })) {
          hits.push(c.id)
        }
      }
    })
    match hits.last() {
      Some(f) => {
        wheel_last.found_at = f.at
        wheel_last.found_gen = f.gen
      }
      None => ()
    }
    guard self.nodes[0].live else { return }
    // (what let it through, none of what it holds asked again)
    let passed : Array[NodeId] = []
    let mut k = hits.length() - 1
    while k >= 0 {
      let hit = hits[k]
      k = k - 1
      guard self.nodes[0].live else { break }
      let h = self.nodes[hit.at]
      guard h.live && h.gen == hit.gen else { continue }
      if passed.iter().any(fn(p) { self.holds(p, hit) }) {
        continue
      }
      // (from it up through what holds it as of then, the innermost first, as far as what lets a wheel through: each
      // node, whether it hosted an old view, and how many times what a wheel does to it was said then)
      let chain : Array[(NodeId, Bool, Int)] = []
      let mut through : NodeId? = None
      let mut i = hit.at
      while i >= 0 {
        let n = self.nodes[i]
        chain.push(({ at: i, gen: n.gen }, n.hosted, n.wheel_said))
        if n.wheel_passes {
          through = Some({ at: i, gen: n.gen })
          break
        }
        i = n.parent
      }
      let mut took = false
      for e in chain {
        let (id, hosted, said) = e
        guard self.nodes[0].live else { break }
        let n = self.nodes[id.at]
        guard n.live && n.gen == id.gen && !self.wheelless_at(id.at) else { continue }
        if hosted && n.hosted {
          theirs.val = true
          if @signals.untracked(fn() { old(id) }) {
            wheel_last.took_at = id.at
            wheel_last.took_gen = id.gen
            took = true
            break
          }
        }
        guard n.wheel_said == said && n.on_wheel is Some(f) else { continue }
        theirs.val = true
        let (nx, ny, ns) = self.placed(id.at)
        if @signals.untracked(fn() {
            f({ x: (x - nx) / ns, y: (y - ny) / ns, wx: x, wy: y, dx, dy, mods, at: t, w: n.flex.width, h: n.flex.height })
          }) {
          wheel_last.took_at = id.at
          wheel_last.took_gen = id.gen
          took = true
          break
        }
      }
      guard !took && through is Some(p) else { break }
      passed.push(p)
    }
  })
  theirs.val
}

///|
/// A key, as a node is told it (View::on_key): its code and the modifiers held (the host's, as an old view reads them:
/// ui's key codes), at its moment.
#derive(Eq, Debug)
pub(all) struct Key {
  code : Int
  mods : Int
  at : Double
}

///|
/// What a key does to it, while it takes input (living, not leaving nor said to take none, no modal layer over it that
/// does not hold it): run at the key's moment, as one change outside any tracking; true where it took the key, which
/// nothing else is told of then. Asked topmost first (Tree::key_at).
pub fn View::on_key(self : View, f : (Key) -> Bool) -> View {
  guard self.live() is Some(n) else { return self }
  n.on_key = Some(f)
  n.key_said = n.key_said + 1
  self
}

///|
/// A key (`code`, `mods` held) at `at`: asked of the nodes that take keys (View::on_key) that may take input now, the
/// one drawn last first (after what holds it, after what is before it among what holds them both), each in turn till one
/// takes it, as one event of that moment (the tree brought there first where it is in none); `above`, only what is over
/// that in the window's stack of layers (View::stacked: the old frame's layer under it taking the keys); `within`, only what
/// holds that node (itself too). True where one took it.
pub fn Tree::key_at(
  self : Tree,
  code : Int,
  mods : Int,
  at : Double,
  above? : Int = -3,
  within? : NodeId? = None,
) -> Bool {
  if self.nodes.length() == 0 || !self.nodes[0].live {
    return false
  }
  let t = if self.cause_at >= 0.0 { self.cause_at } else { at }
  if self.cause_at < 0.0 {
    self.bring_to(t)
  }
  let took = Ref(false)
  self.event(t, fn() {
    // (the topmost first: what a node holds after it, its later kids before its earlier)
    let found : Array[Int] = []
    self.topmost_from(0, fn(n) { n.on_key is Some(_) }, found)
    // (`above`: of what is over that in the window's stack of layers alone, View::stacked)
    let found = if above > -3 { found.filter(fn(i) { self.stack_at(i) > above }) } else { found }
    // (`within`: of what holds that alone, itself too: the node an old view's field with the focus is hosted in)
    let found = match within {
      Some(w) => found.filter(fn(i) { self.holds({ at: i, gen: self.nodes[i].gen }, w) })
      None => found
    }
    // (each as it was asked: its node and what it said then, asked only while both are still so as its turn comes (one
    // above it may have let it go, its index another's since, or said anew), the tree still there)
    let asked = found.filter_map(fn(i) {
      let n = self.nodes[i]
      match n.on_key {
        Some(f) => Some(({ at: i, gen: n.gen }, n.key_said, f))
        None => None
      }
    })
    for e in asked {
      let (id, said, f) = e
      guard self.nodes[0].live else { break }
      let n = self.nodes[id.at]
      guard n.live && n.gen == id.gen && n.key_said == said && !self.pressless_at(id.at) else {
        continue
      }
      if @signals.untracked(fn() { f({ code, mods, at: t }) }) {
        took.val = true
        break
      }
    }
  })
  took.val
}

///|
/// Whether node `id` is live and has its own key handler (`View::on_key`).
pub fn Tree::has_on_key(self : Tree, id : NodeId) -> Bool {
  self.alive_id(id) && self.nodes[id.at].on_key is Some(_)
}

///|
/// The nodes from `at` down that `has` says of, the one drawn last first (after what holds it, its later kids before its
/// earlier): Tree::key_at's.
fn Tree::topmost_from(self : Tree, at : Int, has : (Node) -> Bool, out : Array[Int]) -> Unit {
  let n = self.nodes[at]
  let mut k = n.kids.length() - 1
  while k >= 0 {
    self.topmost_from(n.kids[k], has, out)
    k = k - 1
  }
  if has(n) {
    out.push(at)
  }
}

///|
/// What the pointer does at (x, y) at `at` (a secondary press), asked of the topmost node drawn there that takes a press,
/// or where that one does not `take` it, of the first that holds it and does, out from it (a button in a row that has a
/// menu: the row's), never past one hosting the old view (its own) nor out of a modal layer: `then` with it, where in it
/// and when, as one event of that moment (the moment of the event it is in, the tree brought there first where it is in
/// none; where things are as of then, as a drag's: Tree::drag_at); true then.
fn Tree::asked_at(
  self : Tree,
  x : Double,
  y : Double,
  at : Double,
  takes : (Node) -> Bool,
  then : (Node, Double, Double, Double) -> Unit,
  took? : Ref[Int] = Ref(-1),
  takes_at? : ((Int) -> Bool)? = None,
) -> Bool {
  let takes = fn(i : Int) {
    match takes_at {
      Some(f) => f(i)
      None => takes(self.nodes[i])
    }
  }
  let t = if self.cause_at >= 0.0 { self.cause_at } else { at }
  if self.cause_at < 0.0 {
    self.bring_to(t)
  }
  let asked = Ref(false)
  self.event(t, fn() {
    // (where things are as of then, what the change under way set before it counted)
    self.laid_now(via=8) |> ignore
    let found : Ref[NodeId?] = Ref(None)
    let now = self.logic_said()
    self.each_drawn_scaled(fn(c, cx, cy, _, s) {
      if self.finger_on(c, cx, cy, s, x, y, now, tracked=false) {
        let n = self.nodes[c.id.at]
        if takes(c.id.at) || n.on_drag is Some(_) || n.on_press is Some(_) || n.top_row || n.hosted {
          found.val = Some(c.id)
        }
      }
    })
    // (the topmost there, else the first that holds it and takes it, out from it: never past one hosting the old view
    // (the old view's own) nor out of a modal layer (what is under it takes none))
    let mut i = match found.val {
      Some(id) => id.at
      None => -1
    }
    while i >= 0 {
      let n = self.nodes[i]
      if takes(i) && !self.pressless_at(i) {
        asked.val = true
        took.val = i
        let (nx, ny, ns) = self.placed(i)
        then(n, (x - nx) / ns, (y - ny) / ns, t)
        break
      }
      if n.hosted || n.modal {
        break
      }
      i = n.parent
    }
  })
  asked.val
}

///|
/// What a press on it does: run outside any tracking, as one change (what it writes told once it is done).
pub fn View::on_press(self : View, f : () -> Unit) -> View {
  guard self.live() is Some(n) else { return self }
  self.mark_structure_own()
  n.on_press = Some(f)
  self.tree.soft_min_applied(self.at)
  self.tree.soft_min_applied_kids(self.at)
  self.tree.inputs_own_said(self.at)
  self.tree.said_marked(self.at, words=false, state=true)
  self.tree.hits_bump()
  self
}

///|
/// A top row of the app's own (Ctx::window_drag's): a press on it, where nothing over it takes the press, is its own,
/// nothing under it taking it; while `on` holds, it moves the window (and a double click on it zooms it), as the
/// system's title bar does, in a window with none of the system's (a window gone full screen has the system's again).
/// Taken so where it takes presses (View::presses). Said at the moment it changes, as whether it takes presses is.
pub fn View::moves_window(self : View, on : Live[Bool]) -> View {
  guard self.live() is Some(n) else { return self }
  n.top_row = true
  self.tree.inputs_own_said(self.at)
  self.tree.hits_bump()
  n.prop_stop(Prop::MovesWindow.ord())
  let set = fn(on : Bool) {
    guard self.live() is Some(n) else { return }
    n.moves_window = on
  }
  match on {
    Is(v) => set(v)
    By(f) =>
      self.owning(fn() {
        let stop = self.tree.structured(f, fn(v) { self.owning(fn() { set(v) }) })
        n.prop_set(Prop::MovesWindow.ord(), stop)
      })
  }
  self
}

///|
/// How fast a finger goes as of one of its events (Drag's): known (none, called off), or its trackers as they were
/// then, worked out as it is asked.
#derive(Eq, Debug)
pub struct DragSpeed {
  priv across : TrackerSaid?
  priv down : TrackerSaid?
}

///|
/// No speed (a finger called off, or one that cannot tell).
let drag_still : DragSpeed = { across: None, down: None }

///|
/// How fast the finger goes as of this event, across (the window's points a ms), from its own events since it went down
/// by their own times (Tracker: Compose's VelocityTracker, a pause cutting it, as an old view's list flings at): 0 where
/// it cannot tell. Worked out as it is asked, of those events as they were then (a finger's moves come many a frame,
/// most never asked how fast).
pub fn Drag::vx(self : Drag) -> Double {
  match self.speed.across {
    Some(s) => s.velocity()
    None => 0.0
  }
}

///|
/// How fast the finger goes as of this event, down (Drag::vx's).
pub fn Drag::vy(self : Drag) -> Double {
  match self.speed.down {
    Some(s) => s.velocity()
    None => 0.0
  }
}

///|
/// A finger or the pointer held on a node (View::on_drag): put down, moved, let go or called off (the host took it:
/// a gesture of the system's), where (in the node's own terms: from its top left as it is drawn then) and when (the
/// event's own moment).
#derive(Eq, Debug)
pub(all) enum DragIs {
  Down
  Moved
  Up
  Off
}

///|
/// By its name, as tests write a drag's step: what `derive(Show)` wrote.
pub impl Show for DragIs with output(self, logger) {
  logger.write_string(
    match self {
      Down => "Down"
      Moved => "Moved"
      Up => "Up"
      Off => "Off"
    },
  )
}

///|
#derive(Eq, Debug)
pub(all) struct Drag {
  kind : DragIs
  /// where, in the node's own terms then (where it is drawn as of `at`)
  x : Double
  y : Double
  at : Double
  /// where, in the window's: how far the finger itself went, whatever moved the node meanwhile
  wx : Double
  wy : Double
  /// where it went down, in the node's own terms as of then (a gesture's words: View::gesture; a raw event's: where it
  /// is)
  ox : Double
  oy : Double
  /// which finger: the same one from its down to its end, whichever others went down or were let go meanwhile (the
  /// first of a hold 0, the next 1 and on)
  finger : Int
  /// when the finger went down: a hold another node held first and handed it (Tree::hand_through) keeps the moment it
  /// began, what it counts how long it is held from
  since : Double
  /// how wide and how tall the node is laid out as of then, in its own terms (what `x` and `y` are within: a press's
  /// ripple as big as what it ripples, nothing of its layout read back for it; nothing, called off)
  w : Double
  h : Double
  /// how fast the finger goes as of this event (Drag::vx, Drag::vy): its own events since it went down, kept as they
  /// were then, the speed worked out of them only where it is asked
  priv speed : DragSpeed
}

///|
/// What a finger or the pointer held on it does as it goes: put down on it, it is the node's till it is let go or
/// called off (moved anywhere meanwhile), each event handled at its own moment as one change (Tree::event), outside
/// any tracking. One let go meanwhile is told nothing more. Up to `fingers` held on it at once, each told by its own
/// events (Drag's `finger`); one more down calls the hold off (each of those down told Off), the rest of it nobody's.
/// `whole`: a drag anywhere on it is its own (a picture a drag pans, as the old view's `capture`): a press on it takes
/// nothing drawn over it smaller than its room from round where that is drawn (reach.mbt). `captures`: while held, it
/// alone is pointed at, and only while the pointer is over it (a slider's or a scrollbar's thumb: the controls the
/// pointer passes over meanwhile take no hover, show no tip), as the web's setPointerCapture; not for what is dragged
/// onto something that should answer it being over it (a file onto a folder).
pub fn View::on_drag(
  self : View,
  f : (Drag) -> Unit,
  fingers? : Int = 1,
  whole? : Bool = false,
  captures? : Bool = false,
) -> View {
  guard self.live() is Some(n) else { return self }
  self.mark_structure_own()
  n.fingers = if fingers < 1 { 1 } else { fingers }
  n.drags_whole = whole
  n.drag_captures = captures
  n.drag_said = n.drag_said + 1
  // (a raw on_drag, or a gesture said anew: answering a hold alone only where the gesture says so after it)
  n.hold_only = None
  self.drag_ended()
  // (said anew: a finger held on it now is the one before's, ended)
  match self.tree.held {
    Some(h) if h.at == self.at && h.gen == self.gen => self.tree.held_to(None)
    _ => ()
  }
  n.on_drag = Some(f)
  self.tree.inputs_own_said(self.at)
  self.tree.hits_bump()
  self
}

///|
/// Where in a node a finger is taken at a moment, the rest passed to what is under it as though it were not there.
pub(all) enum Takes {
  /// rects of it (x0, y0, x1, y1, in its own terms), given how big it is and the moment: what a finger finds, and what
  /// a host drawing under it is told covers what it draws (Tree::finger_areas)
  Areas((Double, Double, Double) -> Array[(Double, Double, Double, Double)])
  /// a node hosting another's (View::hosted): where what it hosts takes it, asked of the point (in its own terms) and
  /// the moment; what it hosts tells a host its own targets
  AsHosted((Double, Double, Double) -> Bool)
}

///|
/// Whether a finger at (x, y) in node `n`, `w` by `h` (in its own terms), is taken at `at` (View::takes; all of it where
/// it says nothing).
fn Tree::takes_here(self : Tree, n : Node, x : Double, y : Double, w : Double, h : Double, at : Double) -> Bool {
  self.takes_said(n)
  match n.takes {
    Some(Areas(_)) => self.takes_rects(n, w, h, at).iter().any(fn(r) { x >= r.0 && y >= r.1 && x < r.2 && y < r.3 })
    Some(AsHosted(f)) => f(x, y, at)
    None => true
  }
}

///|
/// Where node `n`, `w` by `h`, takes a finger at `at` as it says (View::takes): rects of it in its own terms. What asks,
/// where it follows what it reads (a point followed, a frame painted), follows the node's reading of it for that size and
/// moment (takes_units: what it says and what it read for it from one reading, worked out again as what it read
/// changes, following nothing once nothing follows it) and its telling (takes_ver: said anew, let go), never what it
/// read: one node's let go lets go of what that read alone. What asks following nothing, read as it is.
fn Tree::takes_rects(
  self : Tree,
  n : Node,
  w : Double,
  h : Double,
  at : Double,
) -> Array[(Double, Double, Double, Double)] {
  ignore(self)
  guard n.takes is Some(Areas(f)) else { return [] }
  if @signals.active_sub() is None {
    return f(w, h, at)
  }
  // (those nothing follows let go of, what they read with them; the one of this size and moment, else one made)
  let unit : Ref[@signals.Computed[Array[(Double, Double, Double, Double)]]?] = Ref(None)
  n.takes_units = n.takes_units.filter(fn(e) {
    let (u, uw, uh, uat) = e
    if uw == w && uh == h && uat == at {
      unit.val = Some(u)
      true
    } else if u.watched() {
      true
    } else {
      u.dispose()
      false
    }
  })
  let u = match unit.val {
    Some(u) => u
    None => {
      let u = @signals.computed(fn(_) { f(w, h, at) })
      n.takes_units.push((u, w, h, at))
      u
    }
  }
  u.get()
}

///|
/// Where in it a finger is taken, as of a moment (`areas` given how big it is and the logic's moment as a finger comes:
/// Tree::target_at): what it draws there then, as rects of it in its own terms (x0, y0, x1, y1), the rest passed to
/// what is under it as though it were not there. Of the same state what draws it is drawn by, worked out at that
/// moment; a host drawing under it told the same (Tree::finger_areas).
pub fn View::takes(
  self : View,
  areas : (Double, Double, Double) -> Array[(Double, Double, Double, Double)],
) -> View {
  self.takes_so(Areas(areas))
}

///|
/// A node hosting another's (View::hosted): where in it a finger is taken, as what it hosts finds it (`f` given where in
/// it, in its own terms, and the logic's moment), the rest passed to what is under it. What it hosts tells a host
/// drawing under it its own targets.
pub fn View::hosted_takes(self : View, f : (Double, Double, Double) -> Bool) -> View {
  // (a node of the tree's own says where it takes one as rects, View::takes: what a host under it is told the same)
  if self.live() is Some(n) && !n.hosted {
    @halt.saying("hosted_takes of a node hosting nothing: View::takes")
  }
  self.takes_so(AsHosted(f))
}

///|
fn View::takes_so(self : View, t : Takes) -> View {
  guard self.live() is Some(n) else { return self }
  // (said, then what read the one said before let go of and what asked told, one change: told, it asks the new)
  n.takes = Some(t)
  self.tree.takes_off(n)
  self
}

///|
/// What reads where node `n` takes a finger, following what it reads (a point followed, a frame painted), follows how
/// it is said (takes_ver: said anew, whichever way, from none on; let go), at every way of saying it: all of it where it
/// says none, as it hosts, by rects (theirs to read by the node's reading: Tree::takes_rects).
fn Tree::takes_said(self : Tree, n : Node) -> Unit {
  ignore(self)
  if @signals.active_sub() is None {
    return
  }
  let v = match n.takes_ver {
    Some(v) => v
    None => {
      let v = @signals.signal(0, same=fn(a, b) { a == b })
      n.takes_ver = Some(v)
      v
    }
  }
  v.get() |> ignore
}

///|
/// Where node `n` takes a finger said anew, or it let go: its reading of it let go (what that read followed no more, at
/// once), what asked told (takes_ver), what is pointed at worked out again.
fn Tree::takes_off(self : Tree, n : Node) -> Unit {
  for e in n.takes_units {
    e.0.dispose()
  }
  n.takes_units = []
  self.hits_bump()
  match n.takes_ver {
    Some(v) => v.set(v.untracked() + 1)
    None => ()
  }
}

///|
/// What its on_drag set going ended (said anew, let go): a hold on it its own again (Tree::yields), whatever said it.
fn Tree::drag_ended_at(self : Tree, at : Int) -> Unit {
  let n = self.nodes[at]
  n.yields = false
  match n.drag_end {
    Some(end) => {
      n.drag_end = None
      end()
    }
    None => ()
  }
}

///|
fn View::drag_ended(self : View) -> Unit {
  self.tree.drag_ended_at(self.at)
}

///|
/// A finger put down on node `id` to press it (Tree::target_at's Pressed): the hold its till let go (Tree::press_held:
/// whether it still is), called off as any hold is (Tree::hold_lost_in), never handed to another.
pub fn Tree::hold_press(self : Tree, id : NodeId) -> Unit {
  self.held_to(Some(id))
}

///|
/// Whether the hold is still node `id`'s (let go as it is asked: a press let go then is its only if so).
pub fn Tree::press_held(self : Tree, id : NodeId) -> Bool {
  let still = match self.held {
    Some(h) => h == id
    None => false
  }
  if still {
    self.held_to(None)
  }
  still
}

///|
/// The hold (a finger held on a node: Tree::held) called off where that node is `at` or in it, at the moment of what
/// called it off (taking no input from then: leaving, said to take none; the window no longer in front): told so once
/// (Off), at once, whatever frames come; what it set going for the hold (a hold's moment) let go with it.
pub fn Tree::hold_lost_in(self : Tree, at : Int) -> Unit {
  guard self.held is Some(h) else { return }
  let mut i = h.at
  let mut under = false
  while i >= 0 && i < self.nodes.length() {
    if i == at {
      under = true
      break
    }
    i = self.nodes[i].parent
  }
  if !under {
    return
  }
  self.held_to(None)
  let n = self.nodes[h.at]
  if !n.live || n.gen != h.gen {
    return
  }
  match n.on_drag {
    Some(f) => {
      let t = self.cause_now()
      let fingers = self.fingers_off()
      let said = n.drag_said
      @signals.untracked(fn() {
        for g in fingers {
          // (each told only while the node and this on_drag are still its: what one told let go of hears no more)
          guard bound_still(n, h, said) else { break }
          f({
            kind: Off,
            x: 0.0,
            y: 0.0,
            at: t,
            wx: 0.0,
            wy: 0.0,
            ox: 0.0,
            oy: 0.0,
            finger: g,
            since: t,
            w: 0.0,
            h: 0.0,
            speed: drag_still,
          })
        }
      })
    }
    None => ()
  }
}

///|
/// `f`, a move of a system's batch of a finger's samples after its first (ui's touches.mbt), taken as the first found
/// things: what takes it finds nothing laid out again for it (Tree::drag_at), what the batch changed laid out once, as
/// its last is taken.
pub fn Tree::moves_unlaid(self : Tree, f : () -> Unit) -> Unit {
  let was = self.moves_unlaid
  self.moves_unlaid = true
  f()
  self.moves_unlaid = was
}

///|
/// Laid out as of the logic's moment (Tree::logic_at), what the change under way set so far pulled into its properties (as a
/// computed read in a batch is: nothing told, no structure or effect run before the change ends), the clock put back
/// where it was drawn at: for where things are as an event finds them (View::laid_size, Tree::drag_at).
fn Tree::laid_now(self : Tree, via? : Int = 2) -> Bool {
  if self.last_w <= 0.0 {
    return false
  }
  let passes_was = self.work.passes
  let at = self.logic_said()
  let shown = self.clock.untracked()
  // (its clock set to the moment and back: what that tells is no change of its own to settle after)
  let was_standing = self.standing
  self.standing = true
  @signals.untracked(fn() {
    self.clock_to(at, beat=true)
    self.pull()
    self.pass_via = via
    self.laid_out(at)
  })
  if shown != at {
    @signals.untracked(fn() {
      self.clock_to(shown, beat=true)
    })
  }
  self.standing = was_standing
  self.work.passes > passes_was
}

///|
/// Node `id` held: `kind` at (x, y) in the window, at `at` (in an event already: that one's moment), as one event of that
/// moment (Tree::event: what had ended by then settled first, where things are brought to then), handed to its on_drag
/// where it is in its own terms then. A down takes the hold; anything else goes only to the node holding it. Where that
/// one takes no press by then (leaving, or what holds it said to take none) the hold is called off, told so once (Off),
/// and nothing more goes to it; let go (View::let_go), it is told nothing. Whether it took the event.
pub fn Tree::drag_at(
  self : Tree,
  id : NodeId,
  kind : DragIs,
  x : Double,
  y : Double,
  at : Double,
  finger? : Int = 0,
  track? : Array[(Double, Double, Double)] = [],
) -> Bool {
  // (one moment for all of it: an event's own, or the one it is told in)
  let t = if self.cause_at >= 0.0 { self.cause_at } else { at }
  if self.cause_at < 0.0 {
    self.bring_to(t)
  }
  let took = Ref(false)
  self.event(t, fn() {
    // (where things are as of then, what the change under way set before it counted: an event inside another too; a
    // move of a batch after its first where the first found them, the batch laid out once, at its last: ui's
    // touches.mbt)
    if !self.moves_unlaid {
      self.laid_now(via=9) |> ignore
    }
    let id = self.handed_to(id); let holding = match self.held {
      Some(h) => h == id
      None => false
    }
    if kind != Down && !holding {
      return
    }
    // (a finger not down on it: none of its)
    if kind != Down && kind != Off && !self.downs.contains(finger) {
      took.val = true
      return
    }
    if id.at < 0 || id.at >= self.nodes.length() {
      self.held_to(None)
      return
    }
    let n = self.nodes[id.at]
    if !n.live || n.gen != id.gen {
      self.held_to(None)
      return
    }
    match n.on_drag {
      None => self.held_to(None)
      Some(f) => {
        let (nx, ny, ns) = self.placed(id.at)
        // (this finger's own events by their own times, from where it went down, each counted once it is taken:
        // `track` its events before this one's, a hold taken over as it moved; a new hold, none of another's)
        let track_now = fn(down : Bool) { self.tracked(finger, down, track, t, x, y) }
        let told = fn(kind : DragIs, finger : Int, speed : DragSpeed) {
          f({
            kind,
            x: (x - nx) / ns,
            y: (y - ny) / ns,
            at: t,
            wx: x,
            wy: y,
            ox: (x - nx) / ns,
            oy: (y - ny) / ns,
            finger,
            since: t,
            w: n.flex.width,
            h: n.flex.height,
            speed,
          })
        }
        // (called off, all of it: the hold and the fingers let go of first, then each finger down told so while the node
        // and this on_drag are still its: what one told let go of hears no more)
        let said = n.drag_said
        let off = fn() {
          self.held_to(None)
          let fingers = self.fingers_off()
          for g in fingers {
            guard bound_still(n, id, said) else { break }
            told(Off, g, drag_still)
          }
        }
        if self.pressless_own_at(id.at) || (!self.allows(id) && !(holding && self.drag_continues())) {
          if holding {
            off()
          }
          return
        }
        match kind {
          Down if holding =>
            if self.downs.contains(finger) {
              took.val = true
            } else if self.downs.length() < n.fingers {
              // (another finger, as many as it takes)
              self.downs.push(finger)
              took.val = true
              told(Down, finger, track_now(true))
            } else if self.zoom_hand(id, finger, x, y, t) { took.val = true } else {
              // (one more than it takes: the hold called off)
              off()
            }
          Down => {
            self.held_to(Some(id))
            self.downs.clear()
            self.downs.push(finger)
            took.val = true
            self.held_tracks.clear()
            told(Down, finger, track_now(true))
          }
          Moved => {
            took.val = true
            told(Moved, finger, track_now(false))
          }
          Up => {
            let v = self.tracked(finger, false, track, t, x, y, up=true)
            self.held_tracks.remove(finger)
            self.downs.retain(fn(g) { g != finger })
            if self.downs.is_empty() {
              self.held_to(None)
            }
            took.val = true
            told(Up, finger, v)
          }
          Off => off()
        }
      }
    }
  })
  took.val
}

///|
/// Finger `finger`'s event at `t` at (x, y) in the window counted with its own before it (`down`: it goes down, `track`
/// what it did before this from where it went down, by their own times (this one where it went down among them), else
/// from here): how fast it goes as of it (across, down, points a ms; Tracker::velocity_at), kept to be worked out as it
/// is asked. `up`: it goes up there, no sample where it says the last place again (Tracker::up).
fn Tree::tracked(
  self : Tree,
  finger : Int,
  down : Bool,
  track : Array[(Double, Double, Double)],
  t : Double,
  x : Double,
  y : Double,
  up? : Bool = false,
) -> DragSpeed {
  let (tx, ty) = match self.held_tracks.get(finger) {
    Some(p) if !down => p
    _ => {
      let p = (Tracker::new(), Tracker::new())
      self.held_tracks[finger] = p
      for e in track {
        p.0.add(e.0, e.1)
        p.1.add(e.0, e.2)
      }
      p
    }
  }
  // (down with what it did before: those its events, this one where it went down among them)
  if up {
    tx.up(t, x)
    ty.up(t, y)
  } else if !(down && track.length() > 0) {
    tx.add(t, x)
    ty.add(t, y)
  }
  { across: Some(tx.said_at(t)), down: Some(ty.said_at(t)) }
}

///|
/// Whether node `n` is still `id` and its on_drag still the saying `said` (not let go, not said anew: even with the same
/// function, a saying of its own).
fn bound_still(n : Node, id : NodeId, said : Int) -> Bool {
  n.live && n.gen == id.gen && n.on_drag is Some(_) && n.drag_said == said
}

///|
/// Maximum number of simultaneous fingers accepted by node `id`'s `on_drag` (0 if not live).
pub fn Tree::max_fingers(self : Tree, id : NodeId) -> Int {
  if self.alive_id(self.handed_to(id)) {
    self.nodes[self.handed_to(id).at].fingers
  } else {
    0
  }
}

///|
/// The fingers down on what is held, in the order they went down (none told: the first's), let go of.
fn Tree::fingers_off(self : Tree) -> Array[Int] {
  let was = if self.downs.is_empty() { [0] } else { self.downs.copy() }
  self.downs.clear()
  was
}

///|
/// What a finger held on a node comes to (View::gesture), worked out of its raw events (View::on_drag) alone, each at
/// its own moment: pressed (as it goes down), a tap (let go where it went down, not held long: where it is let go), a
/// hold (still where it went down for so long: at that moment, on the tree's timeline, whatever frames come), or a drag
/// (moved past the slop: begun (Down) where the finger is then, its moves from there, and how it ends: let go, Up;
/// called off, Off). Called off before it was a drag, or let go after a hold, `drag` is told so too; let go past the
/// slop with no move told before, `drag` is told its end alone (Up). One word an event, each with where the finger went
/// down (`ox`, `oy`): what a word does (letting the node go, saying another on_drag) is done before the next event is
/// told, never in the middle of one. `through`: a hold of that long is no hold of its own but what lies under it's, as
/// found as the finger went down (through.mbt): its own told Off then, the finger that one's. `held_first`, asked as a
/// finger goes down: whether it drags this node only once held (its `hold`'s while): moved past the slop before that,
/// it is what lies under it's, as found as it went down, handed on as a hold going through is (its own told Off, the
/// finger that one's where it is then; nothing there to take it, no drag of this one's either). A `hold` alone (no
/// `press`, `tap`, `drag`, `through` nor `held_first`): no press or drag of its own, a finger down on it the first's out
/// from it that takes one, as were it not there; held still within the slop as long as its hold, the finger its from
/// then, what had it told Off (no tap, no press of it), its hold told at once (hold_in.mbt). Not in a top row that moves
/// the window (the window's drag begins as the press goes down) nor over an old view: a finger held on it there is
/// theirs. With `hold_yields`, an ancestor can still take the drag after the hold callback runs.
pub fn View::gesture(
  self : View,
  slop : Double,
  press? : (Drag) -> Unit,
  tap? : (Drag) -> Unit,
  hold? : (Double, (Drag) -> Unit),
  drag? : (Drag) -> Unit,
  through? : Double,
  held_first? : (Drag) -> Bool,
  hold_yields? : Bool = false,
) -> View {
  // (a hold told, or handed through: one way of a hold, its moment the one recognizer's)
  let hold_ms = match (hold, through) {
    (Some((ms, _)), None) | (None, Some(ms)) => Some(ms)
    (None, None) => None
    _ => @halt.saying("a gesture's hold told or handed through, not both")
  }
  // (where the finger is, within the slop: where a hold handed through is handed)
  let last = Ref((0.0, 0.0))
  // (what this finger has come to so far: where it went down, whether it moved past the slop, whether held; whether
  // this gesture is over for good (its node's on_drag said anew, the node let go): nothing more told from it)
  let down : Ref[Drag?] = Ref(None)
  let moved = Ref(false)
  let held = Ref(false)
  // (this finger drags it only once held (`held_first`); moved before that and not handed on: none of it its)
  let first = Ref(false)
  let passed = Ref(false)
  let dead = Ref(false)
  let cancel_hold : Ref[() -> Unit] = Ref(fn() {  })
  let over = fn() {
    (cancel_hold.val)()
    cancel_hold.val = fn() {  }
    down.val = None
  }
  let id = self.id()
  // (one word an event, each with where it went down: what a word does is done before the next event is told, so no
  // event is told in two words, and what one word ends ends there)
  let word = fn(f : (Drag) -> Unit, d : Drag, o : Drag) { f({ ..d, ox: o.x, oy: o.y }) }
  self.on_drag(fn(d) {
    if dead.val {
      return
    }
    match d.kind {
      Down => {
        over()
        down.val = Some(d)
        last.val = (d.wx, d.wy)
        moved.val = false
        held.val = false
        passed.val = false
        first.val = match held_first {
          Some(f) => hold_ms is Some(_) && f(d)
          None => false
        }
        // (waiting on a tap, a hold or its own slop: the hold what holds it may take over as it moves, as a press's:
        // Tree::yields; its own once it is a drag or a hold)
        match self.live() {
          Some(n) => n.yields = true
          None => ()
        }
        match press {
          Some(f) => word(f, d, d)
          None => ()
        }
        // (what pressing it did may have ended it: its node let go, said to take no press)
        let still = !dead.val &&
          (match self.tree.held {
            Some(h) => h == id
            None => false
          })
        if !still {
          return
        }
        // (going through: what lies under it found now, kept by who it is)
        if through is Some(_) {
          self.tree.through_cover = Some(id)
        }
        if through is Some(_) || first.val {
          self.tree.through_found(id, d.wx, d.wy, d.since, d.finger)
        }
        match hold_ms {
          Some(ms) => {
            // (as long since the finger went down (a hold handed on from what held it first counts from then), never
            // before this down: one handed on later than that is held now, at the moment it was handed)
            let due = if d.since + ms > d.at { d.since + ms } else { d.at }
            cancel_hold.val = self.at_moment(due, fn() {
              let holding = match self.tree.held {
                Some(h) => h == id
                None => false
              }
              if !dead.val && holding && down.val is Some(o) && !moved.val {
                match hold {
                  Some((_, f)) => {
                    held.val = true
                    if !hold_yields {
                      match self.live() {
                        Some(n) => n.yields = false
                        None => ()
                      }
                    }
                    word(f, { ..o, at: due }, o)
                  }
                  // (handed through: its own hold ended by it, Off, the finger what lies under it's; nothing there to take
                  // it then, a hold still, no tap)
                  None => if !self.tree.hand_through(id, last.val.0, last.val.1) { held.val = true }
                }
              }
            })
          }
          None => ()
        }
      }
      Moved =>
        match down.val {
          Some(o) => {
            // (past the slop by how far the finger itself went: the drag begins where it is now)
            if !moved.val && ((d.wx - o.wx).abs() > slop || (d.wy - o.wy).abs() > slop) {
              moved.val = true
              match self.live() {
                Some(n) => n.yields = false
                None => ()
              }
              (cancel_hold.val)()
              cancel_hold.val = fn() {  }
              // (dragging it only once held, moved before: its press called off, once (Off), then what lies under it's,
              // handed on now; nothing there to take it, none of what follows this one's)
              if first.val && !held.val {
                passed.val = true
                match drag {
                  Some(f) => word(f, { ..d, kind: Off }, o)
                  None => ()
                }
                self.tree.hand_through(id, d.wx, d.wy, moved=true) |> ignore
                return
              }
              match drag {
                Some(f) => word(f, { ..d, kind: Down }, o)
                None => ()
              }
            } else if moved.val && !passed.val {
              match drag {
                Some(f) => word(f, d, o)
                None => ()
              }
            } else {
              last.val = (d.wx, d.wy)
            }
          }
          None => ()
        }
      Up | Off => {
        match self.live() {
          Some(n) => n.yields = false
          None => ()
        }
        let was = down.val
        let went = moved.val
        let was_held = held.val
        let was_passed = passed.val
        let was_first = first.val
        over()
        passed.val = false
        match was {
          // (moved before it was held, when it drags only so: called off then, none of what follows this one's)
          Some(_) if was_passed => ()
          // (let go past the slop with no move told, before the hold of one it drags only once held: its press called
          // off, no drag of it, no tap)
          Some(o) if was_first &&
            !was_held &&
            d.kind == Up &&
            ((d.wx - o.wx).abs() > slop || (d.wy - o.wy).abs() > slop) =>
            match drag {
              Some(f) => word(f, { ..d, kind: Off }, o)
              None => ()
            }
          // (let go, or called off, after a drag or a hold: its end, where it went down said with it)
          Some(o) if went || was_held || d.kind == Off =>
            match drag {
              Some(f) => word(f, d, o)
              None => ()
            }
          // (let go past the slop with no move said before: a drag that ends as it is told, in one word: its end, where
          // it went down with it, how far the finger went theirs to work out)
          Some(o) if (d.wx - o.wx).abs() > slop || (d.wy - o.wy).abs() > slop =>
            match drag {
              Some(f) => word(f, d, o)
              None => ()
            }
          Some(o) => {
            // (a tap: told the tree, after what it does, for the window's taps: Tree::gesture_tapped)
            match tap {
              Some(f) => {
                // (what the tap presses held where it is, press_stays.mbt)
                let stays = self.tree.press_stays(id)
                word(f, d, o)
                stays()
              }
              None => ()
            }
            self.tree.gesture_tapped = true
          }
          None => ()
        }
      }
    }
  })
  |> ignore
  // (said anew or let go: its hold's moment let go, nothing more told)
  guard self.live() is Some(n) else { return self }
  n.drag_end = Some(fn() {
    dead.val = true
    over()
  })
  // (a hold alone, nothing else: a press or a drag on it the first's out from it that takes one, held long its own)
  if hold is Some((ms, _)) && press is None && tap is None && drag is None && through is None && held_first is None {
    n.hold_only = Some((ms, slop))
  }
  self
}

///|
/// `f` done as it starts leaving: as the structure holding it, or what holds that, lets it go (closing its room on a
/// Move, at once, another picked in its place), at that moment, before what it binds rests (View::rests); outside any
/// tracking, so it may write state. Once; again only once it has come back (View::come_back) and starts leaving anew.
/// What is to be done as it is let go is View::owns's. It.
pub fn View::on_leaving(self : View, f : () -> Unit) -> View {
  guard self.live() is Some(n) else { return self }
  n.leavings.push(f)
  self
}

///|
/// `f` done as it comes back from leaving (View::come_back), it or what holds it, after its starting to leave was told
/// (View::on_leaving): at that moment, outside any tracking.
fn View::on_back(self : View, f : () -> Unit) -> View {
  guard self.live() is Some(n) else { return self }
  n.backs.push(f)
  self
}

///|
/// Node `at` and all it holds told they start leaving (View::on_leaving), each not told since it last came back.
fn Tree::tell_leaving(self : Tree, at : Int) -> Unit {
  guard at >= 0 && at < self.nodes.length() && self.nodes[at].live else { return }
  let n = self.nodes[at]
  if !n.leave_told {
    n.leave_told = true
    if n.leavings.length() > 0 {
      let fs = n.leavings.copy()
      @signals.untracked(fn() {
        for f in fs {
          f()
        }
      })
    }
  }
  for k in n.kids.copy() {
    self.tell_leaving(k)
  }
}

///|
/// Node `at` and all it holds told they are back from leaving (View::on_back), each told it started leaving.
fn Tree::tell_back(self : Tree, at : Int) -> Unit {
  guard at >= 0 && at < self.nodes.length() && self.nodes[at].live else { return }
  let n = self.nodes[at]
  if n.leave_told {
    n.leave_told = false
    if n.backs.length() > 0 {
      let fs = n.backs.copy()
      @signals.untracked(fn() {
        for f in fs {
          f()
        }
      })
    }
  }
  for k in n.kids.copy() {
    self.tell_back(k)
  }
}

///|
/// Like `Tree::tell_back`, resets `leave_told` and calls `on_back` on `at` and descendants, stopping descent at any
/// child that is itself independently leaving (`left_at >= 0.0`).
fn Tree::tell_back_reused(self : Tree, at : Int) -> Unit {
  guard at >= 0 && at < self.nodes.length() && self.nodes[at].live else { return }
  let n = self.nodes[at]
  if n.leave_told {
    n.leave_told = false
    if n.backs.length() > 0 {
      let fs = n.backs.copy()
      @signals.untracked(fn() {
        for f in fs {
          f()
        }
      })
    }
  }
  for k in n.kids.copy() {
    if k >= 0 && k < self.nodes.length() && self.nodes[k].live && self.nodes[k].left_at >= 0.0 {
      continue
    }
    self.tell_back_reused(k)
  }
}

///|
/// Registers `f` to run once right before this node's children are let go, only when this node itself is let go (not
/// as part of an enclosing subtree's `let_go`).
fn View::before_let_go(self : View, f : () -> Unit) -> Unit {
  guard self.live() is Some(n) else { return }
  n.before_let_go = Some(f)
}

///|
/// Takes and clears this node's `come_wake`, if any.
fn View::take_come_wake(self : View) -> (() -> Unit)? {
  guard self.live() is Some(n) else { return None }
  let w = n.come_wake
  n.come_wake = None
  w
}

///|
/// Notifies readers of `View::leaving()` on this node so they re-read their parent chain when woken.
fn View::bump_going(self : View) -> Unit {
  guard self.live() is Some(n) else { return }
  told_going(n)
}

///|
/// The binding of its property `ord` (Prop::ord) stopped, where it has one: taken out first, then stopped.
fn Node::prop_stop(self : Node, ord : Int) -> Unit {
  for i, p in self.props {
    if p.0 == ord {
      remove_prop(self.props, i)
      (p.1)()
      return
    }
  }
}

///|
/// What stops the binding of its property `ord` (Prop::ord) now `stop`, in the place of any it had.
fn Node::prop_set(self : Node, ord : Int, stop : () -> Unit) -> Unit {
  for i, p in self.props {
    if p.0 == ord {
      self.props[i] = (ord, stop)
      return
    }
  }
  self.props.push((ord, stop))
}

///|
/// Whether its property `ord` (Prop::ord) is bound.
fn Node::prop_has(self : Node, ord : Int) -> Bool {
  for p in self.props {
    if p.0 == ord {
      return true
    }
  }
  false
}

///|
/// `f` run once as it is let go (what it holds that is no effect: a computed to dispose, a resource to close).
pub fn View::owns(self : View, f : () -> Unit) -> View {
  guard self.live() is Some(n) else { return self }
  n.drops.push((n.drop_next, f))
  n.drop_next = n.drop_next + 1
  self
}

///|
/// Per-`Tree` rest/wake state kept beside `Tree` (keyed by `Tree` identity, cleared on `Tree::dispose`) so `Tree`'s C
/// struct layout in `decls.h` stays unchanged across `MBC_STORE` cached units.
priv struct RestBook {
  hooks : Map[Int, (Int, Array[NodeRestHook])]
  mut hook_next : Int
  roots : Map[Int, SleepScope]
  mut epoch : Int
  mut sleep_gen : Int
  mut asleep_reg_ver : Int
  mut roots_added_ver : Int
  signal_wakes : Map[Int, (Int, Array[() -> Unit])]
  nested_pools : Map[Int, Array[(Int, Int, () -> () -> Unit)]]
  mut nested_pool_next : Int
  timeline_owners : Array[(Ref[Bool], NodeId)]
  mut timeline_retain_at : Int
  hook_bits : Array[UInt]
  root_bits : Array[UInt]
  sig_bits : Array[UInt]
  pool_bits : Array[UInt]
}

///|
fn rest_bit_set(bits : Array[UInt], idx : Int) -> Unit {
  let w = idx >> 5
  while bits.length() <= w {
    bits.push(0U)
  }
  bits[w] = bits[w] | (1U << (idx & 31))
}

///|
fn rest_bit_clear(bits : Array[UInt], idx : Int) -> Unit {
  let w = idx >> 5
  if w < bits.length() {
    bits[w] = bits[w] & (1U << (idx & 31)).lnot()
  }
}

///|
fn rest_bit_has(bits : Array[UInt], idx : Int) -> Bool {
  let w = idx >> 5
  w < bits.length() && (bits[w] & (1U << (idx & 31))) != 0U
}

///|
// kept across runs: per-Tree side table + 1-slot MRU cache, cleared on `Tree::dispose`
let tree_rest_books : Ref[Array[(Tree, RestBook)]] = Ref([])

///|
// kept across runs: 1-slot MRU cache for `Tree::rest_book` / `rest_book_opt`, cleared on `Tree::dispose`
let last_rest_book : Ref[(Tree, RestBook)?] = Ref(None)

///|
fn Tree::rest_book_opt(self : Tree) -> RestBook? {
  match last_rest_book.val {
    Some((t, book)) if physical_equal(t, self) => return Some(book)
    _ => ()
  }
  for entry in tree_rest_books.val {
    if physical_equal(entry.0, self) {
      last_rest_book.val = Some(entry)
      return Some(entry.1)
    }
  }
  None
}

///|
fn Tree::rest_book(self : Tree) -> RestBook {
  match last_rest_book.val {
    Some((t, book)) if physical_equal(t, self) => return book
    _ => ()
  }
  for entry in tree_rest_books.val {
    if physical_equal(entry.0, self) {
      last_rest_book.val = Some(entry)
      return entry.1
    }
  }
  let book : RestBook = {
    hooks: {},
    hook_next: 0,
    roots: {},
    epoch: 0,
    sleep_gen: 0,
    asleep_reg_ver: 0,
    roots_added_ver: 0,
    signal_wakes: {},
    nested_pools: {},
    nested_pool_next: 0,
    timeline_owners: [],
    timeline_retain_at: 32,
    hook_bits: [],
    root_bits: [],
    sig_bits: [],
    pool_bits: [],
  }
  let pair = (self, book)
  tree_rest_books.val.push(pair)
  last_rest_book.val = Some(pair)
  book
}

///|
fn Tree::rest_book_clear(self : Tree) -> Unit {
  match last_rest_book.val {
    Some((t, _)) if physical_equal(t, self) => last_rest_book.val = None
    _ => ()
  }
  let arr = tree_rest_books.val
  let mut found = -1
  for i = 0; i < arr.length(); i = i + 1 {
    if physical_equal(arr[i].0, self) {
      found = i
      break
    }
  }
  if found >= 0 {
    let (_, book) = arr.remove(found)
    book.hooks.clear()
    book.roots.clear()
    book.signal_wakes.clear()
    book.nested_pools.clear()
    book.timeline_owners.clear()
    book.hook_bits.clear()
    book.root_bits.clear()
    book.sig_bits.clear()
    book.pool_bits.clear()
    if arr.is_empty() {
      tree_rest_books.val = []
    }
  }
}

///|
/// Per-node rest/wake hook registered via `View::on_rest` or `View::when_active`, stored on `RestBook::hooks`
/// keyed by `node.at` and verified by `node.gen` (never in `Node`, keeping `Node`'s layout unchanged).
priv struct NodeRestHook {
  id : Int
  while_covered : Bool
  rest : () -> Unit
  wake : () -> Unit
  mut active : Bool
  mut disposed : Bool
}

///|
/// Explicit sleep root state on `RestBook::roots`, distinguishing attached rested nodes (`View::rests`) and parked
/// subtrees (`View::park`, `EachKept`) from detached live nodes (shared-element flight copies).
priv struct SleepScope {
  gen : Int
  mut covered : Int
  mut deep : Int
  mut frozen : Int
  mut sleep_gen : Int
  mut disposed : Bool
}

///|
fn hook_should_rest(hook : NodeRestHook, has_covered : Bool, has_deep : Bool) -> Bool {
  has_deep || (hook.while_covered && has_covered)
}

///|
/// Effective sleep mask `(has_covered, has_deep)` for node `at` by walking its parent chain against `RestBook::roots`.
fn Tree::effective_sleep(self : Tree, at : Int) -> (Bool, Bool) {
  guard self.rest_book_opt() is Some(book) && book.roots.length() > 0 else { return (false, false) }
  let mut has_covered = false
  let mut has_deep = false
  let mut i = at
  while i >= 0 && i < self.nodes.length() {
    let n = self.nodes[i]
    if rest_bit_has(book.root_bits, i) {
      match book.roots.get(i) {
        Some(scope) if scope.gen == n.gen && !scope.disposed => {
          if scope.covered > 0 {
            has_covered = true
          }
          if scope.deep > 0 {
            has_deep = true
          }
          if has_covered && has_deep {
            break
          }
        }
        _ => ()
      }
    }
    if !n.live {
      break
    }
    i = n.parent
  }
  (has_covered, has_deep)
}

///|
/// Whether any active `SleepScope` on `at` or its ancestors currently freezes reactive bindings (`freeze_bindings=true`).
fn Tree::effective_frozen(self : Tree, at : Int) -> Bool {
  guard self.rest_book_opt() is Some(book) && book.roots.length() > 0 else { return false }
  let mut i = at
  while i >= 0 && i < self.nodes.length() {
    let n = self.nodes[i]
    if rest_bit_has(book.root_bits, i) {
      match book.roots.get(i) {
        Some(scope) if scope.gen == n.gen && !scope.disposed && scope.frozen > 0 => return true
        _ => ()
      }
    }
    if !n.live {
      break
    }
    i = n.parent
  }
  false
}

///|
/// Preserve an enclosing ancestor's active sleep/freeze state on `(at, gen)` before detaching `parent = -1` during
/// teardown so descendants waking mid-teardown still see the enclosing sleep state until `rest_scope_dispose(at, gen)`.
fn Tree::inherit_ancestor_sleep(self : Tree, at : Int, gen : Int, parent : Int) -> Unit {
  guard parent >= 0 && self.rest_book_opt() is Some(book) && book.roots.length() > 0 else { return }
  let (cov, deep) = self.effective_sleep(parent)
  let frz = self.effective_frozen(parent)
  if !cov && !deep && !frz {
    return
  }
  match book.roots.get(at) {
    Some(scope) if scope.gen == gen && !scope.disposed => {
      if cov {
        scope.covered += 1
      }
      if deep {
        scope.deep += 1
      }
      if frz {
        scope.frozen += 1
      }
    }
    _ => {
      book.sleep_gen += 1
      book.roots[at] = {
        gen,
        covered: if cov { 1 } else { 0 },
        deep: if deep { 1 } else { 0 },
        frozen: if frz { 1 } else { 0 },
        sleep_gen: book.sleep_gen,
        disposed: false,
      }
      rest_bit_set(book.root_bits, at)
      book.epoch += 1
    }
  }
}

///|
/// Clean up `RestBook::roots` and `RestBook::signal_wakes` when node `(at, gen)` is disposed (`let_go` or `retire_parked`).
/// `RestBook::hooks` disposal runs exclusively through `self.owns`.
fn Tree::rest_scope_dispose(self : Tree, at : Int, gen : Int) -> Unit {
  guard self.rest_book_opt() is Some(book) else { return }
  if rest_bit_has(book.root_bits, at) {
    match book.roots.get(at) {
      Some(scope) if scope.gen == gen => {
        scope.disposed = true
        book.sleep_gen = book.sleep_gen + 1
        scope.sleep_gen = book.sleep_gen
        book.epoch = book.epoch + 1
        book.roots.remove(at)
        rest_bit_clear(book.root_bits, at)
      }
      _ => ()
    }
  }
  if rest_bit_has(book.sig_bits, at) {
    match book.signal_wakes.get(at) {
      Some((g, _)) if g == gen => {
        book.signal_wakes.remove(at)
        rest_bit_clear(book.sig_bits, at)
      }
      _ => ()
    }
  }
}

///|
/// Register a rest/wake hook on `self` and return an unregistration closure for short-lived hooks (such as
/// `View::at_moment(while_active=true)`). Returns `(initially_asleep, hook, unregister)`.
fn View::on_rest_hook(
  self : View,
  f : () -> Unit,
  wake : () -> Unit,
  while_covered : Bool,
) -> (Bool, NodeRestHook, () -> Unit)? {
  guard self.live() is Some(n) else { return None }
  let tree = self.tree
  let book = tree.rest_book()
  let at = self.at
  let gen = n.gen
  let (has_covered, has_deep) = tree.effective_sleep(at)
  let initially_asleep = has_deep || (while_covered && has_covered)
  if initially_asleep {
    book.asleep_reg_ver = book.asleep_reg_ver + 1
  }
  let id = book.hook_next
  book.hook_next = id + 1
  let hook : NodeRestHook = { id, while_covered, rest: f, wake, active: !initially_asleep, disposed: false }
  let need_owns = match book.hooks.get(at) {
    Some((g, list)) if g == gen => {
      list.push(hook)
      false
    }
    _ => {
      book.hooks[at] = (gen, [hook])
      true
    }
  }
  rest_bit_set(book.hook_bits, at)
  if need_owns {
    // Single disposal path for all `rest_hooks` on this `(at, gen)`: LIFO teardown via `self.owns`.
    // Registered at most once per `(at, gen)` even when short-lived hooks unregister and empty `list`.
    self.owns(fn() {
      match book.hooks.get(at) {
        Some((g, list)) if g == gen => {
          book.hooks.remove(at)
          rest_bit_clear(book.hook_bits, at)
          let mut i = list.length() - 1
          while i >= 0 {
            let h = list[i]
            if !h.disposed {
              h.disposed = true
              h.active = false
              (h.rest)()
            }
            i = i - 1
          }
          list.clear()
        }
        _ => ()
      }
    })
    |> ignore
  }
  let unreg = fn() {
    if !hook.disposed {
      hook.disposed = true
      hook.active = false
    }
    match book.hooks.get(at) {
      Some((g, list)) if g == gen =>
        match list.search_by(fn(e) { e.id == id }) {
          Some(i) => {
            list.remove(i) |> ignore
            if list.is_empty() {
              // Keep `(gen, list)` in `book.hooks` until node disposal so subsequent hooks reuse the single `owns`.
              book.hooks[at] = (g, [])
            }
          }
          None => ()
        }
      _ => ()
    }
  }
  Some((initially_asleep, hook, unreg))
}

///|
/// Register a nested parking pool propagator on host slot `self` (used by `EachKept`).
/// When an ancestor of `self` enters `deep` sleep, `on_outer_deep` is called and returns a release closure run on wake.
fn View::register_nested_pool(self : View, on_outer_deep : () -> () -> Unit) -> Unit {
  guard self.live() is Some(n) else { return }
  let book = self.tree.rest_book()
  let at = self.at
  let gen = n.gen
  let id = book.nested_pool_next
  book.nested_pool_next = id + 1
  match book.nested_pools.get(at) {
    Some(list) if list.length() > 0 && list[0].1 == gen => list.push((id, gen, on_outer_deep))
    _ => book.nested_pools[at] = [(id, gen, on_outer_deep)]
  }
  rest_bit_set(book.pool_bits, at)
  self.owns(fn() {
    match book.nested_pools.get(at) {
      Some(list) => {
        match list.search_by(fn(e) { e.0 == id && e.1 == gen }) {
          Some(i) => {
            list.remove(i) |> ignore
            if list.is_empty() {
              book.nested_pools.remove(at)
              rest_bit_clear(book.pool_bits, at)
            }
          }
          None => ()
        }
      }
      None => ()
    }
  })
  |> ignore
}

///|
/// `f` run as this node enters rest (`View::park`, `View::rests`, `EachKept`: after bindings in the subtree rest,
/// in post-order children-before-parent and LIFO on the same node) and once as it is let go (`View::owns`: so
/// idempotent cleanup hooks that may be re-dirtied by untracked reads while parked still clean up on disposal).
/// `wake` runs in pre-order (ancestors before descendants, FIFO on the same node) when the last blocking sleep reason clears.
/// Registering on an already-sleeping node does not retroactively invoke `f`; a subsequent wake still invokes `wake`.
/// For strict 1:1 paired acquire/release resources (never double-leaving on disposal of an already-resting node), use `View::when_active`.
/// `while_covered` defaults to `false`: only deep sleep rests the hook; pass `true` to also rest while covered in a stack.
pub fn View::on_rest(
  self : View,
  f : () -> Unit,
  wake? : () -> Unit = fn() {  },
  while_covered? : Bool = false,
) -> View {
  let _ = self.on_rest_hook(f, wake, while_covered)
  self
}

///|
/// Create a child box that starts in `covered` rest (`drop_holds=false`) if `covered()` is already true BEFORE
/// `make(target)` runs, and toggles `covered` rest whenever `covered()` changes.
/// This ensures `when_active(while_covered=true)` registered inside `make(target)` never fires a spurious initial
/// `enter` when constructed while already covered (e.g. Medium Tape `Page` built while `Side` is foreground).
pub fn View::covered_box(self : View, covered : () -> Bool, make : (View) -> Unit) -> View {
  let wake : Ref[(() -> Unit)?] = Ref(None)
  let release = fn() {
    match wake.val {
      Some(w) => {
        wake.val = None
        w()
      }
      None => ()
    }
  }
  let target = self.box(fn(target) {
    if @signals.untracked(covered) && target.alive() {
      wake.val = Some(target.tree.rest_begin(target.at, drop_holds=false, freeze_bindings=false))
    }
    make(target)
  })
  self.reacts(
    covered,
    fn(on) {
      if on {
        if wake.val is None && target.alive() {
          wake.val = Some(target.tree.rest_begin(target.at, drop_holds=false, freeze_bindings=false))
        }
      } else {
        release()
      }
    },
    at_start=true,
  )
  self.owns(release) |> ignore
  target
}

///|
/// Put child `target` into `covered` rest (`drop_holds=false`, without freezing visible reactive bindings) whenever
/// `covered()` is true, and wake it when `covered()` becomes false. The reactive watcher is owned by `self` (outside
/// `target`'s sleep subtree) so it never freezes itself while `target` is covered.
pub fn View::cover_child_while(self : View, target : View, covered : () -> Bool) -> Unit {
  let wake : Ref[(() -> Unit)?] = Ref(None)
  let release = fn() {
    match wake.val {
      Some(w) => {
        wake.val = None
        w()
      }
      None => ()
    }
  }
  self.reacts(covered, fn(on) {
    if on {
      if wake.val is None && target.alive() {
        wake.val = Some(target.tree.rest_begin(target.at, drop_holds=false, freeze_bindings=false))
      }
    } else {
      release()
    }
  })
  self.owns(release) |> ignore
}

///|
/// Declarative active-state resource lifecycle primitive: runs `enter` while `self` is active and calls its returned
/// `leave` closure once on rest or disposal (strict 1:1 pairing, including synchronous park/evict/dispose inside `enter`
/// and registration while already asleep).
/// `while_covered` defaults to `false`: data/resource subscriptions stay warm while briefly covered in a stack and
/// release only on deep park; pass `while_covered=true` for visibility-sensitive resources (screens, media, timers).
pub fn View::when_active(
  self : View,
  enter : () -> () -> Unit,
  while_covered? : Bool = false,
) -> View {
  guard self.alive() else { return self }
  let leave_ref : Ref[(() -> Unit)?] = Ref(None)
  let in_enter = Ref(false)
  let rested_during_enter = Ref(false)
  let hook_ref : Ref[NodeRestHook?] = Ref(None)
  let run_leave = fn() {
    if in_enter.val {
      rested_during_enter.val = true
      return
    }
    match leave_ref.val {
      Some(leave) => {
        leave_ref.val = None
        leave()
      }
      None => ()
    }
  }
  let run_enter = fn() {
    if in_enter.val {
      rested_during_enter.val = false
      return
    }
    in_enter.val = true
    rested_during_enter.val = false
    let leave = enter()
    in_enter.val = false
    let still_active = match hook_ref.val {
      Some(h) => h.active && !h.disposed
      None => false
    }
    if rested_during_enter.val || !still_active {
      rested_during_enter.val = false
      leave()
    } else {
      leave_ref.val = Some(leave)
    }
  }
  match self.on_rest_hook(run_leave, run_enter, while_covered) {
    Some((initially_asleep, hook, _)) => {
      hook_ref.val = Some(hook)
      if !initially_asleep {
        run_enter()
      }
    }
    None => ()
  }
  self
}

///|
/// `stop` kept as one it lets go of as it goes (View::owns), and what lets go of that keeping again: for what ends
/// before it does (a moment's work done or called off), nothing of it kept by it after.
pub fn View::owns_while(self : View, stop : () -> Unit) -> () -> Unit {
  guard self.live() is Some(n) else { return fn() {  } }
  let key = n.drop_next
  n.drop_next = n.drop_next + 1
  n.drops.push((key, stop))
  let tree = self.tree
  let at = self.at
  let gen = self.gen
  fn() {
    let m = tree.nodes[at]
    if m.gen == gen {
      match m.drops.search_by(fn(d) { d.0 == key }) {
        Some(i) => remove_prop(m.drops, i)
        None => ()
      }
    }
  }
}

///|
/// How many things it lets go of as it goes are kept now (View::owns, a moment's work said, a stretch of steps).
pub fn View::owned_count(self : View) -> Int {
  match self.live() {
    Some(n) => n.drops.length()
    None => 0
  }
}

///|
/// What a node let go of holds of its own (View::let_go's last step): what it draws and what it was given to read or
/// call, each set as Tree::made sets it; never what a count of the tree's goes by (those put back by View::let_go).
/// An array empty already left as it is (Tree::made's: each set anew, never changed in place).
fn Node::let_go_held(self : Node) -> Unit {
  let look = self.look
  look.words = ""
  look.words_drawn = None
  if look.runs.length() > 0 {
    look.runs = empty_runs
  }
  if look.runs_marks.length() > 0 {
    look.runs_marks = empty_runs_marks
  }
  if look.shapes.length() > 0 {
    look.shapes = empty_shapes
  }
  if look.lines.length() > 0 {
    look.lines = empty_lines
  }
  look.image = None
  look.picture = None
  look.glass = None
  look.adaptive_ink = false
  look.drawn_as = ""
  if self.shorter.length() > 0 {
    self.shorter = empty_strings
  }
  if self.takes_units.length() > 0 {
    self.takes_units = []
  }
  self.within_cell = None
  self.said_cell = None
  self.going = None
  self.come_said = None
  self.source = None
  self.lift = None
  self.share_flight = None
  self.in_flight = None
  self.content = None
  self.scroll_shown = None
  self.claims = None
  self.claims_from = None
  self.claims_for = None
  self.shows = None
  self.shows_room = None
  self.hold_only = None
  self.piece_cell = None
  self.scroll_off = None
  self.glyphs_fn = None
  self.moved_by = None
  self.moved_holds = None
  self.moved_ends = None
  self.fault_to = None
  self.come_off = run_gone
  self.come_wake = None
  self.before_let_go = None
  self.share_told = None
}

///|
/// Lets it go: what it holds first, then its scope stopped (what it was made with: its bindings, its effects, their
/// cleanups run), what goes with it run, its callback and measure dropped, its index free.
fn View::let_go(self : View) -> Unit {
  self.tree.let_go_at(self.at, self.gen)
}

///|
/// Handle-free subtree teardown for `View::let_go`: avoids allocating a `View` wrapper for every child during teardown.
fn Tree::let_go_at(self : Tree, at : Int, gen : Int) -> Unit {
  guard self.live_node_at(at, gen) is Some(n) else { return }
  let letting_len = self.letting.length()
  let in_subtree = letting_len > 0 &&
    (self.letting[letting_len - 1] == n.parent || self.letting.contains(n.parent))
  let pre = n.before_let_go
  n.before_let_go = None
  if !in_subtree {
    match pre {
      Some(f) => f()
      None => ()
    }
  }
  guard self.live_node_at(at, gen) is Some(_) else { return }
  // (on a flight's way, or one of an id: that flight over, its id counted no more, shared.mbt)
  self.share_let_go(at)
  guard self.live_node_at(at, gen) is Some(_) else { return }
  // (what the pointer is over let go of, it or one it holds: pointed at what holds it that takes the pointer there
  // instead, or no more where none does, View::pointed_in; what it is over then the host's to find again, as what takes
  // it changed)
  if !in_subtree && self.pointed_within_at(at) {
    self.pointed_to(self.pointed_fallback_above(at))
  }
  guard self.live_node_at(at, gen) is Some(_) else { return }
  // (the focus on it or any descendant: let go of before kids clear n.parent, what has it told once)
  if !in_subtree {
    self.focus_lost_in(at)
  }
  guard self.live_node_at(at, gen) is Some(n) else { return }
  // (mark dead and detach from its live parent before running any child/owner/drop callbacks: a callback such as a
  // closing menu's `gone` may synchronously tear down this node's parent and recycle that slot into an unrelated live
  // subtree, so `inputs_count`, `marked_up` and `order_taken_out` must run against the real parent first, and `n.live`
  // must already be false so no callback can re-enter `let_go` on this node)
  n.live = false
  let parent = n.parent
  self.inherit_ancestor_sleep(at, gen, parent)
  if !in_subtree {
    if parent >= 0 {
      match self.nodes[parent].kids.search(at) {
        Some(i) => self.nodes[parent].kids.remove(i) |> ignore
        None => ()
      }
      if n.inputs_in != 0 {
        self.inputs_count(parent, -n.inputs_in)
      }
      self.marked_up(parent, true, true, false, false, true)
    }
    self.order_taken_out(at, gen, parent)
    self.hits_bump()
  }
  n.parent = -1
  if self.rooming >= 0 {
    self.room_marks_invalidate()
  }
  n.inputs_own = false
  n.inputs_in = 0
  // (what it holds as this begins, each by its handle: one's going may take another out of it (View::lives_with, the
  // tip of a row held beside it in one layer), which is then let go already, its handle on nothing)
  if n.kids.length() == 1 {
    let kid_at = n.kids.unsafe_get(0)
    let kid_gen = self.nodes.unsafe_get(kid_at).gen
    n.kids.clear()
    self.letting.push(at)
    self.let_go_at(kid_at, kid_gen)
    self.letting.unsafe_pop() |> ignore
  } else if !n.kids.is_empty() {
    let base = let_go_kids_at.length()
    for k in n.kids {
      let_go_kids_at.push(k)
      let_go_kids_gen.push(self.nodes.unsafe_get(k).gen)
    }
    n.kids.clear()
    let end = let_go_kids_at.length()
    // (what it holds goes out of the order with it, its run whole: none of theirs taken out by itself)
    self.letting.push(at)
    for i = base; i < end; i = i + 1 {
      self.let_go_at(let_go_kids_at.unsafe_get(i), let_go_kids_gen.unsafe_get(i))
    }
    self.letting.unsafe_pop() |> ignore
    let_go_kids_at.truncate(base)
    let_go_kids_gen.truncate(base)
  }
  if n.on_back is Some(_) || n.on_back_step is Some(_) {
    match self.backs.search(at) {
      Some(i) => self.backs.remove(i) |> ignore
      None => ()
    }
  }
  if n.on_forward is Some(_) || n.on_forward_step is Some(_) {
    match self.forwards.search(at) {
      Some(i) => self.forwards.remove(i) |> ignore
      None => ()
    }
  }
  // (a modal layer let go: what it kept from taking input, wherever it is held, told anew, as its being said off does)
  if !self.modals.is_empty() {
    match self.modals.search(at) {
      Some(i) => {
        self.modals.remove(i) |> ignore
        self.modals_told()
      }
      None => ()
    }
  }
  match n.owner {
    Some(o) => {
      n.owner = None
      n.stop = None
      @signals.scope_stop(o)
    }
    None =>
      match n.stop {
        Some(stop) => {
          n.stop = None
          stop()
        }
        None => ()
      }
  }
  // (where it takes a finger let go of with it: what read it told at once, following what it read no more)
  n.takes = None
  if !n.takes_units.is_empty() || n.takes_ver is Some(_) {
    self.takes_off(n)
    n.takes_ver = None
  }
  // (each taken out before any is run: one may say another of it again, or let go of one)
  if n.props.length() == 1 {
    let stop = n.props.unsafe_get(0).1
    n.props.unsafe_set(0, prop_gone)
    n.props.clear()
    stop()
  } else if !n.props.is_empty() {
    let base = stop_scratch.length()
    for p in n.props {
      stop_scratch.push(p.1)
    }
    clear_props(n.props)
    let end = stop_scratch.length()
    for i = base; i < end; i = i + 1 {
      (stop_scratch.unsafe_get(i))()
    }
    truncate_runs(stop_scratch, base)
  }
  if n.drops.length() == 1 {
    let drop = n.drops.unsafe_get(0).1
    n.drops.unsafe_set(0, prop_gone)
    n.drops.clear()
    drop()
  } else if !n.drops.is_empty() {
    let base = stop_scratch.length()
    for d in n.drops {
      stop_scratch.push(d.1)
    }
    clear_props(n.drops)
    let end = stop_scratch.length()
    for i = base; i < end; i = i + 1 {
      (stop_scratch.unsafe_get(i))()
    }
    truncate_runs(stop_scratch, base)
  }
  // (a node let go is made another's (Tree's `free`): what these held let go of with it, not kept in their slots)
  if !n.leavings.is_empty() {
    clear_runs(n.leavings)
  }
  if !n.backs.is_empty() {
    clear_runs(n.backs)
  }
  n.leave_told = false
  n.on_press = None
  n.on_double_press = None
  n.on_step = None
  n.top_row = false
  n.moves_window = false
  n.on_menu = None
  self.buttons_clear_at(at)
  n.on_wheel = None
  n.on_key = None
  n.on_back = None
  n.on_back_step = None
  n.on_forward = None
  n.on_forward_step = None
  n.forward_when = None
  // (a back gesture it held: let go of with it, nothing more told it)
  match self.backing {
    Some((b, _)) if b.at == at && b.gen == gen => self.backing = None
    _ => ()
  }
  match self.forwarding {
    Some((f, _)) if f.at == at && f.gen == gen => self.forwarding = None
    _ => ()
  }
  if n.said is Some(_) || n.hosted || n.scroll_held >= 0 {
    self.kids_seek_invalidate()
  }
  n.said = None
  n.said_hidden = false
  if n.look.pivot.drawn() {
    self.drawn_pivots_add(-1)
    n.look.pivot = default_pivot
  }
  if n.behind {
    self.behind_set -= 1
  }
  if n.transitions_only {
    self.transitions_only_set -= 1
  }
  n.transitions_only = false
  n.behind = false
  if n.quiet_cycles {
    self.quiet_cycles_delta(-1)
    n.quiet_cycles = false
  }
  if n.default_press {
    self.defaults_set -= 1
  }
  n.default_press = false
  if n.bones != 0L {
    self.bones_set -= 1
  }
  n.bones = 0L
  n.bone_whole = false
  n.cut = false
  n.pressed_cell = None
  n.pointed_cell = None
  n.ground_read = 0
  n.ground_over_read = 0
  n.on_pointer_moved = None
  n.pointed_in_cell = None
  n.focusable = false
  n.focus_keys = 0
  n.focus_tab = true
  n.tab_by_stop = false
  n.input_cell = None
  n.cursor = None
  n.as_ground = false
  n.beside = None
  n.beside_last = None
  n.beside_slide = None
  n.beside_unplaced = false
  n.beside_point = None
  n.beside_piece = None
  n.focused_cell = None
  n.row_cell = None
  n.grow_said = false
  n.focus_shown_cell = None
  n.size_cell = None
  n.size_seen = false
  n.shows = None
  n.shows_across = false
  n.shows_room = None
  n.claims = None
  n.claims_from = None
  n.bounds_input = false
  n.tucked_under = None
  n.drawn_clear = None
  n.bar_near = 0.0
  n.bar_across = false
  n.points = false
  n.points_said = false
  n.bar_near_cell = None
  self.drag_ended_at(at)
  n.on_drag = None
  n.drags_whole = false
  n.drag_captures = false
  n.drag_said = n.drag_said + 1
  n.takes = None
  // (held: let go of with it, nothing more told it, nothing of it handed to what is made in its place)
  match self.held {
    Some(h) if h.at == at && h.gen == gen => self.held_to(None)
    _ => ()
  }
  n.flex.measure = None
  n.flex.room = false
  n.flex.children_cut(0)
  n.flex.holds_gone = false
  self.rest_scope_dispose(at, gen)
  self.press_shown_drop(at, gen)
  n.content = None
  self.draws_rev = self.draws_rev + 1
  self.draws_any_rev = self.draws_any_rev + 1
  if self.hosting == at {
    self.hosting = -1
  }
  // (what it holds of its own let go now, not when its index is next made: its words, runs, shapes, picture, the
  // signals and the functions it was given, and all they hold. Nothing reads them of an index let go (a handle on it
  // finds nothing), and Tree::made sets each again; what counts on how it was set (behind_set, bones_set…) put back
  // above)
  n.let_go_held()
  self.removed.push({ at, gen })
  self.free.push(at)
  self.work.let_go = self.work.let_go + 1
}

///|
/// Phase 1 of deferred EachKept / pick_kept eviction (called on already-parked roots and recursively their children):
/// post-order teardown of live subscriptions, `stop`/`props`/`drops` (`View::owns` and topic releases), and tree-level
/// counters, deferring heavy slot/flex/host cleanup to `Tree::drain_parked_garbage`.
fn View::retire_parked(self : View) -> Unit {
  self.tree.retire_parked_at(self.at, self.gen)
}

///|
fn Tree::retire_parked_at(self : Tree, at : Int, gen : Int) -> Unit {
  guard self.live_node_at(at, gen) is Some(_) else { return }
  self.share_let_go(at)
  guard self.live_node_at(at, gen) is Some(n) else { return }
  n.live = false
  let parent = n.parent
  self.inherit_ancestor_sleep(at, gen, parent)
  if parent >= 0 && self.nodes[parent].live {
    let p = self.nodes[parent]
    match p.kids.search(at) {
      Some(i) => p.kids.remove(i) |> ignore
      None => ()
    }
    if n.inputs_in != 0 {
      self.inputs_count(parent, -n.inputs_in)
    }
  }
  n.parent = -1
  if self.rooming >= 0 {
    self.room_marks_invalidate()
  }
  n.inputs_own = false
  n.inputs_in = 0
  if n.kids.length() == 1 {
    let kid_at = n.kids.unsafe_get(0)
    let kid_gen = self.nodes.unsafe_get(kid_at).gen
    n.kids.clear()
    self.retire_parked_at(kid_at, kid_gen)
  } else if !n.kids.is_empty() {
    let base = let_go_kids_at.length()
    for k in n.kids {
      let_go_kids_at.push(k)
      let_go_kids_gen.push(self.nodes.unsafe_get(k).gen)
    }
    n.kids.clear()
    let end = let_go_kids_at.length()
    for i = base; i < end; i = i + 1 {
      self.retire_parked_at(let_go_kids_at.unsafe_get(i), let_go_kids_gen.unsafe_get(i))
    }
    let_go_kids_at.truncate(base)
    let_go_kids_gen.truncate(base)
  }
  if n.on_back is Some(_) || n.on_back_step is Some(_) {
    match self.backs.search(at) {
      Some(i) => self.backs.remove(i) |> ignore
      None => ()
    }
  }
  if n.on_forward is Some(_) || n.on_forward_step is Some(_) {
    match self.forwards.search(at) {
      Some(i) => self.forwards.remove(i) |> ignore
      None => ()
    }
  }
  if !self.modals.is_empty() {
    match self.modals.search(at) {
      Some(i) => {
        self.modals.remove(i) |> ignore
        self.modals_told()
      }
      None => ()
    }
  }
  match n.owner {
    Some(o) => {
      n.owner = None
      n.stop = None
      @signals.scope_stop(o)
    }
    None =>
      match n.stop {
        Some(stop) => {
          n.stop = None
          stop()
        }
        None => ()
      }
  }
  n.takes = None
  if !n.takes_units.is_empty() || n.takes_ver is Some(_) {
    self.takes_off(n)
    n.takes_ver = None
  }
  if n.props.length() == 1 {
    let stop = n.props.unsafe_get(0).1
    n.props.unsafe_set(0, prop_gone)
    n.props.clear()
    stop()
  } else if !n.props.is_empty() {
    let base = stop_scratch.length()
    for p in n.props {
      stop_scratch.push(p.1)
    }
    clear_props(n.props)
    let end = stop_scratch.length()
    for i = base; i < end; i = i + 1 {
      (stop_scratch.unsafe_get(i))()
    }
    truncate_runs(stop_scratch, base)
  }
  if n.drops.length() == 1 {
    let drop = n.drops.unsafe_get(0).1
    n.drops.unsafe_set(0, prop_gone)
    n.drops.clear()
    drop()
  } else if !n.drops.is_empty() {
    let base = stop_scratch.length()
    for d in n.drops {
      stop_scratch.push(d.1)
    }
    clear_props(n.drops)
    let end = stop_scratch.length()
    for i = base; i < end; i = i + 1 {
      (stop_scratch.unsafe_get(i))()
    }
    truncate_runs(stop_scratch, base)
  }
  match self.backing {
    Some((b, _)) if b.at == at && b.gen == gen => self.backing = None
    _ => ()
  }
  match self.forwarding {
    Some((f, _)) if f.at == at && f.gen == gen => self.forwarding = None
    _ => ()
  }
  if n.said is Some(_) || n.hosted || n.scroll_held >= 0 {
    self.kids_seek_invalidate()
  }
  if n.look.pivot.drawn() {
    self.drawn_pivots_add(-1)
    n.look.pivot = default_pivot
  }
  if n.behind {
    self.behind_set -= 1
  }
  if n.transitions_only {
    self.transitions_only_set -= 1
  }
  n.transitions_only = false
  n.behind = false
  if n.quiet_cycles {
    self.quiet_cycles_delta(-1)
    n.quiet_cycles = false
  }
  if n.default_press {
    self.defaults_set -= 1
  }
  n.default_press = false
  if n.bones != 0L {
    self.bones_set -= 1
  }
  n.bones = 0L
  self.drag_ended_at(at)
  match self.held {
    Some(h) if h.at == at && h.gen == gen => self.held_to(None)
    _ => ()
  }
  if self.hosting == at {
    self.hosting = -1
  }
  self.rest_scope_dispose(at, gen)
  self.press_shown_drop(at, gen)
  self.parked_garbage.push((at, gen))
}

///|
/// It lays out alone: as big as what holds it says it is (its height said, its width what it is given), whatever it
/// holds, so what changes under it (a row of a list made as it comes to show) is laid out again from it, nothing above
/// it, as Flutter's relayout boundary. Only while it was last laid out given both, else with what holds it.
pub fn View::lays_out_alone(self : View) -> View {
  guard self.live() is Some(n) else { return self }
  if !n.alone {
    n.alone = true
    self.tree.layout_marks_invalidate()
  }
  self
}

///|
/// A node holding what comes and goes (show, pick, each), with no box of its own, made at `loc` (where the
/// structure was asked for).
fn View::slot(self : View, loc : SourceLoc) -> View {
  guard self.live() is Some(n) else { return self.tree.none() }
  let v = self.tree.made(self.at, words_as_said=n.words_as_said, loc~)
  self.tree.nodes[v.at].slot = true
  self.tree.soft_min_applied(v.at)
  n.kids.push(v.at)
  self.tree.order_marked_in(self.at)
  if self.at == 0 {
    self.tree.top_last()
  }
  v
}

///|
/// The boxes node `at` lays out as its own, in order: its own, or a slot's, those of what it holds.
fn Tree::boxes(self : Tree, at : Int, into : Array[@flex.Node]) -> Unit {
  self.work.boxes_walked += 1
  let n = self.nodes[at]
  if n.slot {
    for k in n.kids {
      self.boxes(k, into)
    }
  } else {
    into.push(n.flex)
  }
}

///|
/// Node `child` made last in what it holds: its box follows its holder's when each slot between is the last of what
/// holds it (a list's rows made one after another), put after them; else all are put again in order (boxes_again).
fn View::box_appended(self : View, child : Int) -> Unit {
  // (telling the host of a new box of the root's can make another of the root's at once, before this one is put)
  if self.at == 0 {
    self.boxes_again()
    self.tree.modals_told(within=child)
    return
  }
  let mut at = self.at
  while self.tree.nodes[at].slot && self.tree.nodes[at].parent >= 0 {
    let parent = self.tree.nodes[at].parent
    let siblings = self.tree.nodes[parent].kids
    if parent == 0 || siblings.length() == 0 || siblings[siblings.length() - 1] != at {
      // (its box put in where it goes among its holder's, not all of them put again: Tree::box_put_in)
      if !self.tree.box_put_in(child) {
        self.boxes_again()
      }
      let holder = self.tree.box_holder(child)
      if holder >= 0 {
        self.tree.soft_min_applied(holder)
        self.tree.structure_row_sync(holder)
      }
      // (whether it takes input told it alone: the others' is what holds each and the modal layers, none of them changed)
      self.tree.modals_told(within=child)
      return
    }
    at = parent
  }
  // (one due to be put again in order (Tree::holding_boxes) is put whole as that ends: what is pushed now is redone)
  self.tree.nodes[at].flex.add(self.tree.nodes[child].flex)
  self.tree.soft_min_applied(at)
  self.tree.structure_row_sync(at)
  // (what it holds changed, not what it asks of what holds it: where it lays out alone, laid out again from it, as
  // boxes_put does)
  self.tree.layout_marked_at(at, within=true)
  self.tree.order_put_in(child, at)
  self.tree.modals_told(within=child)
}

///|
/// What it holds changed (made, let go, moved): the boxes of the node that lays them out (itself, or the first not a
/// slot holding it) put again in order, it marked to be laid out, the order to be made again.
fn View::boxes_again(self : View) -> Unit {
  let mut at = self.at
  while self.tree.nodes[at].slot && self.tree.nodes[at].parent >= 0 {
    at = self.tree.nodes[at].parent
  }
  if self.tree.boxes_held > 0 {
    // (a change making many at once, each_inner's: put again once as it ends, not once for each, n² for n rows)
    let n = self.tree.nodes[at]
    if !n.boxes_due {
      n.boxes_due = true
      self.tree.boxes_held_at.push(at)
    }
    return
  }
  self.tree.boxes_put(at)
}

///|
/// The boxes of node `at` (a holder, not a slot) put again in order, it marked to be laid out, the order to be made
/// again.
fn Tree::boxes_put(self : Tree, at : Int) -> Unit {
  let n = self.nodes[at]
  let all : Array[@flex.Node] = []
  for k in n.kids {
    self.boxes(k, all)
  }
  n.flex.children_cut(0)
  n.flex.holds_gone = false
  for b in all {
    n.flex.add(b)
  }
  self.soft_min_applied(at)
  self.structure_row_sync(at)
  self.layout_marked_at(at, within=true)
  self.order_marked_in(at)
  // (what is drawn over what, among what holds it, changed. The root's: its children are the window's layers, and one
  // come, gone or moved among them changes which modal layer is over what (Tree::pressless_at's allows_at), so all
  // that may take input is told again, as ever. Any other's: whether each it holds takes input is what holds it and the
  // modal layers say, none of which a child come, gone or moved among the others changes: one come is told by what made
  // it (View::box_appended, take_in), one leaving by View::leave, one let go needs none; not all it holds told again)
  if at == 0 {
    self.modals_told(within=0)
  } else {
    self.modals_marked()
  }
}

///|
/// `change` made with what it makes or moves (View::box, drop, each's order) put in its holders' boxes once, as it
/// ends, not as each is made: n rows made into a list's slot, each walking all the rows before it, were n² (a list of
/// thousands made at once, as a page comes, seconds in the press that opened it).
fn Tree::holding_boxes(self : Tree, change : () -> Unit) -> Unit {
  self.boxes_held = self.boxes_held + 1
  change()
  self.boxes_held = self.boxes_held - 1
  if self.boxes_held == 0 {
    self.boxes_one_by_one = 0
    self.boxes_flushed()
  }
}

///|
/// The holders due to be put again in order (Tree::holding_boxes) put, as the change ends or a frame is laid out in
/// it (a host drawing a frame at once as it is told there is one to draw).
fn Tree::boxes_flushed(self : Tree) -> Unit {
  let mut i = 0
  while i < self.boxes_held_at.length() {
    let at = self.boxes_held_at[i]
    i = i + 1
    let n = self.nodes[at]
    n.boxes_due = false
    if n.live {
      self.boxes_put(at)
    }
  }
  self.boxes_held_at.clear()
}

///|
/// The last box node `at` lays out among its holder's (its own; a slot's, the last of what it holds that lays one
/// out): none where it lays out none (an empty slot).
fn Tree::last_box(self : Tree, at : Int) -> @flex.Node? {
  let n = self.nodes[at]
  if !n.slot {
    return Some(n.flex)
  }
  let mut i = n.kids.length() - 1
  while i >= 0 {
    match self.last_box(n.kids[i]) {
      Some(b) => return Some(b)
      None => ()
    }
    i = i - 1
  }
  None
}

///|
/// The box laid out just before node `at`'s among the boxes of the node that lays it out (the first not a slot holding
/// it): the last box of what comes before it in its slots, as far up as that holder; none where it is the first.
fn Tree::box_before(self : Tree, at : Int) -> @flex.Node? {
  let mut c = at
  while true {
    let p = self.nodes[c].parent
    guard p >= 0 else { return None }
    let kids = self.nodes[p].kids
    let mut j = match kids.search(c) {
      Some(i) => i - 1
      None => return None
    }
    while j >= 0 {
      match self.last_box(kids[j]) {
        Some(b) => return Some(b)
        None => ()
      }
      j = j - 1
    }
    if !self.nodes[p].slot {
      return None
    }
    c = p
  }
  None
}

///|
/// The node that lays out node `at`'s box: the first not a slot holding it; none where none does.
fn Tree::box_holder(self : Tree, at : Int) -> Int {
  let mut h = self.nodes[at].parent
  while h >= 0 && self.nodes[h].slot {
    h = self.nodes[h].parent
  }
  h
}

///|
/// Whether one more box may be put in or taken out by itself in the change being made: any outside a change that
/// makes many (Tree::holding_boxes); in one, a few, then all of its holders put again whole once as it ends.
fn Tree::box_one_more(self : Tree) -> Bool {
  if self.boxes_held == 0 {
    return true
  }
  if self.boxes_one_by_one >= boxes_one_by_one_most {
    return false
  }
  self.boxes_one_by_one = self.boxes_one_by_one + 1
  true
}

///|
/// Node `at`'s box (it no slot, just held) put in among its holder's where it goes, not all of them put again; its
/// holder marked to be laid out, the order to be made again there. Whether it was: not where its holder is due to be
/// put again whole anyway, nor where the box before it is not among its holder's (all put again then).
fn Tree::box_put_in(self : Tree, at : Int) -> Bool {
  let n = self.nodes[at]
  guard !n.slot && n.parent >= 0 else { return false }
  let h = self.box_holder(at)
  guard h > 0 && !self.nodes[h].boxes_due else { return false }
  let children = self.nodes[h].flex.children
  let pos = match self.box_before(at) {
    None => 0
    Some(b) =>
      match children.search_by(fn(c) { physical_equal(c, b) }) {
        Some(i) => i + 1
        None => return false
      }
  }
  guard self.box_one_more() else { return false }
  children.insert(pos, n.flex)
  if n.flex.style.gone_empty {
    self.nodes[h].flex.holds_gone = true
  }
  self.layout_marked_at(h, within=true)
  self.order_put_in(at, h)
  true
}

///|
/// Box `b` (of a node no slot that its holder `h` laid out) taken out of `h`'s, not all of them put again; `h` marked to
/// be laid out, the order to be made again there. Whether it was: not where `h` is due to be put again whole anyway or
/// does not hold it.
fn Tree::box_taken_out(self : Tree, h : Int, b : @flex.Node) -> Bool {
  guard h > 0 && h < self.nodes.length() && self.nodes[h].live && !self.nodes[h].boxes_due else { return false }
  let children = self.nodes[h].flex.children
  let i = match children.search_by(fn(c) { physical_equal(c, b) }) {
    Some(i) => i
    None => return false
  }
  guard self.box_one_more() else { return false }
  self.nodes[h].flex.child_taken_out(i)
  self.layout_marked_at(h, within=true)
  self.modals_marked()
  true
}

///|
/// How many boxes a change that makes many (Tree::holding_boxes) puts in or takes out one at a time before its holders
/// are put again whole as it ends instead (each one a search of what its holder lays out). Why 8: one at a time is a
/// search of the holder's boxes each, putting all again one walk of them; a change of a list's own (a row come, gone,
/// a message or two) is one to a few, well under it, and a page made with its rows is tens to thousands, over it at
/// once, put whole once. Not measured to the row: past a few, the searches add up to the walk they save.
let boxes_one_by_one_most : Int = 8

///|
/// Node `v` let go and taken out of what it holds.
fn View::drop(self : View, v : View) -> Unit {
  // (one of an id in it, in a change: kept till the change is committed whole, flying from there or let go of then)
  if self.tree.departs(self, v) {
    return
  }
  // (its box, as it laid one out: taken out of its holder's by itself below, not all of them put again)
  let own = match v.live() {
    Some(m) if !m.slot => Some(m.flex)
    _ => None
  }
  v.let_go()
  guard self.live() is Some(n) else { return }
  match n.kids.search(v.at) {
    Some(i) => n.kids.remove(i) |> ignore
    None => ()
  }
  let h = if n.slot { self.tree.box_holder(self.at) } else { self.at }
  match own {
    Some(b) if self.tree.box_taken_out(h, b) => ()
    _ => self.boxes_again()
  }
}

///|
/// Node `v` (one this holds) taken out of it, not let go: held by nothing, so not laid out, placed, drawn or pressed,
/// to be held again by another (View::take_in) or let go (a list's block kept to be made another's:
/// View::scrolls_window's `reused`). What the hand or the focus had in it lets go, as it would were it let go. What it
/// and what it holds bind is at rest (@signals.rest): what is held while it is read (a core's topic) held for none of
/// them, and nothing of it worked out again meanwhile; what this gives wakes it as it is held again, each binding that
/// let go of what it read, or whose reads changed meanwhile, worked out anew.
fn View::park(self : View, v : View, rest? : Bool = true) -> () -> Unit {
  guard self.live() is Some(_) && v.live() is Some(m) && m.parent == self.at else { return fn() {  } }
  let wake = if rest { self.tree.rest_begin(v.at, drop_holds=true) } else { fn() {  } }
  // (laid out nowhere while held by nothing: no size told, as one just made, till it is laid out where it is held next;
  // so what reads it there reads that one, not the one it had here)
  match m.size_cell {
    Some(c) => c.set(None)
    None => ()
  }
  if self.tree.pointed_within_at(v.at) {
    self.tree.pointed_to(self.tree.pointed_fallback_above(v.at))
  }
  self.tree.hold_lost_in(v.at)
  self.tree.focus_lost_in(v.at)
  self.tree.back_lost_in(v.at)
  self.tree.forward_lost_in(v.at)
  // (re-verify parent link after signals above: a reaction may have already detached or let go of `v` or `self`)
  guard self.live() is Some(n) && v.live() is Some(m) && m.parent == self.at else {
    answering(fn() { wake() })
    return fn() {  }
  }
  match n.kids.search(v.at) {
    Some(i) => n.kids.remove(i) |> ignore
    None => ()
  }
  // (what takes a point in it held by what held it no more)
  if m.inputs_in != 0 {
    self.tree.inputs_count(self.at, -m.inputs_in)
  }
  if self.tree.walk_from >= 0 {
    if m.unwalked_from < 0 || self.tree.walk_from < m.unwalked_from {
      m.unwalked_from = self.tree.walk_from
    }
  }
  for a in self.tree.alone_laid {
    let mut k = a.0
    if k >= 0 && k < self.tree.nodes.length() && self.tree.nodes[k].live {
      while k >= 0 && k != v.at {
        k = self.tree.nodes[k].parent
      }
      if k == v.at {
        if m.unwalked_from < 0 || a.1 < m.unwalked_from {
          m.unwalked_from = a.1
        }
        let mut j = self.tree.nodes[a.0].parent
        while j >= 0 && j != v.at {
          let jn = self.tree.nodes[j]
          if !jn.slot {
            jn.flex.dirty = true
          }
          j = jn.parent
        }
      }
    }
  }
  m.parent = -1
  self.tree.reparent_invalidate()
  self.tree.marked_up(self.at, true, true, false, false, true)
  self.tree.order_marked_in(self.at)
  self.tree.said_marked(self.at, holds=true)
  let h = if n.slot { self.tree.box_holder(self.at) } else { self.at }
  let own = if !m.slot { Some(m.flex) } else { None }
  match own {
    Some(b) if self.tree.box_taken_out(h, b) => ()
    _ => self.boxes_again()
  }
  self.tree.modals_told(within=v.at)
  // (woken, what changed meanwhile told as an answer: at once, answering.mbt)
  fn() { answering(fn() { wake() }) }
}

///|
/// What this and what it holds bind at rest (@signals.rest), left where it is: nothing of it worked out again, what is
/// held while it is read held for none of it; what this gives wakes it, each binding that let go of what it read, or
/// whose reads changed meanwhile, worked out anew. For what is out of sight and kept to be another's (a list's block
/// put by: View::scrolls_window's `reused`).
fn View::rests(self : View) -> () -> Unit {
  guard self.alive() else { return fn() {  } }
  let wake = self.tree.rest_begin(self.at, drop_holds=true)
  // (woken, what changed meanwhile told as an answer: at once, answering.mbt)
  fn() { answering(fn() { wake() }) }
}

///|
/// Begin a sleep scope (`covered` when `drop_holds=false`, `deep` when `drop_holds=true`) on subtree `at`.
/// Single-pass DFS order:
/// 1. Pre-order freeze of `at`'s reactive bindings via `@signals.rest(o, drop_holds~)` (preserving earlier wake
///    closures across `covered -> deep` upgrades).
/// 2. For `deep` sleep, propagate outer `deep` into any nested parking pools (`EachKept`) registered on `at`.
/// 3. Recurse into `at`'s children (each child freezes its bindings, propagates its nested pools, and rests its hooks).
/// 4. Post-order invocation of `at`'s `rest_hooks` in LIFO order (descendants before ancestors, nested pools before outer).
/// Returns a one-shot release closure that reverses this sleep reason and wakes the subtree in pre-order (ancestors
/// before descendants, FIFO on the same node) once the last blocking reason clears.
fn Tree::rest_begin(
  self : Tree,
  at : Int,
  drop_holds? : Bool = true,
  freeze_bindings? : Bool = true,
) -> () -> Unit {
  guard at >= 0 && at < self.nodes.length() && self.nodes[at].live else { return fn() {  } }
  let book = self.rest_book()
  let n = self.nodes[at]
  let node_gen = n.gen
  let scope = match book.roots.get(at) {
    Some(s) if s.gen == node_gen && !s.disposed => {
      if drop_holds {
        s.deep = s.deep + 1
      } else {
        s.covered = s.covered + 1
      }
      if freeze_bindings {
        s.frozen = s.frozen + 1
      }
      s
    }
    _ => {
      book.sleep_gen = book.sleep_gen + 1
      let s : SleepScope = {
        gen: node_gen,
        covered: if drop_holds { 0 } else { 1 },
        deep: if drop_holds { 1 } else { 0 },
        frozen: if freeze_bindings { 1 } else { 0 },
        sleep_gen: book.sleep_gen,
        disposed: false,
      }
      book.roots[at] = s
      rest_bit_set(book.root_bits, at)
      s
    }
  }
  book.epoch = book.epoch + 1
  book.roots_added_ver = book.roots_added_ver + 1
  let my_gen = scope.sleep_gen
  let nested_releases : Array[() -> Unit] = []
  let touched : Array[(Int, Int)] = []
  let has_inner_root = Ref(false)
  let (parent_covered, parent_deep) = self.effective_sleep(n.parent)
  self.rest_subtree_dfs(
    book,
    at,
    true,
    drop_holds,
    freeze_bindings,
    parent_covered,
    parent_deep,
    nested_releases,
    touched,
    has_inner_root,
  )
  let reg_ver = book.asleep_reg_ver
  let roots_ver = book.roots_added_ver
  let inner_root = has_inner_root.val
  let done = Ref(false)
  fn() {
    if done.val {
      return
    }
    done.val = true
    self.rest_end(
      at,
      node_gen,
      my_gen,
      drop_holds,
      freeze_bindings,
      nested_releases,
      touched,
      reg_ver,
      roots_ver,
      inner_root,
    )
  }
}

///|
fn Tree::rest_subtree_dfs(
  self : Tree,
  book : RestBook,
  at : Int,
  is_root : Bool,
  drop_holds : Bool,
  freeze_bindings : Bool,
  parent_covered : Bool,
  parent_deep : Bool,
  nested_releases : Array[() -> Unit],
  touched : Array[(Int, Int)],
  has_inner_root : Ref[Bool],
) -> Unit {
  guard at >= 0 && at < self.nodes.length() && self.nodes[at].live else { return }
  let n = self.nodes[at]
  let node_gen = n.gen
  let mut has_covered = parent_covered
  let mut has_deep = parent_deep
  if rest_bit_has(book.root_bits, at) {
    match book.roots.get(at) {
      Some(s) if s.gen == node_gen && !s.disposed => {
        if !is_root {
          has_inner_root.val = true
        }
        if s.covered > 0 {
          has_covered = true
        }
        if s.deep > 0 {
          has_deep = true
        }
      }
      _ => ()
    }
  }
  let has_hook = rest_bit_has(book.hook_bits, at)
  let mut node_touched = has_hook || rest_bit_has(book.sig_bits, at)
  // 1. Pre-order freeze of reactive bindings on `at` (skipped for visible `covered` panes with `freeze_bindings=false`).
  if freeze_bindings {
    match n.owner {
      Some(o) =>
        match @signals.rest_opt(o, drop_holds~) {
          Some(w) => {
            node_touched = true
            match book.signal_wakes.get(at) {
              Some((g, ws)) if g == node_gen => ws.push(w)
              _ => {
                book.signal_wakes[at] = (node_gen, [w])
                rest_bit_set(book.sig_bits, at)
              }
            }
          }
          None => ()
        }
      None => ()
    }
  }
  if node_touched {
    touched.push((at, node_gen))
  }
  let mut epoch = book.epoch
  // 2. For `deep` sleep, propagate into nested parking pools registered on `at` before `at`'s own hooks rest.
  if drop_holds && rest_bit_has(book.pool_bits, at) {
    match book.nested_pools.get(at) {
      Some(list) if list.length() > 0 && list[0].1 == node_gen => {
        let mut pi = 0
        while pi < list.length() {
          let entry = list[pi]
          if entry.1 == node_gen {
            nested_releases.push((entry.2)())
            guard at < self.nodes.length() && self.nodes[at].live && self.nodes[at].gen == node_gen else { return }
            if book.epoch != epoch {
              let (c, d) = self.effective_sleep(at)
              has_covered = c
              has_deep = d
              epoch = book.epoch
            }
          }
          if pi < list.length() && list[pi].0 == entry.0 {
            pi = pi + 1
          }
        }
      }
      _ => ()
    }
  }
  // 3. Recurse into children (index loop, zero `kids.copy()`).
  let mut i = 0
  while i < self.nodes[at].kids.length() {
    let k = self.nodes[at].kids[i]
    if k >= 0 && k < self.nodes.length() && self.nodes[k].live && self.nodes[k].parent == at {
      self.rest_subtree_dfs(
        book,
        k,
        false,
        drop_holds,
        freeze_bindings,
        has_covered,
        has_deep,
        nested_releases,
        touched,
        has_inner_root,
      )
      guard at < self.nodes.length() && self.nodes[at].live && self.nodes[at].gen == node_gen else { return }
      if book.epoch != epoch {
        let (c, d) = self.effective_sleep(at)
        has_covered = c
        has_deep = d
        epoch = book.epoch
      }
    }
    if i < self.nodes[at].kids.length() && self.nodes[at].kids[i] == k {
      i = i + 1
    }
  }
  guard at < self.nodes.length() && self.nodes[at].live && self.nodes[at].gen == node_gen else { return }
  // 4. Post-order rest of `rest_hooks` on `at` in LIFO order.
  if has_hook || rest_bit_has(book.hook_bits, at) {
    match book.hooks.get(at) {
      Some((g, list)) if g == node_gen && list.length() > 0 => {
        let mut idx = list.length() - 1
        while idx >= 0 {
          if idx < list.length() {
            let h = list[idx]
            if !h.disposed && h.active && hook_should_rest(h, has_covered, has_deep) {
              h.active = false
              (h.rest)()
              if book.epoch != epoch {
                guard at < self.nodes.length() && self.nodes[at].live && self.nodes[at].gen == node_gen else { return }
                let (c, d) = self.effective_sleep(at)
                has_covered = c
                has_deep = d
                epoch = book.epoch
              }
            }
          }
          idx = idx - 1
        }
      }
      _ => ()
    }
  }
}

///|
fn Tree::rest_end(
  self : Tree,
  at : Int,
  node_gen : Int,
  my_gen : Int,
  drop_holds : Bool,
  freeze_bindings : Bool,
  nested_releases : Array[() -> Unit],
  touched : Array[(Int, Int)],
  reg_ver : Int,
  roots_ver : Int,
  has_inner_root : Bool,
) -> Unit {
  guard self.rest_book_opt() is Some(book) else { return }
  guard book.roots.get(at) is Some(scope) &&
    scope.gen == node_gen &&
    scope.sleep_gen == my_gen &&
    !scope.disposed else {
    return
  }
  if drop_holds {
    if scope.deep > 0 {
      scope.deep = scope.deep - 1
    }
  } else if scope.covered > 0 {
    scope.covered = scope.covered - 1
  }
  if freeze_bindings && scope.frozen > 0 {
    scope.frozen = scope.frozen - 1
  }
  if scope.covered <= 0 && scope.deep <= 0 {
    scope.covered = 0
    scope.deep = 0
    scope.frozen = 0
    book.sleep_gen = book.sleep_gen + 1
    scope.sleep_gen = book.sleep_gen
    book.roots.remove(at)
    rest_bit_clear(book.root_bits, at)
  }
  book.epoch = book.epoch + 1
  if at < self.nodes.length() && self.nodes[at].live && self.nodes[at].gen == node_gen {
    let (parent_covered, parent_deep) = self.effective_sleep(self.nodes[at].parent)
    if !parent_covered &&
      !parent_deep &&
      !rest_bit_has(book.root_bits, at) &&
      !has_inner_root &&
      book.roots_added_ver == roots_ver &&
      book.asleep_reg_ver == reg_ver {
      // Subtree-local fast path: works even when unrelated sibling subtrees or `rests()` blocks are parked elsewhere!
      let mut epoch = book.epoch
      for entry in touched {
        let (nat, ngen) = entry
        if nat < self.nodes.length() && self.nodes[nat].live && self.nodes[nat].gen == ngen {
          let mut hc = false
          let mut hd = false
          if book.epoch != epoch {
            let (c, d) = self.effective_sleep(nat)
            hc = c
            hd = d
            epoch = book.epoch
            if hd {
              continue
            }
          }
          if rest_bit_has(book.hook_bits, nat) {
            match book.hooks.get(nat) {
              Some((g, list)) if g == ngen && list.length() > 0 => {
                let mut idx = 0
                while idx < list.length() {
                  let h = list[idx]
                  if !h.disposed && !h.active {
                    if book.epoch != epoch {
                      let (c, d) = self.effective_sleep(nat)
                      hc = c
                      hd = d
                      epoch = book.epoch
                      if hd {
                        break
                      }
                    }
                    if !hook_should_rest(h, hc, hd) {
                      h.active = true
                      (h.wake)()
                      if !(nat < self.nodes.length() && self.nodes[nat].live && self.nodes[nat].gen == ngen) {
                        break
                      }
                      if book.epoch != epoch {
                        let (c, d) = self.effective_sleep(nat)
                        hc = c
                        hd = d
                        epoch = book.epoch
                        if hd {
                          break
                        }
                      }
                    }
                  }
                  if idx < list.length() && physical_equal(list[idx], h) {
                    idx = idx + 1
                  }
                }
              }
              _ => ()
            }
          }
          if nat < self.nodes.length() && self.nodes[nat].live && self.nodes[nat].gen == ngen {
            if book.epoch != epoch {
              let (c, d) = self.effective_sleep(nat)
              hc = c
              hd = d
              epoch = book.epoch
            }
            if rest_bit_has(book.sig_bits, nat) && !self.effective_frozen(nat) {
              match book.signal_wakes.get(nat) {
                Some((g, ws)) if g == ngen => {
                  book.signal_wakes.remove(nat)
                  rest_bit_clear(book.sig_bits, nat)
                  for w in ws {
                    w()
                  }
                  ws.clear()
                }
                _ => ()
              }
            }
          }
        }
      }
    } else {
      self.wake_subtree_preorder(book, at, parent_covered, parent_deep)
    }
  }
  for rel in nested_releases {
    rel()
  }
}

///|
fn Tree::wake_subtree_preorder(self : Tree, book : RestBook, at : Int, parent_covered : Bool, parent_deep : Bool) -> Unit {
  guard at >= 0 && at < self.nodes.length() && self.nodes[at].live else { return }
  let n = self.nodes[at]
  let node_gen = n.gen
  let mut has_covered = parent_covered
  let mut has_deep = parent_deep
  if rest_bit_has(book.root_bits, at) {
    match book.roots.get(at) {
      Some(s) if s.gen == node_gen && !s.disposed => {
        if s.covered > 0 {
          has_covered = true
        }
        if s.deep > 0 {
          has_deep = true
        }
      }
      _ => ()
    }
  }
  // If any deep sleep reason still blocks this subtree, neither hooks nor bindings can wake.
  if has_deep {
    return
  }
  let mut epoch = book.epoch
  // 1. Wake eligible `rest_hooks` on this node in FIFO order (ancestors & earliest-registered Source owners first).
  if rest_bit_has(book.hook_bits, at) {
    match book.hooks.get(at) {
      Some((g, list)) if g == node_gen && list.length() > 0 => {
        let mut idx = 0
        while idx < list.length() {
          let h = list[idx]
          if !h.disposed && !h.active {
            if book.epoch != epoch {
              let (c, d) = self.effective_sleep(at)
              has_covered = c
              has_deep = d
              epoch = book.epoch
              if has_deep {
                return
              }
            }
            if !hook_should_rest(h, has_covered, has_deep) {
              h.active = true
              (h.wake)()
              guard at < self.nodes.length() && self.nodes[at].live && self.nodes[at].gen == node_gen else { return }
              if book.epoch != epoch {
                let (c, d) = self.effective_sleep(at)
                has_covered = c
                has_deep = d
                epoch = book.epoch
                if has_deep {
                  return
                }
              }
            }
          }
          if idx < list.length() && physical_equal(list[idx], h) {
            idx = idx + 1
          }
        }
      }
      _ => ()
    }
  }
  guard at < self.nodes.length() && self.nodes[at].live && self.nodes[at].gen == node_gen else { return }
  if book.epoch != epoch {
    let (c, d) = self.effective_sleep(at)
    has_covered = c
    has_deep = d
    epoch = book.epoch
    if has_deep {
      return
    }
  }
  // 2. Wake reactive bindings on this node once no active scope freezes bindings on it.
  if rest_bit_has(book.sig_bits, at) && !self.effective_frozen(at) {
    match book.signal_wakes.get(at) {
      Some((g, ws)) if g == node_gen => {
        book.signal_wakes.remove(at)
        rest_bit_clear(book.sig_bits, at)
        for w in ws {
          w()
        }
        ws.clear()
      }
      _ => ()
    }
  }
  guard at < self.nodes.length() && self.nodes[at].live && self.nodes[at].gen == node_gen else { return }
  if book.epoch != epoch {
    let (c, d) = self.effective_sleep(at)
    has_covered = c
    has_deep = d
    epoch = book.epoch
    if has_deep {
      return
    }
  }
  // 3. Recurse to children in pre-order (index loop, zero `kids.copy()`).
  let mut i = 0
  while i < self.nodes[at].kids.length() {
    let k = self.nodes[at].kids[i]
    if k >= 0 && k < self.nodes.length() && self.nodes[k].live && self.nodes[k].parent == at {
      if book.epoch != epoch {
        let (c, d) = self.effective_sleep(at)
        has_covered = c
        has_deep = d
        epoch = book.epoch
        if has_deep {
          return
        }
      }
      self.wake_subtree_preorder(book, k, has_covered, has_deep)
      guard at < self.nodes.length() && self.nodes[at].live && self.nodes[at].gen == node_gen else { return }
    }
    if i < self.nodes[at].kids.length() && self.nodes[at].kids[i] == k {
      i = i + 1
    }
  }
}

///|
/// Node `v`, held by nothing (View::park), held by this, after what it holds already: laid out, placed and drawn again
/// in its place there.
fn View::take_in(self : View, v : View) -> Unit {
  guard self.live() is Some(n) && v.live() is Some(m) && m.parent < 0 else { return }
  m.parent = self.at
  self.tree.reparent_invalidate()
  n.kids.push(v.at)
  if m.inputs_in != 0 {
    self.tree.inputs_count(self.at, m.inputs_in)
  }
  self.box_appended(v.at)
  if m.size_cell is Some(_) {
    self.tree.sizes_due = true
  }
  self.tree.layout_marked_at(v.at)
  self.tree.place_marked_at(v.at)
  self.tree.touched(v.at, kids=true)
  self.tree.said_marked(self.at, holds=true)
  self.tree.modals_told(within=v.at)
}

///|
/// `then`'s node while `when` holds, made as it comes to and let go as it stops (what it made with it too: its scope).
/// `leave`: it leaves over that long first (View::leave), and no shorter than a move it holds that holds its leaving
/// is (View::moved_by's `holds_leaving`): its end what that move says it is, at the size it is laid out. Down a column
/// it makes its way in and closes it as it goes (View::comes, View::goes), but as it is made with what holds it, or
/// `at_once`, or where it is said to go over a time (`leave`: its coming and going its own; but under a page's list, where
/// what goes and comes goes as a key does, `leave` or not: pick_leave.mbt's head); along a
/// row the same across where `along_row` is said (Tree::along_row_at; with `at_once`, or where no row lays it out, a
/// fault).
#callsite(autofill(loc))
pub fn View::show(
  self : View,
  when : () -> Bool,
  then : (View) -> Unit,
  leave? : Double = 0.0,
  at_once? : Bool = false,
  along_row? : Bool = false,
  pop_leave? : Bool = false,
  loc~ : SourceLoc,
) -> Unit {
  guard self.alive() else { return }
  let slot = self.slot(loc)
  slot.along_row_said(along_row, at_once, "show", loc)
  let had : Ref[View?] = Ref(None)
  // (the one leaving, shown again as it leaves: the same node, come back)
  let gone : Ref[View?] = Ref(None)
  // (made with what holds it: there at once)
  let first = Ref(true)
  let stop = slot.tree.structured(when, fn(on) {
    guard slot.alive() else { return }
    match (on, had.val) {
      (true, None) => {
        slot.tree.work.structure = slot.tree.work.structure + 1
        match gone.val {
          Some(g) if g.alive() && slot.tree.nodes[g.at].left_at >= 0.0 => {
            slot.come_back(g)
            // (under a page's list, drawn by its way back: pick_leave.mbt's head)
            if !at_once && slot.tree.pick_held(g) {
              held_on_way(g, false)
            }
            had.val = Some(g)
          }
          _ => {
            let said = slot.tree.said_count
            let v = slot.structure_box(then, loc~)
            // (one that made nothing: no way to make)
            let none = slot.tree.structural(v, said)
            // (under a page's list, as a key coming, `leave` or not: pick_leave.mbt's head)
            let held = !first.val && !at_once && !none && slot.tree.pick_held(v)
            if !first.val && !at_once && (leave <= 0.0 || held) && !none {
              slot.arrives(v)
            }
            if held {
              held_on_way(v, false)
            }
            had.val = Some(v)
          }
        }
        gone.val = None
      }
      (false, Some(v)) => {
        slot.tree.work.structure = slot.tree.work.structure + 1
        had.val = None
        // (under a page's list, as a key going, `leave` or not: its room given back from the cause in the list's one way,
        // what it holds drawn by that way, never cut: pick_leave.mbt's head)
        let held = !at_once && slot.tree.pick_held(v)
        // (said to leave out of the flow: from where it stands, never come back to: pop_leave.mbt)
        if pop_leave && leave > 0.0 {
          slot.tree.tell_leaving(v.at)
          slot.pop_leaves(v, leave) |> ignore
          gone.val = None
          return
        }
        gone.val = if slot.goes(v, if held { 0.0 } else { leave }, !held && (at_once || leave > 0.0), swaps=true) {
          Some(v)
        } else {
          None
        }
        if held {
          held_on_way(v, true)
        }
      }
      _ => ()
    }
  })
  first.val = false
  slot.owns(stop) |> ignore
}

///|
/// A node made by `make` for what `which` is, made anew (the one before let go) as that changes, kept as it does not.
/// Down a column the new one makes its way from as tall as the one before was to as tall as it comes to (View::comes),
/// but `at_once`; along a row, where `along_row` is said, from as wide as the one
/// before was (Tree::along_row_at). `leave`: what it showed stays over its place, fading out over that long, what it
/// shows now seen once that is gone and its place holds it whole, its place one node making its way (pick_leave.mbt).
/// `leave_of`: how long what it showed, `was`, stays leaving (View::leaving, its own way out: @motion.presence_in) as
/// `which` comes to `now` (0: let go at once, as ever), what it shows now made once that is over; `which` back to
/// what it showed meanwhile, that one back from where its way out has it (View::come_back). At rest it holds what it
/// shows alone, as without it: no place nor fader of its own, nothing more bound.
#callsite(autofill(loc))
pub fn[K : Eq] View::pick(
  self : View,
  which : () -> K,
  make : (View, K) -> Unit,
  at_once? : Bool = false,
  along_row? : Bool = false,
  leave? : Double = 0.0,
  leave_of? : (K, K) -> Double,
  keeps? : Bool = false,
  keeps_max? : Int = 0,
  loc~ : SourceLoc,
) -> Unit {
  guard self.alive() else { return }
  let (which, leave_of, keep_if, pin, on_take) = Picked::of(which, make, leave_of, None, None, None)
  self.pick_by(which, at_once, along_row, leave, leave_of, keeps, keeps_max, keep_if, pin, on_take, loc)
}

///|
/// Extended `View::pick` with parking policies (`keep_if`, `pin`, `on_take`, `keeps_max` counting total non-`pin`
/// kept branches including the incoming active one, and deferred `retire_parked` eviction during events/ways).
#callsite(autofill(loc))
pub fn[K : Eq] View::pick_kept(
  self : View,
  which : () -> K,
  make : (View, K) -> Unit,
  at_once? : Bool = false,
  along_row? : Bool = false,
  leave? : Double = 0.0,
  leave_of? : (K, K) -> Double,
  keeps? : Bool = true,
  keeps_max? : Int = 0,
  keep_if? : (K) -> Bool,
  pin? : (K) -> Bool,
  on_take? : (View, K) -> Unit,
  loc~ : SourceLoc,
) -> Unit {
  guard self.alive() else { return }
  let (which, leave_of, keep_if, pin, on_take) = Picked::of(which, make, leave_of, keep_if, pin, on_take)
  self.pick_by(which, at_once, along_row, leave, leave_of, keeps, keeps_max, keep_if, pin, on_take, loc)
}

///|
/// A key of a pick, its type left behind: what it is compared with another of the same pick by, and what makes its
/// node, its own key in each. So a pick's work is compiled once for every type of key, not once a type (90 of its
/// `leave` and 89 of the rest were 25 MB of a program's C).
priv struct Picked {
  // (whether it is the same key as another of its pick's)
  same : (Picked) -> Bool
  // (its key put where the pick's others read it: what `same` and `leave_of` are worked out by)
  put : () -> Unit
  // (its node made in that box)
  make : (View) -> Unit
}

///|
impl Eq for Picked with equal(a, b) {
  (a.same)(b)
}

///|
/// `which`, `leave_of`, `keep_if`, `pin`, and `on_take` of a pick, of keys of its own type, as of Picked: each read a
/// key of its own, put into `at` as it is compared and let go of there at once.
fn[K : Eq] Picked::of(
  which : () -> K,
  make : (View, K) -> Unit,
  leave_of : ((K, K) -> Double)?,
  keep_if : ((K) -> Bool)?,
  pin : ((K) -> Bool)?,
  on_take : ((View, K) -> Unit)?,
) -> (
  () -> Picked,
  ((Picked, Picked) -> Double)?,
  ((Picked) -> Bool)?,
  ((Picked) -> Bool)?,
  ((View, Picked) -> Unit)?,
) {
  let at : Ref[K?] = Ref(None)
  let take = fn(p : Picked) -> K? {
    (p.put)()
    let k = at.val
    at.val = None
    k
  }
  let of = fn(k : K) -> Picked {
    {
      same: fn(o) { take(o) is Some(ok) && ok == k },
      put: fn() { at.val = Some(k) },
      make: fn(v) { make(v, k) },
    }
  }
  let leave_of = match leave_of {
    Some(f) =>
      Some(fn(a : Picked, b : Picked) {
        match (take(a), take(b)) {
          (Some(x), Some(y)) => f(x, y)
          _ => 0.0
        }
      })
    None => None
  }
  let keep_if = match keep_if {
    Some(f) =>
      Some(fn(p : Picked) {
        match take(p) {
          Some(x) => f(x)
          None => true
        }
      })
    None => None
  }
  let pin = match pin {
    Some(f) =>
      Some(fn(p : Picked) {
        match take(p) {
          Some(x) => f(x)
          None => false
        }
      })
    None => None
  }
  let on_take = match on_take {
    Some(f) =>
      Some(fn(v : View, p : Picked) {
        match take(p) {
          Some(x) => f(v, x)
          None => ()
        }
      })
    None => None
  }
  (fn() { of(which()) }, leave_of, keep_if, pin, on_take)
}

///|
/// View::pick's work, of its keys as Picked
fn View::pick_by(
  self : View,
  which : () -> Picked,
  at_once : Bool,
  along_row : Bool,
  leave : Double,
  leave_of : ((Picked, Picked) -> Double)?,
  keeps : Bool,
  keeps_max : Int,
  keep_if : ((Picked) -> Bool)?,
  pin : ((Picked) -> Bool)?,
  on_take : ((View, Picked) -> Unit)?,
  loc : SourceLoc,
) -> Unit {
  let slot = self.slot(loc)
  slot.along_row_said(along_row, at_once, "pick", loc)
  // (what it showed leaving over a time as what it shows now waits to be seen: pick_leave.mbt; ignored when `keeps`
  // parks branches instead of letting them leave)
  if !keeps && leave > 0.0 {
    slot.pick_leaving(which, at_once, leave, loc)
    return
  }
  let had : Ref[(Picked, View)?] = Ref(None)
  // (what it showed on its way out, `leave_of`'s: its key, its node, and what makes what it shows now at that way's end
  // called off)
  let going : Ref[(Picked, View, () -> Unit)?] = Ref(None)
  // (parked branches kept alive at rest when `keeps` is true, oldest-used first for LRU eviction when `keeps_max > 0`;
  // parked entries already enter `deep` sleep via `slot.park(v)` so no `register_nested_pool` is needed here)
  let parked : Array[(Picked, View, () -> Unit)] = []
  let is_kept = fn(p : Picked) -> Bool {
    match keep_if {
      Some(f) => f(p)
      None => true
    }
  }
  let is_pinned = fn(p : Picked) -> Bool {
    match pin {
      Some(f) => f(p)
      None => false
    }
  }
  let stop = slot.tree.structured(which, fn(k) {
    guard slot.alive() else { return }
    // (on its way out: back as what it showed is asked again; else what it shows now waits for that way's end)
    match going.val {
      Some((was, gv, off)) => {
        if was == k && gv.alive() {
          off()
          going.val = None
          slot.come_back(gv)
          had.val = Some((was, gv))
        }
        return
      }
      None => ()
    }
    match (had.val, leave_of) {
      (Some((was, v)), Some(of)) if !keeps && was != k && !at_once && v.alive() && slot.tree.transition_gate(v.at) => {
        let ms = of(was, k)
        if ms > 0.0 {
          slot.tree.work.structure = slot.tree.work.structure + 1
          had.val = None
          let _ = slot.goes(v, ms, false, swaps=true)
          let off = slot.at_moment(slot.cause_at() + ms, fn() {
            going.val = None
            guard slot.alive() else { return }
            let now = @signals.untracked(which)
            let nv = slot.structure_box(fn(n) { (now.make)(n) }, loc~)
            had.val = Some((now, nv))
          })
          going.val = Some((was, v, off))
          return
        }
      }
      _ => ()
    }
    match had.val {
      Some((was, _)) if was == k => ()
      _ => {
        slot.tree.work.structure = slot.tree.work.structure + 1
        // (take any parked branch matching `k` before parking `was` so LRU eviction cannot evict `k` itself)
        let mut reused : (View, () -> Unit)? = None
        if keeps {
          for i in 0..<parked.length() {
            if parked[i].0 == k {
              let (_, pv, wake) = parked.remove(i)
              reused = Some((pv, wake))
              break
            }
          }
        }
        // (and whether the one before was on its way from nothing or to it: the new one goes on with that, a box taking
        // no room holding nothing following it still, Style's come_fill)
        let (tall, fill) = match had.val {
          Some((was, v)) => {
            // (one over what holds it, or along a row it makes no way along, took none of the column's room)
            let (tall, fill) = if v.live() is Some(n) && slot.tree.makes_way(v.at) {
              (slot.tree.along_now(v.at, slot.tree.cause_now()), n.coming && n.flex.style.come_fill)
            } else {
              (0.0, false)
            }
            if keeps && v.alive() && is_kept(was) {
              let wake = slot.park(v)
              if v.alive() && slot.tree.nodes[v.at].parent < 0 {
                parked.push((was, v, wake))
              }
            } else {
              // (going in another's place or keep_if == false: tell leaving, then drop)
              slot.tree.tell_leaving(v.at)
              slot.drop(v)
            }
            (tall, fill)
          }
          None => (0.0 / 0.0, false)
        }
        // Enforce `keeps_max` (total non-pin kept branches including the incoming non-pin keepable active branch;
        // transient `keep_if == false` branches do not consume `keeps_max` quota or evict parked branches).
        if keeps && keeps_max > 0 {
          let active_non_pin = if is_pinned(k) || !is_kept(k) { 0 } else { 1 }
          let max_parked_non_pin = if keeps_max > active_non_pin { keeps_max - active_non_pin } else { 0 }
          let mut non_pin_count = 0
          for entry in parked {
            if !is_pinned(entry.0) {
              non_pin_count = non_pin_count + 1
            }
          }
          while non_pin_count > max_parked_non_pin {
            let mut found_idx = -1
            for pi = 0; pi < parked.length(); pi = pi + 1 {
              if !is_pinned(parked[pi].0) {
                found_idx = pi
                break
              }
            }
            match (if found_idx >= 0 { Some(found_idx) } else { None }) {
              Some(idx) => {
                let (_, evicted, _) = parked.remove(idx)
                non_pin_count = non_pin_count - 1
                if evicted.alive() {
                  if slot.tree.in_events > 0 || slot.tree.ways_going_at(slot.tree.logic) {
                    evicted.retire_parked()
                  } else {
                    evicted.let_go()
                  }
                }
              }
              None => break
            }
          }
        }
        match reused {
          Some((pv, wake)) if pv.alive() => {
            slot.take_in(pv)
            match on_take {
              Some(f) => f(pv, k)
              None => ()
            }
            answering(within=pv, fn() { wake() })
            had.val = Some((k, pv))
          }
          _ => {
            let said = slot.tree.said_count
            let v = slot.structure_box(fn(v) { (k.make)(v) }, loc~)
            let none = slot.tree.structural(v, said)
            if tall == tall && !at_once {
              if none && tall >= 0.5 {
                // (one that made nothing: its way closes from as tall as the one before was to nothing, and stays there, a
                // box taking no room holding nothing closing its padding with it (flex's come_fill, nothing_made))
                slot.comes(v, tall, 0.0, stays=true) |> ignore
              } else {
                slot.comes(v, tall, 1.0, fill~) |> ignore
              }
            }
            had.val = Some((k, v))
          }
        }
      }
    }
  })
  slot.owns(fn() {
    stop()
    let all = parked.copy()
    parked.clear()
    parked.shrink_to_fit()
    for entry in all {
      entry.1.let_go()
    }
  })
  |> ignore
}

///|
/// `pick` for what is switched by who it is (the chat shown, the workspace, a page's state as it loads, a slot's kind):
/// what it shows now takes its place at once, never making its way from as tall as the one before was (View::comes),
/// however tall either is, the one before nothing (0) as well. What is switched so is another thing, not the same
/// thing grown or shrunk: a column's way between them is a jump the hand did not ask for. `leave` as `pick`'s (no
/// `leave_of`: `pick` at once takes none).
#callsite(autofill(loc))
pub fn[K : Eq] View::switch_by(
  self : View,
  which : () -> K,
  make : (View, K) -> Unit,
  leave? : Double = 0.0,
  keeps? : Bool = false,
  keeps_max? : Int = 0,
  loc~ : SourceLoc,
) -> Unit {
  self.pick(which, make, at_once=true, leave~, keeps~, keeps_max~, loc~)
}

///|
/// Extended `View::switch_by` with parking policies (`keep_if`, `pin`, `on_take`, `keeps_max`).
#callsite(autofill(loc))
pub fn[K : Eq] View::switch_kept(
  self : View,
  which : () -> K,
  make : (View, K) -> Unit,
  leave? : Double = 0.0,
  keeps? : Bool = true,
  keeps_max? : Int = 0,
  keep_if? : (K) -> Bool,
  pin? : (K) -> Bool,
  on_take? : (View, K) -> Unit,
  loc~ : SourceLoc,
) -> Unit {
  self.pick_kept(which, make, at_once=true, leave~, keeps~, keeps_max~, keep_if?, pin?, on_take?, loc~)
}

///|
/// A node for each of `items` by its key, made as its key comes, kept while it stays, moved as the order changes, let
/// go as it goes. A key said more than once is one row, where it first is. Each is given its item as a signal of its own, set again only as the item comes out otherwise (by
/// its data, not by which object it is): a row whose item is the same runs nothing. Down a column a row makes its way
/// in as it comes and closes it as it goes (View::comes, View::goes), but those made with what holds them, or
/// `at_once`, or where they are said to go over a time (`leave`: their coming and going their own); along a
/// row the same across where `along_row` is said (Tree::along_row_at). `keeps`: the keys whose rows are kept as they
/// leave, put by at rest and taken in again as their keys come back, read with the items (each_kept.mbt).
#callsite(autofill(loc))
pub fn[T : Eq, K : Hash + Eq] View::each(
  self : View,
  items : () -> Array[T],
  key : (T) -> K,
  row : (View, @signals.Signal[T]) -> Unit,
  leave? : Double = 0.0,
  at_once? : Bool = false,
  along_row? : Bool = false,
  keeps? : () -> Array[K],
  keeps_holds? : (K) -> Bool = fn(_) { false },
  pop_leave? : Bool = false,
  loc~ : SourceLoc,
) -> Unit {
  self.each_by(items, key, row, leave~, at_once~, along_row~, keeps?, keeps_holds~, pop_leave~, loc~)
}

///|
/// View::each, each row made or let go by a change making its way or not as `way_of` says of its key, the row, and
/// whether it comes (else goes), asked of it then (a page's list's own rules: View::scrolls_window); none, as the
/// each's `at_once` says of all of them. `from_of`: how tall a row that comes making its way sets out from (none: from
/// nothing), asked of its key and its row as it sets out (a page's list's room under its last block taken first by it).
/// `splits`: asked of a key that stays as its items change (once, then): whether its row, moved among them, closes its
/// way where it was and a row made anew for it opens its way where it is now, both in the column's one way (a page's
/// list's keys moved among those that stay: View::scrolls_window's `reorders`; the user, 2026-10-31: 「原地缩下去再从目
/// 标点挤出来更合理」); the one closing pressed and read out no more, never come back to.
#callsite(autofill(loc))
fn[T : Eq, K : Hash + Eq] View::each_by(
  self : View,
  items : () -> Array[T],
  key : (T) -> K,
  row : (View, @signals.Signal[T]) -> Unit,
  leave? : Double = 0.0,
  at_once? : Bool = false,
  along_row? : Bool = false,
  way_of? : (K, View, Bool) -> Bool,
  from_of? : (K, View) -> Double,
  keeps? : () -> Array[K],
  keeps_holds? : (K) -> Bool = fn(_) { false },
  splits? : (K) -> Bool = fn(_) { false },
  pop_leave? : Bool = false,
  loc~ : SourceLoc,
) -> Unit {
  guard self.alive() else { return }
  let slot = self.slot(loc)
  let from = match from_of {
    Some(f) => f
    None => fn(_, _) { 0.0 }
  }
  slot.along_row_said(along_row, at_once, "each", loc)
  let rows : Map[K, (View, @signals.Signal[T])] = Map([])
  // (the rows leaving, by key: one whose key comes back as it leaves is the same row, come back)
  let gone_rows : Map[K, (View, @signals.Signal[T])] = Map([])
  // (the rows made with what holds them: there at once)
  let way = Ref(false)
  let ways = fn(k : K, v : View, coming : Bool) {
    way.val &&
    (match way_of {
      Some(f) => f(k, v, coming)
      None => true
    })
  }
  let kept : EachKept[K, T]? = keeps.map(fn(keys_of) { EachKept::new(slot, keys_of, keeps_holds) })
  let change = fn(all : Array[T]) {
    slot.tree.holding_boxes(fn() { each_change(slot, all, rows, gone_rows, key, row, leave, ways, from, loc, kept, splits~, pop_leave~) })
  }
  let stop = match kept {
    None => slot.tree.structured(items, change)
    // (what is kept read where the items are: a change of it is a change of them)
    Some(e) =>
      slot.tree.structured(fn() { (items(), (e.keys_of)()) }, fn(both) {
        e.keys = both.1
        change(both.0)
      })
  }
  way.val = !at_once && leave <= 0.0
  slot.owns(stop) |> ignore
  // (what it put by let go with it: held by nothing, let go by nothing else)
  match kept {
    Some(e) => slot.owns(fn() { e.let_go_all() }) |> ignore
    None => ()
  }
}

///|
/// What View::each does as its items are `all`: rows made for keys come, kept for keys staying, let go for keys gone,
/// put in their order.
fn[T : Eq, K : Hash + Eq] each_change(
  slot : View,
  all : Array[T],
  rows : Map[K, (View, @signals.Signal[T])],
  gone_rows : Map[K, (View, @signals.Signal[T])],
  key : (T) -> K,
  row : (View, @signals.Signal[T]) -> Unit,
  leave : Double,
  way : (K, View, Bool) -> Bool,
  from : (K, View) -> Double,
  loc : SourceLoc,
  kept : EachKept[K, T]?,
  splits? : (K) -> Bool = fn(_) { false },
  pop_leave? : Bool = false,
) -> Unit {
  guard slot.live() is Some(sn) else { return }
  slot.tree.work.structure = slot.tree.work.structure + 1
  let seen : Map[K, Bool] = Map([])
  let order : Array[Int] = []
  // (the rows made by this change, each its own box put in where it goes: each_place)
  let made_now : Array[Int] = []
  // (a row made for key `k`, item `it`, making its way in where its way says so)
  let fresh = fn(k : K, it : T) {
    let item = @signals.signal(it, same=fn(a, b) { a == b })
    let said = slot.tree.said_count
    let v = slot.structure_box(fn(v) {
      // (a row by its key: what is made in it known by it, View::row_place)
      v.tree.nodes[v.at].each_row = true
      row(v, item)
    }, loc~)
    let none = slot.tree.structural(v, said)
    if !none && way(k, v, true) {
      slot.comes(v, from(k, v), 1.0) |> ignore
    }
    rows[k] = (v, item)
    made_now.push(v.at)
    order.push(v.at)
  }
  @signals.start_batch()
  for it in all {
    let k = key(it)
    // (a key said again in the same items is the row it already is, where it first is: one node is never held twice by
    // the slot, nor its box laid out twice (a made-up value's list of the same words as it is read: a page's bones))
    if seen.contains(k) {
      continue
    }
    seen[k] = true
    match rows.get(k) {
      // (moved among them, said to split: closing its way where it was, pressed and read out no more, never come back
      // to; a row made anew for it opening its way where it is now, in the same change)
      Some((v, _)) if splits(k) => {
        rows.remove(k)
        if slot.goes(v, leave, !way(k, v, false)) {
          v.presses(Is(false)).says(Is(None)) |> ignore
        }
        fresh(k, it)
      }
      Some((v, item)) => {
        item.set(it)
        order.push(v.at)
      }
      None =>
        match gone_rows.get(k) {
          Some((v, item)) if v.alive() && slot.tree.nodes[v.at].left_at >= 0.0 => {
            gone_rows.remove(k)
            slot.come_back(v)
            item.set(it)
            rows[k] = (v, item)
            order.push(v.at)
          }
          // (put by as its key left, kept: taken in again, no way in: each_kept.mbt)
          _ if each_kept_takes(slot, kept, k, it) is Some(r) => {
            rows[k] = r
            order.push(r.0.at)
          }
          _ => {
            gone_rows.remove(k)
            fresh(k, it)
          }
        }
    }
  }
  @signals.end_batch()
  let gone : Array[K] = []
  for k, r in rows {
    if !seen.contains(k) {
      gone.push(k)
      // (said to leave out of the flow: from where it stands, never come back to: pop_leave.mbt)
      // (skip only when the holding slot itself is already leaving, so it is not put back where it stood twice)
      if pop_leave && leave > 0.0 && kept is None && !slot.leaving_now() {
        slot.tree.tell_leaving(r.0.at)
        slot.pop_leaves(r.0, leave) |> ignore
        continue
      }
      if !each_kept_parks(slot, kept, k, r) && slot.goes(r.0, leave, !way(k, r.0, false)) {
        gone_rows[k] = r
      }
    }
  }
  for k in gone {
    rows.remove(k)
  }
  // (those whose leaving ended, let go: forgotten)
  let ended = gone_rows.iter().filter(fn(e) { !e.1.0.alive() }).map(fn(e) { e.0 }).collect()
  for k in ended {
    gone_rows.remove(k)
  }
  each_place(slot, sn, order, made=made_now)
  each_kept_settle(slot, kept)
}

///|
/// Whether `order` is `kids` with only the nodes of `made` put elsewhere (the others in the same order among
/// themselves): one walk of both together, `made` asked only where the two differ.
fn made_alone_moved(kids : Array[Int], order : Array[Int], made : Array[Int]) -> Bool {
  let mut i = 0
  let mut j = 0
  while i < kids.length() && j < order.length() {
    if kids[i] == order[j] {
      i = i + 1
      j = j + 1
    } else if made.contains(order[j]) {
      j = j + 1
    } else if made.contains(kids[i]) {
      i = i + 1
    } else {
      return false
    }
  }
  while i < kids.length() {
    if !made.contains(kids[i]) {
      return false
    }
    i = i + 1
  }
  while j < order.length() {
    if !made.contains(order[j]) {
      return false
    }
    j = j + 1
  }
  true
}

///|
/// What View::each and View::each_of do last as their rows change: the rows in `order` (their nodes), what is leaving
/// kept where it was, after what was before it; the slot's nodes put in that order where it differs. Where only rows
/// made by this change (`made`) are out of their place, the others in theirs, each made one's box is taken out and put
/// in again where it goes (Tree::box_taken_out, box_put_in), not all of the holder's put again.
fn each_place(slot : View, sn : Node, order : Array[Int], made? : Array[Int] = []) -> Unit {
  // (what is leaving kept where it was, after what was before it)
  let tree = slot.tree
  for j, at in sn.kids {
    let m = tree.nodes[at]
    if m.live && m.left_at >= 0.0 && m.parent == slot.at {
      // (the nearest before it that is in the order: one leaving next to others leaving, or to a row moved, where it was)
      let mut before = None
      let mut p = j - 1
      while p >= 0 && before is None {
        before = order.search(sn.kids[p])
        p = p - 1
      }
      match before {
        Some(i) => order.insert(i + 1, at)
        None => order.insert(0, at)
      }
    }
  }
  let kids = sn.kids
  let moved = order.length() != kids.length() || order.mapi(fn(i, v) { kids[i] != v }).contains(true)
  if moved {
    // (the others keep their order among themselves: only the made ones come where they go. More made than are put in
    // one at a time (each_change is always inside Tree::holding_boxes, whose cap that is): all put again at once, the
    // others not compared)
    let few = made.length() > 0 &&
      made.length() <= boxes_one_by_one_most &&
      made_alone_moved(kids, order, made)
    kids.clear()
    tree.marked_up(slot.at, true, true, false, false, true)
    for v in order {
      kids.push(v)
    }
    let h = tree.box_holder(made.get(0).unwrap_or(slot.at))
    let mut one_by_one = few
    if one_by_one {
      for mi = 0; mi < made.length(); mi = mi + 1 {
        let v = made[mi]
        let m = tree.nodes[v]
        if !(!m.slot && tree.box_taken_out(h, m.flex) && tree.box_put_in(v)) {
          one_by_one = false
          break
        }
      }
    }
    if !one_by_one {
      slot.boxes_again()
    }
  }
}

///|
/// A node for each of `items`, by the item itself: one object, one row (two alike in what they hold are two rows), made
/// as it comes, kept while that object stays in the list, moved as the order changes, let go as it goes (over `leave`,
/// coming back where the same object comes back as it leaves). For a list whose items are the rows themselves (what is
/// being written, each its own fields), which own nothing to be keyed by: each's by a key, this by which object. Down a
/// column its rows make and close their way as each's do, but `at_once`.
#callsite(autofill(loc))
pub fn[T] View::each_of(
  self : View,
  items : () -> Array[T],
  row : (View, T) -> Unit,
  leave? : Double = 0.0,
  at_once? : Bool = false,
  loc~ : SourceLoc,
) -> Unit {
  guard self.alive() else { return }
  let slot = self.slot(loc)
  let rows : Array[(T, View)] = []
  // (the rows leaving: one whose object comes back as it leaves is the same row, come back)
  let gone_rows : Array[(T, View)] = []
  // (the rows made with what holds them: there at once)
  let way = Ref(false)
  let stop = slot.tree.structured(fn() { TheseItems(items()) }, fn(all) {
    slot.tree.holding_boxes(fn() { each_of_change(slot, all.0, rows, gone_rows, row, leave, way.val, loc) })
  })
  way.val = !at_once && leave <= 0.0
  slot.owns(stop) |> ignore
}

///|
/// The items View::each_of lists, the same as others where they are the same objects in the same order (never by what
/// they hold: theirs need no Eq).
priv struct TheseItems[T](Array[T])

///|
impl[T] Eq for TheseItems[T] with equal(a, b) {
  guard a.0.length() == b.0.length() else { return false }
  for i in 0..<a.0.length() {
    if !physical_equal(a.0[i], b.0[i]) {
      return false
    }
  }
  true
}

///|
/// What View::each_of does as its items are `all`: rows made for objects come, kept for those staying, let go for those
/// gone, put in their order; an object found among `rows` by being it (physical_equal).
fn[T] each_of_change(
  slot : View,
  all : Array[T],
  rows : Array[(T, View)],
  gone_rows : Array[(T, View)],
  row : (View, T) -> Unit,
  leave : Double,
  way : Bool,
  loc : SourceLoc,
) -> Unit {
  guard slot.live() is Some(sn) else { return }
  slot.tree.work.structure = slot.tree.work.structure + 1
  let now : Array[(T, View)] = []
  let order : Array[Int] = []
  @signals.start_batch()
  for it in all {
    match rows.search_by(fn(r) { physical_equal(r.0, it) }) {
      Some(i) => {
        now.push(rows[i])
        order.push(rows[i].1.at)
        rows.remove(i) |> ignore
      }
      None =>
        match gone_rows.search_by(fn(r) { physical_equal(r.0, it) }) {
          Some(i) if gone_rows[i].1.alive() && slot.tree.nodes[gone_rows[i].1.at].left_at >= 0.0 => {
            let (_, v) = gone_rows.remove(i)
            slot.come_back(v)
            now.push((it, v))
            order.push(v.at)
          }
          found => {
            if found is Some(i) {
              gone_rows.remove(i) |> ignore
            }
            let v = slot.structure_box(fn(v) {
              // (a row by its object: what is made in it known by it, View::row_place)
              v.tree.nodes[v.at].each_row = true
              row(v, it)
            }, loc~)
            if way {
              slot.comes(v, 0.0, 1.0) |> ignore
            }
            now.push((it, v))
            order.push(v.at)
          }
        }
    }
  }
  @signals.end_batch()
  // (what is left of the rows before: gone)
  for r in rows {
    if slot.goes(r.1, leave, !way) {
      gone_rows.push(r)
    }
  }
  rows.clear()
  for r in now {
    rows.push(r)
  }
  // (those whose leaving ended, let go: forgotten)
  let ended = gone_rows.filter(fn(r) { r.1.alive() })
  gone_rows.clear()
  for r in ended {
    gone_rows.push(r)
  }
  each_place(slot, sn, order)
}

///|
/// The moment the change being made now was told (Tree::queued: as its cause set it, whatever frame takes it), else
/// the clock's now: where what it sets going starts.
fn Tree::cause_now(self : Tree) -> Double {
  if self.cause_at >= 0.0 {
    self.cause_at
  } else {
    self.logic
  }
}

///|
/// What reads how far node `n` is gone told (it started or stopped leaving or coming back).
fn told_going(n : Node) -> Unit {
  match n.going {
    Some(s) => s.set(s.untracked() + 1)
    None => ()
  }
}

///|
/// How far node `n` is gone at `now` (0 to 1), as it leaves or comes back.
fn gone_at(n : Node, now : Double) -> Double {
  let f = if n.left_at >= 0.0 {
    if n.span <= 0.0 {
      1.0
    } else {
      (now - n.left_at) / n.span
    }
  } else if n.back_at >= 0.0 && n.span > 0.0 {
    n.back_from - (now - n.back_at) / n.span
  } else {
    0.0
  }
  if f < 0.0 {
    0.0
  } else if f > 1.0 {
    1.0
  } else {
    f
  }
}

///|
/// Node `v` (one this holds) going: leaving for `ms` from its cause's moment (still drawn and laid out, no longer
/// pressed; what reads how far it is gone told: View::going), let go as that ends (Tree::frame); let go at once where
/// `ms` is 0. One coming back as it goes leaves from as far as it came back to.
fn View::leave(self : View, v : View, ms : Double) -> Unit {
  // (it and what it holds told it starts leaving, once: then let go at once, or leaving over `ms`)
  self.tree.tell_leaving(v.at)
  if ms <= 0.0 {
    self.drop(v)
    return
  }
  guard v.live() is Some(n) else { return }
  let now = self.tree.cause_now()
  self.tree.way_set(v.at, "fades", now)
  let p = gone_at(n, now)
  n.span = ms
  n.left_at = now - p * ms
  self.tree.said_marked(v.at, state=true, kids=true)
  n.back_at = -1.0
  told_going(n)
  // (leaving, it takes no input: a finger held on it or in it let go of now)
  self.tree.hold_lost_in(v.at)
  self.tree.focus_lost_in(v.at)
  self.tree.back_lost_in(v.at)
  self.tree.forward_lost_in(v.at)
  self.tree.modals_told(within=v.at)
  self.tree.due_leaving(v.id())
  // (one of an id in it: what may fly from it as the change is committed whole, shared.mbt)
  self.tree.departs_leaving(v)
  self.tree.marked()
}

///|
/// Node `v`, leaving, shown again: the same node, here again (pressed again) from its cause's moment, how far it is gone
/// going back to 0 as fast as it went.
fn View::come_back(self : View, v : View) -> Unit {
  guard v.live() is Some(n) && n.left_at >= 0.0 else { return }
  let now = self.tree.cause_now()
  n.back_from = gone_at(n, now)
  n.back_at = now
  n.left_at = -1.0
  // (it and what it holds told it is back: told anew as it next starts leaving)
  self.tree.tell_back(v.at)
  self.tree.said_marked(v.at, state=true, kids=true)
  told_going(n)
  // (beside its anchor again, where that is now: View::beside)
  if n.beside is Some(_) {
    self.tree.place_marked_at(v.at)
  }
  // (a modal layer back: over what is held again)
  self.tree.modals_told(within=v.at)
  // (closing its way: what it binds woken, its way made again from as tall as it is)
  if n.coming {
    match n.come_wake {
      Some(wake) => {
        n.come_wake = None
        wake()
      }
      None => ()
    }
    self.comes(v, self.tree.along_now(v.at, now), 1.0) |> ignore
  }
  self.tree.marked()
}

///|
/// Node `v`, one this slot's show, pick or each makes or lets go, making its way from `from` tall (points) to `to` of
/// what it comes to (1: all of it; 0: none) from its cause's moment, on a Move's way as long as how far that is
/// (Style's come_*, flex's move.mbt): laid out so as the clock goes, cut at its edges, what is under it in its column
/// moved by as much and the gap before it opening with it, in the same layout (the user, 2026-11-09: what comes or goes
/// makes its way in or closes it, the framework's, not each page's). Only where it is laid out in its turn down a
/// column, or along a row where its structure said so (Tree::makes_way: its width's way, Style's come_across), the
/// tree has been drawn, motion is not reduced and nothing of it is shared by an id: elsewhere nothing, and
/// false. What scrolls in it makes its way as anything does, what it holds laid out once at the size it comes to (flex's
/// come_*: its room, how far it can go and the blocks a list makes in it as at rest all the way); a page or a pane,
/// grown to what the column leaves it, is not laid out in its turn (Tree::in_column), and comes at once. `stays`: closing to nothing, it stays there once its way
/// ends (a pick's case that made nothing), at rest. `fill`: on from the way of one before it in its place that was from
/// nothing or to it (Style's come_fill). `spec`, `foot`: a height change declared (View::resizes), its way and what it
/// holds kept to: said with the rest of it, before anything here lays it out (said outside a change, its end is fixed
/// as it is measured here, below: said after, its curve was run to a Move's end by how far, not its own). `anew`: from
/// `from` still, at rest, on a way it set out on at this same moment (a show's in the place of one closing its way at
/// it: View::goes), which has had it nowhere yet.
fn View::comes(
  self : View,
  v : View,
  from : Double,
  to : Double,
  stays? : Bool = false,
  fill? : Bool = false,
  spec? : (Double, (Double) -> Double),
  foot? : Bool = false,
  anew? : Bool = false,
  uncut? : Bool = false,
  open_top? : Bool = false,
) -> Bool {
  let tree = self.tree
  // (in a block of a page's list said `flips`: there at once, the list setting it out with the rest of its column)
  if tree.flip_lists.length() > 0 {
    let mut p = v.at
    while p >= 0 {
      match tree.flip_lists.get(p) {
        Some(tell) => {
          // (made or let go as an answer told it, or outside a transition where only one moves it: at once, nothing
          // set out, answering.mbt, transition.mbt)
          let quiet = answered.val || tree.answer_holds(v.at) || !tree.transition_gate(v.at)
          if v.live() is Some(_) &&
            !@signals.untracked(tree.motion_reduced) &&
            !quiet &&
            !tree.nowhere_at(self.at) {
            tell(v.at)
          } else if quiet {
            tree.answer_mark(v.at)
          }
          return false
        }
        None => p = tree.nodes[p].parent
      }
    }
  }
  // (what is shared by an id flies to its place instead: View::shared)
  guard self.alive() &&
    v.live() is Some(n) &&
    tree.last_w >= 0.0 &&
    !@signals.untracked(tree.motion_reduced) &&
    // (in what is laid out nowhere (a page under the one on top): there at once, as it is shown again (Tree::nowhere_at))
    !tree.nowhere_at(self.at) &&
    tree.makes_way(v.at) &&
    !tree.holds_shared(v.at, stays_ok=uncut || open_top) &&
    // (made or let go as an answer told it, a block given another key or woken: at once, answering.mbt; but one on a
    // way a cause set it on, turned back by an answer (a show's shown again as it closes), turns back on that way as
    // it would for a cause: that way is the cause's still, and stopped dead or done at once it jumps)
    // (and where only a transition moves it, told outside one: at once, transition.mbt)
    ((n.coming && n.flex.style.come_to <= 0.0 && to > 0.0) ||
    (!answered.val && !tree.answer_holds(v.at) && tree.transition_gate(v.at))) else {
    // (made or let go at once as an answer told it, or outside a transition: marked so, for what judges how what moves
    // goes)
    if answered.val || tree.answer_holds(v.at) || !tree.transition_gate(v.at) {
      tree.answer_mark(v.at)
    }
    return false
  }
  let st = n.flex.style
  let at = tree.cause_now()
  tree.way_set(v.at, if to <= 0.0 { "closes" } else { "comes" }, at)
  // (along a row its structure said so: its width's way, Style's come_across)
  st.come_across = !tree.in_column(v.at)
  // (set off again on its way: from where that way had it at this moment and as fast, not from rest, stopped dead as
  // it turned. Its end and how tall it goes to are known by then whether a frame was drawn since or not: going, it goes
  // to nothing, said with it (below); coming, it is measured as the change that said it is over (after_flush, below).
  // Only one said in this same change is not known yet: from where it was laid out last, at rest, as no frame can come
  // between them. Nothing is laid out or measured here, in the middle of a change: that leaves stale measures or
  // half-run bindings (the coordinator of the migration, 2026-11-10))
  match st.come_curtain() {
    Some((run, idx)) if run.at == at => {
      st.come_fill = true
      st.come_spec = None
      st.come_foot = foot
      st.come_from = run.slot_height_on(idx, 0.0)
      st.come_v = 0.0
      st.come_to = to
      st.come_goal = if to <= 0.0 {
        0.0
      } else if idx >= 0 && idx < run.wholes.length() {
        run.wholes[idx]
      } else {
        0.0 / 0.0
      }
      st.come_at = at
      st.come_now = at
      st.come_ends = run.ends
      st.come_plan = st.come_goal
    }
    _ => {
      st.set_come_curtain(None)
      let anew = anew && n.coming && st.come_at == at
      let (from, speed) = match (n.coming, @flex.come_state(st, at)) {
        (true, Some((tall, speed))) if !anew => (tall, speed)
        _ => (from, 0.0)
      }
      // (from nothing or to nothing, or turned back on such a way: what a box taking no room holding nothing opens or
      // closes its padding by (flex's come_fill, Style's gone_empty); not one in another's place, from as tall as that was)
      st.come_fill = to <= 0.0 || from <= 0.0 || (n.coming && st.come_fill && !anew) || fill
      // (a structure's way a Move, whatever a height change declared said before; a height change declared its own; a list
      // key's its page said, which leads its group's: View::scrolls_window `comes_way`)
      let spec = match (spec, tree.come_ways_said.get(v.at)) {
        (None, Some(w)) if to > 0.0 => {
          tree.come_ways_said.remove(v.at)
          tree.come_ways_lead[v.at] = w
          n.list_key_way = true
          Some(w)
        }
        // (said again in the same change, from elsewhere (as a send sets it out from what is given back): still its page's)
        (None, None) if to > 0.0 && n.coming && st.come_at == at =>
          match tree.come_ways_lead.get(v.at) {
            Some(w) => Some(w)
            None => if n.list_key_way { st.come_spec } else { spec }
          }
        _ => {
          n.list_key_way = false
          spec
        }
      }
      st.come_spec = spec
      st.come_foot = foot
      st.come_from = from
      st.come_v = speed
      st.come_to = to
      // (how tall it goes to: nothing, or what it comes to, its layout's)
      st.come_goal = if to <= 0.0 { 0.0 } else { 0.0 / 0.0 }
      st.come_at = at
      st.come_now = at
      // (going: as long as its way to nothing; coming, as far as what it comes to, the first time it is laid out)
      st.come_ends = if to <= 0.0 { at + @flex.come_way_ms(from, speed, 0.0) } else { 0.0 / 0.0 }
      st.come_plan = st.come_goal
    }
  }
  // (under a page's list on a host's grid whose keys make their way (not said at_once: Tree's list_inner, joining), in
  // one of its blocks, its head or its foot: on that grid as it goes, so what holds it goes one way with it; not a slot
  // of the list's own, nor what lies in a column laid on that grid itself: those are put on it as rows, flex's
  // rows_on_way. An at_once list's insides as they were, till it is switched on)
  let own = tree.column_of(v.at)
  let list = if own >= 0 { tree.list_of(own) } else { own }
  st.come_grid = match tree.list_inner.get(list) {
    Some((true, _)) if !st.come_across && list != own => tree.rows_grid
    _ => 0.0
  }
  n.coming = true
  if n.structure_box {
    tree.structure_row_sync_one(v.at)
  }
  // (one way with what else comes or goes in its column at this moment and what is on its way there now)
  tree.come_group_join(v, st, at)
  if uncut {
    n.come_uncut = true
  }
  n.come_open_top = open_top
  n.look.clips = n.clips_said || !n.come_uncut
  (n.come_off)()
  n.come_off = fn() {  }
  let said = match n.come_said {
    Some(s) => s
    None => {
      let s = @signals.signal(0)
      n.come_said = Some(s)
      s
    }
  }
  if !n.prop_has(Comes.ord()) {
    let gen = n.gen
    let vat = v.at
    // (the clock followed by the tree, not by what it holds: what rests as it closes its way does not rest this)
    let owner_depth = @signals.push_owner(None)
    let stop = tree.queued(
      fn() {
        said.get() |> ignore
        if tree.nodes[vat].coming {
          Some(tree.drawn_at())
        } else {
          None
        }
      },
      fn(t) {
        let m = tree.nodes[vat]
        if !m.live || m.gen != gen {
          return
        }
        // (the clock set to a change's moment and back again as things are measured or settled then
        // (Tree::measured_now) moves no way: laid out where the frame has it, not again at that moment's and again
        // at the frame's, each laying out what reads it anew)
        match t {
          Some(t) if t != tree.frame_ms && m.flex.style.come_now == m.flex.style.come_now => return
          _ => ()
        }
        let was = m.flex.style.come_now
        let now = match t {
          Some(t) => t
          None => 0.0 / 0.0
        }
        if now == was || (now != now && was != was) {
          return
        }
        m.flex.style.come_now = now
        tree.layout_marked_at(vat)
        // (how it is cut told again only as that changes: as tall as it is laid out at each step of its way, it is made
        // again where it is placed, Tree::place)
        let clips = m.clips_said || (m.coming && !m.come_uncut)
        if clips != m.look.clips {
          m.look.clips = clips
          tree.look_marked_at(vat)
        }
        // (what draws its ground by how tall this shows: drawn again by it, View::shown_by)
        match tree.shown_followers.get(vat) {
          Some(fs) =>
            for f in fs {
              tree.place_marked_at(f)
            }
          None => ()
        }
      },
    )
    @signals.pop_owner(owner_depth)
    n.prop_set(Comes.ord(), stop)
  }
  said.set(said.untracked() + 1)
  tree.layout_marked_at(v.at)
  tree.look_marked_at(v.at)
  if to >= 1.0 {
    // (there as its way, as long as a Move as far as it is laid out first, ends: Style's come_ends)
    @signals.after_flush(fn() {
      guard v.live() is Some(m) && m.coming && st.come_at == at && st.come_to >= 1.0 else { return }
      tree.measured_now()
      if m.come_uncut || m.come_open_top {
        match m.come_said {
          Some(s) => s.set(s.untracked() + 1)
          None => ()
        }
      }
      let ends = if st.come_ends == st.come_ends { st.come_ends } else { at + @flex.move_most_ms }
      // (one asked before, by this way said twice in its change or its group: let go, so no end of before is waited for)
      (m.come_off)()
      m.come_off = v.at_moment(ends, fn() { come_done(tree, v, m) })
      tree.hand_at_end(ends)
    })
  } else if stays {
    // (closing to nothing and staying, a pick's case that made nothing: at rest there as its way ends)
    n.come_off = v.at_moment(st.come_ends, fn() { come_done(tree, v, n) })
    tree.hand_at_end(st.come_ends)
  }
  true
}

///|
/// Node `v` (its style `st`) set making or closing its way in its column at moment `at`: in the one way of what comes or
/// goes there at that moment (flex's ComeGroup, the user 2026-11-03 and 2026-11-09: what comes while others go goes with
/// what is left of theirs as one; 处理中 and the answer change places in one move). Only noted here: once the change is
/// made (Tree::come_group_settle) the group is said, or none is where it would hold one alone.
fn Tree::come_group_join(self : Tree, v : View, st : @flex.Style, at : Double) -> Unit {
  // (its own way from here, whatever group it went in before: a way said once is that way's alone)
  st.come_group = None
  let own = self.column_of(v.at)
  guard own >= 0 else { return }
  // (down a column inside a block of a page's list whose insides join it: the list's group, and kept among what is on
  // its way in its blocks till it is let go or its way ends; along a row, its row's own)
  let col = if st.come_across || self.list_inner.is_empty() {
    own
  } else {
    let list = self.list_of(own)
    match self.list_inner.get(list) {
      Some((joins, inner)) if list != own => {
        // (those let go or come to their way's end forgotten as one more is kept)
        let kept = inner.filter(fn(w) { w.live() is Some(m) && m.coming && w.at != v.at })
        inner.clear()
        inner.append(kept)
        inner.push(v)
        if joins {
          list
        } else {
          own
        }
      }
      _ => own
    }
  }
  let (_, views) = match self.come_groups.get(col) {
    Some((g, views)) if g.at == at && !g.set => (g, views)
    _ => {
      let g = @flex.ComeGroup::new(at)
      let views : Array[View] = []
      self.come_groups[col] = (g, views)
      @signals.after_flush(fn() { self.come_group_settle(col, g, views) })
      (g, views)
    }
  }
  if !views.iter().any(fn(w) { w.at == v.at }) {
    views.push(v)
  }
}

///|
/// The held column of the page's list whose way what comes or goes down column `col` joins: the one whose foot it is in
/// (Tree's list_feet), else the one whose blocks it is in (Tree::list_holding); `col` where none is (lists do not nest:
/// one at most).
fn Tree::list_of(self : Tree, col : Int) -> Int {
  // (in a list's foot: that list's held column, the foot being pinned on its node, not under it)
  if !self.list_feet.is_empty() {
    let mut p = col
    while p >= 0 {
      match self.list_feet.get(p) {
        Some(held) => return held
        None => ()
      }
      p = self.nodes[p].parent
    }
  }
  self.list_holding(col)
}

///|
/// The held column of the page's list (Tree's list_inner) that column `col` is or lies in; `col` where none is (lists
/// do not nest: one at most).
fn Tree::list_holding(self : Tree, col : Int) -> Int {
  let mut p = col
  while p >= 0 {
    if self.list_inner.contains(p) {
      return p
    }
    p = self.nodes[p].parent
  }
  col
}

///|
/// The held column `at` of a page's list (View::scrolls_window) keeping what its blocks hold set coming or going, and
/// where `joins`, joining it to its way, from now till `self` goes: what comes or goes down a column in one of them
/// goes in its group (Tree::come_group_join).
fn View::list_keeps_inner(self : View, at : Int, joins : Bool) -> Unit {
  let tree = self.tree
  tree.list_inner[at] = (joins, [])
  self.owns(fn() { tree.list_inner.remove(at) }) |> ignore
}

///|
/// What the blocks of the page's list held in `at` hold that was set coming or going at moment `at_ms`, and is still
/// on its way: none where it keeps none (Tree's list_inner).
fn Tree::list_inner_at(self : Tree, at : Int, at_ms : Double) -> Array[View] {
  match self.list_inner.get(at) {
    Some((_, inner)) => inner.filter(fn(w) { w.live() is Some(m) && m.coming && m.flex.style.come_at == at_ms })
    None => []
  }
}

///|
/// The nodes laid out in column `col` in their turn: what it holds, through the slots holding them.
fn Tree::column_items(self : Tree, col : Int) -> Array[Int] {
  let out = []
  self.column_items_into(col, out)
  out
}

///|
/// (Tree::column_items' walk, a function of its own: a closure in a cell calling itself is a ring native's counting
/// never frees, kept with the tree on every call)
fn Tree::column_items_into(self : Tree, at : Int, out : Array[Int]) -> Unit {
  for k in self.nodes[at].kids {
    if self.nodes[k].slot {
      self.column_items_into(k, out)
    } else {
      out.push(k)
    }
  }
}

///|
/// Group `g` of column `col`, its change made: what was set off at its moment and is still coming or going (`views`),
/// and what was on its way down the column then, set off again from where its way had it and as fast; two or more, they
/// are measured at its moment and the group's way said (flex's come_group_set), each in it then resting and let go as
/// that way ends. One alone is left its own way, untouched. Set off as a layout is under way (by what a room's width
/// makes there, View::by_room), what comes is not measured till that layout lays it out: the group is said once it has,
/// in the same pass (`waited`), never of heights not known yet (each in it laid out none all the way, then all of it
/// at its end: a chat's rows' gaps picked by its list's width, 2026-11-12).
fn Tree::come_group_settle(
  self : Tree,
  col : Int,
  g : @flex.ComeGroup,
  views : Array[View],
  waited? : Bool = false,
) -> Unit {
  guard !g.set else { return }
  let at = g.at
  // (set off at its moment and not let go or set off again since: still of it)
  let live = views.filter(fn(w) {
    w.live() is Some(m) && m.coming && m.flex.style.come_at == at
  })
  // (what comes measured at the group's moment, how tall it goes to known: come_height's; in the middle of a layout,
  // none is, and the group waits for it)
  self.measured_now()
  let mut any_nan_goal = false
  if !waited {
    for li = 0; li < live.length(); li = li + 1 {
      if live[li].live() is Some(m) && m.flex.style.come_to > 0.0 && m.flex.style.come_goal != m.flex.style.come_goal {
        any_nan_goal = true
        break
      }
    }
  }
  if any_nan_goal {
    self.once_laid_out(fn() { self.come_group_settle(col, g, views, waited=true) })
    return
  }
  // (one coming still not measured once that layout is done (laid out nowhere: its room shut) left out of it, its own
  // way, its end worked out as it is first laid out: no group is said of a height that is no number)
  let live = live.filter(fn(w) {
    w.live() is Some(m) && !(m.flex.style.come_to > 0.0 && m.flex.style.come_goal != m.flex.style.come_goal)
  })
  // (a pick's place said to leave whose way goes to a smaller place from rest while what it showed fades over it: not
  // of this way; it holds as big as it was till that is gone, setting out then in the way of what goes then
  // (pick_leave.mbt))
  let live = if self.pick_waits.is_empty() {
    live
  } else {
    live.filter(fn(w) {
      !(self.pick_waits.contains(w.at) &&
        w.live() is Some(m) &&
        m.flex.style.come_v == 0.0 &&
        m.flex.style.come_goal < m.flex.style.come_from)
    })
  }
  match self.come_groups.get(col) {
    Some((h, _)) if physical_equal(h, g) => self.come_groups.remove(col)
    _ => ()
  }
  // (what is on its way down the column now, set off before: in it, and where it is a page's list's, in its blocks,
  // those of them let go or come to their way's end forgotten)
  let under_way = []
  let on_way = fn(k : Int) {
    let mut in_live = false
    for li = 0; li < live.length(); li = li + 1 {
      if live[li].at == k {
        in_live = true
        break
      }
    }
    if in_live || under_way.contains(k) {
      return
    }
    let m = self.nodes[k]
    guard m.live && m.coming else { return }
    let ms = m.flex.style
    if ms.come_at < at && at < ms.come_ends {
      under_way.push(k)
    }
  }
  for k in self.column_items(col) {
    on_way(k)
  }
  match self.list_inner.get(col) {
    Some((true, inner)) => {
      let kept = inner.filter(fn(w) {
        w.live() is Some(m) &&
        m.coming &&
        !(m.flex.style.come_ends == m.flex.style.come_ends && m.flex.style.come_ends <= at)
      })
      inner.clear()
      inner.append(kept)
      for w in inner {
        on_way(w.at)
      }
    }
    _ => ()
  }
  // (a way a list's page said of a key coming in it: the group's, all of it on that curve that long (flex's ComeGroup
  // `spec`))
  for w in live {
    match self.come_ways_lead.get(w.at) {
      Some(said) => {
        self.come_ways_lead.remove(w.at)
        if w.live() is Some(m) && m.flex.style.come_spec is Some(_) {
          g.spec = Some(said)
        }
      }
      None => ()
    }
  }
  // (one alone goes its own way, as it always did)
  if live.length() + under_way.length() < 2 {
    return
  }
  // (one still on a way its page said, as this sets out (a list key's `comes_way`): what is left of that way, read
  // before what is on its way is set out again from here, below)
  let said_left : Ref[(Double, (Double) -> Double)?] = Ref(None)
  if g.spec is None {
    for k in under_way {
      let n = self.nodes[k]
      match n.flex.style.come_spec {
        Some((ms, curve)) if n.list_key_way && ms > 0.0 && at < n.flex.style.come_at + ms => {
          let u0 = dmax((at - n.flex.style.come_at) / ms, 0.0)
          let c0 = curve(u0)
          if c0 < 0.999999 {
            said_left.val = Some((n.flex.style.come_at + ms - at, fn(x) { (curve(u0 + x * (1.0 - u0)) - c0) / (1.0 - c0) }))
          }
          break
        }
        _ => ()
      }
    }
  }
  for k in under_way {
    let ms = self.nodes[k].flex.style
    match ms.come_curtain() {
      Some((run, idx)) => {
        if run.at < at {
          let (r_now, v_now) = run.state_at(at)
          run.from_total = r_now
          run.v_total = v_now
          run.at = at
          run.turn = None
          run.group = None
          run.ends = at + @flex.come_way_ms(r_now, v_now, run.goal_total)
        }
        ms.come_from = run.slot_height_on(idx, 0.0)
        ms.come_v = 0.0
        ms.come_at = at
        ms.come_now = at
        ms.come_ends = run.ends
        ms.come_group = None
        live.push(self.handle(k))
      }
      None => {
        guard @flex.come_state(ms, at) is Some((h, sp)) else { continue }
        ms.come_from = h
        ms.come_v = sp
        ms.come_at = at
        ms.come_now = at
        ms.come_plan = ms.come_goal
        ms.come_ends = at + @flex.come_way_ms(h, sp, ms.come_goal)
        ms.come_group = None
        live.push(self.handle(k))
      }
    }
  }
  // (and the group of this moment on that way's curve, what is left of it, as long as that is left or as a Move of how
  // far all of it goes takes, whichever is longer: nothing of it set on a Move halfway, nothing new hurried by its end;
  // scrolls_window)
  match said_left.val {
    Some((left, curve)) => {
      let mut far = 0.0
      for w in live {
        if w.live() is Some(m) {
          let st = m.flex.style
          if st.come_goal == st.come_goal {
            far = dmax(far, (st.come_goal - st.come_from).abs())
          }
        }
      }
      g.spec = Some((dmax(left, @flex.move_ms(far)), curve))
      // (and what rode it rides this from here: a later group reads what is left of this one)
      for w in live {
        if w.live() is Some(m) && m.list_key_way {
          m.flex.style.come_spec = g.spec
        }
      }
    }
    None => ()
  }
  g.members.clear()
  for w in live {
    if w.live() is Some(m) {
      g.members.push(m.flex.style)
    }
  }
  // (what comes measured at the group's moment, how tall it goes to known: come_height's)
  self.measured_now()
  @flex.come_group_set(g)
  guard g.set else { return }
  for w in live {
    guard w.live() is Some(m) else { continue }
    let st = m.flex.style
    if st.come_to >= 1.0 {
      (m.come_off)()
      m.come_off = w.at_moment(st.come_ends, fn() { come_done(self, w, m) })
      self.hand_at_end(st.come_ends)
    } else if m.left_at >= 0.0 {
      // (leaving as long as the group's way: let go as it ends)
      m.span = dmax(st.come_ends - m.left_at, 0.0)
    }
    if m.come_uncut || m.come_open_top {
      match m.come_said {
        Some(s) => s.set(s.untracked() + 1)
        None => ()
      }
    }
    self.layout_marked_at(w.at)
  }
}

///|
/// The way of node `m` (of `v`) there: laid out as it is, cut as it says, and what followed the clock for it let go.
fn come_done(tree : Tree, v : View, m : Node) -> Unit {
  let st = m.flex.style
  // (its way made longer since this moment was asked for (a group it went on in set out later, on a way said: Tree's
  // come_group_settle, a list's send set-out): at rest at the end it has now, not before)
  if m.coming && st.come_ends == st.come_ends && st.come_ends > tree.cause_now() + 0.001 {
    (m.come_off)()
    m.come_off = v.at_moment(st.come_ends, fn() { come_done(tree, v, m) })
    tree.hand_at_end(st.come_ends)
    return
  }
  m.coming = false
  if m.structure_box {
    tree.structure_row_sync_one(v.at)
  }
  let was_uncut = m.come_uncut || m.come_open_top
  m.come_uncut = false
  m.come_open_top = false
  m.list_key_way = false
  st.come_grid = 0.0
  st.come_foot = false
  st.set_come_curtain(None)
  m.come_off = fn() {  }
  st.come_now = 0.0 / 0.0
  // (all of what it comes to, the gap before it whole: as its column lays it out from here, whether it is measured
  // again or laid out as it said it is)
  st.come_k = 1.0
  m.look.clips = m.clips_said
  // (what is drawn by the way (held_on_way, a pick's place held by it) told it is over: worked out again, whole, even
  // where it never read the clock, its end unmeasured as it was laid out nowhere)
  match m.come_said {
    Some(s) => s.set(s.untracked() + 1)
    None => ()
  }
  if !was_uncut {
    m.come_said = None
  }
  m.prop_stop(Comes.ord())
  tree.layout_marked_at(v.at)
  tree.look_marked_at(v.at)
}

///|
/// Whether node `at` lies in what is laid out nowhere (View::laid_nowhere: a page under the one on top), as
/// Tree::alone_laid_out has it: what is made or let go there comes or goes at once, no way set out, so that it is there
/// as it is, at rest, when it is shown again (nowhere_changed_test.mbt), and nothing hidden asks for frames meanwhile.
/// Not what was left out of its row as it was last laid out (Node's `out`): a box gone_empty holding nothing is so, and
/// what comes into it opens it on its way (gone_empty_test.mbt).
fn Tree::nowhere_at(self : Tree, at : Int) -> Bool {
  let mut p = at
  while p >= 0 {
    let pn = self.nodes[p]
    if !pn.slot && pn.flex.style.display == @flex.DisplayNone {
      return true
    }
    p = pn.parent
  }
  false
}

///|
/// Node `v`, one this slot's show or each lets go: down a column (View::comes) closing its way as it leaves over as
/// long as that takes and no shorter than `ms` (View::leave), what it and what it holds bind at rest meanwhile where
/// nothing of it was said to go over a time (`ms` 0: drawn as it was, nothing of it worked out again); else, or
/// `at_once`, leaving over `ms`. Whether it is still there, leaving.
fn View::goes(self : View, v : View, ms : Double, at_once : Bool, swaps? : Bool = false) -> Bool {
  // (it and what it holds told it starts leaving before any of it is put to rest (View::rests, below))
  self.tree.tell_leaving(v.at)
  // (in what is laid out nowhere: gone at once, nothing of it left behind to fade or wait (Tree::nowhere_at); and where
  // only a transition moves it, told outside one: gone at once, no way closed, nothing left fading, transition.mbt)
  let quiet = !self.tree.transition_gate(v.at)
  if self.tree.nowhere_at(self.at) || quiet {
    if quiet {
      self.tree.answer_mark(v.at)
    }
    self.leave(v, 0.0)
    return false
  }
  if !at_once && v.live() is Some(n) {
    // (as tall as it is at this moment: on its way, where that way has it (flex's come_state), whether a frame has laid
    // it out since or not; else as it was laid out last)
    let tall = self.tree.along_now(v.at, self.tree.cause_now())
    // (nothing tall, or wide along a row: nothing to close)
    if tall < 0.5 || !self.tree.makes_way(v.at) {
      self.leave(v, ms)
      return ms > 0.0
    }
    // (a show's, where another came in the same column at the same moment: that one in its place, from as tall as this,
    // not from the nothing it set out from at this moment)
    if swaps {
      match self.tree.swapped(v, false) {
        Some(w) =>
          if w.node.alive() {
            w.slot.comes(w.node, tall, 1.0, anew=true) |> ignore
            self.leave(v, ms)
            return ms > 0.0
          }
        None => ()
      }
    }
    if self.comes(v, tall, 0.0) {
      // (as long as its way closing: on from as fast as it opened, where it was opening)
      let way = n.flex.style.come_ends - self.tree.cause_now()
      if ms <= 0.0 && n.come_wake is None {
        n.come_wake = Some(v.rests())
      }
      self.leave(v, if ms > way { ms } else { way })
      if swaps {
        self.tree.swaps.push({ slot: self, node: v, column: self.tree.column_of(v.at), at: self.tree.cause_now(), tall, going: true })
      }
      return true
    }
  }
  self.leave(v, ms)
  ms > 0.0
}

///|
/// Whether node `at` or what it holds is shared by an id (View::shared).
fn Tree::holds_shared(self : Tree, at : Int, stays_ok? : Bool = false) -> Bool {
  // (none shared at all: nothing walked)
  if self.shared_live.is_empty() {
    return false
  }
  let n = self.nodes[at]
  if n.share is Some(_) && !(stays_ok && n.share_stays) {
    return true
  }
  for ki = 0; ki < n.kids.length(); ki = ki + 1 {
    if self.holds_shared(n.kids[ki], stays_ok~) {
      return true
    }
  }
  false
}

///|
/// One a show set making or closing its way (Tree's swaps): the slot it is in, it, the column it is laid out in, the
/// moment, as tall as it was where it goes.
priv struct Swap {
  slot : View
  node : View
  column : Int
  at : Double
  tall : Double
  going : Bool
}

///|
/// The node laying out node `at` (past the slots holding it).
fn Tree::column_of(self : Tree, at : Int) -> Int {
  let mut p = self.nodes[at].parent
  while p >= 0 && self.nodes[p].slot {
    p = self.nodes[p].parent
  }
  p
}

///|
/// The one set making or closing its way (`going`) in node `v`'s column at the moment of this change, taken from the
/// swaps; those of another moment forgotten.
fn Tree::swapped(self : Tree, v : View, going : Bool) -> Swap? {
  let now = self.cause_now()
  self.swaps.retain(fn(w) { w.at == now && w.node.alive() })
  let col = self.column_of(v.at)
  // (only one next to it: one with something laid out between them is in no place of its, each making its own way)
  let mut found_i = -1
  for si = 0; si < self.swaps.length(); si = si + 1 {
    let w = self.swaps[si]
    if w.going == going && w.column == col && self.next_in_column(col, w.node.at, v.at) {
      found_i = si
      break
    }
  }
  match (if found_i >= 0 { Some(found_i) } else { None }) {
    Some(i) => Some(self.swaps.remove(i))
    None => None
  }
}

///|
/// Whether nodes `a` and `b`, laid out in column `col` (past the slots holding them), stand next to each other in it:
/// nothing of the column laid out between them that takes room (a box over what holds it, or a slot holding none such,
/// is none).
fn Tree::next_in_column(self : Tree, col : Int, a : Int, b : Int) -> Bool {
  // (each as the column's own item: the slot holding it there, or it)
  let item = fn(at : Int) {
    let mut q = at
    while q >= 0 && self.nodes[q].parent != col {
      q = self.nodes[q].parent
    }
    q
  }
  let (ia, ib) = (item(a), item(b))
  guard ia >= 0 && ib >= 0 else { return false }
  let kids = self.nodes[col].kids
  match (kids.search(ia), kids.search(ib)) {
    (Some(i), Some(j)) => {
      let (lo, hi) = if i < j { (i, j) } else { (j, i) }
      for k in (lo + 1)..<hi {
        if self.takes_room(kids[k]) {
          return false
        }
      }
      true
    }
    _ => false
  }
}

///|
/// Whether node `at` takes room in the column laying it out: a slot, as what it holds does; else unless it is over what
/// holds it.
fn Tree::takes_room(self : Tree, at : Int) -> Bool {
  let n = self.nodes[at]
  if !n.live {
    false
  } else if n.slot {
    for ki = 0; ki < n.kids.length(); ki = ki + 1 {
      if self.takes_room(n.kids[ki]) {
        return true
      }
    }
    false
  } else {
    n.flex.style.position != @flex.PositionType::Absolute
  }
}

///|
/// Node `v`, made by this slot's show down a column: in the place of one closing its way in the same column at the
/// same moment (the other of a show and its opposite: what is shown in another's place), that one let go of at once and
/// this one's way from as tall as it was, as a pick's; else its way made from nothing.
fn View::arrives(self : View, v : View) -> Unit {
  match self.tree.swapped(v, true) {
    Some(w) => {
      w.slot.leave(w.node, 0.0)
      self.comes(v, w.tall, 1.0) |> ignore
    }
    None =>
      if self.comes(v, 0.0, 1.0) {
        self.tree.swaps.push({
          slot: self,
          node: v,
          column: self.tree.column_of(v.at),
          at: self.tree.cause_now(),
          tall: 0.0,
          going: false,
        })
      }
  }
}

///|
/// Whether node `at` is laid out in its turn down a column, as tall as it comes to: not over what holds it nor grown,
/// what lays it out (past the slots holding it) a column: in a page's list's block too (what the block holds makes its
/// way as anywhere; the blocks themselves come and go as the list scrolls, at once: View::scrolls_window).
fn Tree::in_column(self : Tree, at : Int) -> Bool {
  let n = self.nodes[at]
  // (over what holds it, or as tall as the column leaves it (grown): no way of its own to make)
  if n.flex.style.position == @flex.PositionType::Absolute || n.flex.style.grow > 0.0 {
    return false
  }
  let mut p = n.parent
  while p >= 0 && self.nodes[p].slot {
    p = self.nodes[p].parent
  }
  p >= 0 && self.nodes[p].flex.style.direction == @flex.FlexDirection::Column
}

///|
/// How far it is gone, from 0 (here) to 1 (its leaving over): what reads it is told as it starts or stops leaving or
/// coming back, and goes with the clock while it does (a look fading it out, a place taking it away), from the moment
/// its cause set it going, whatever frames come between.
pub fn View::going(self : View) -> Double {
  guard self.live() is Some(n) else { return 1.0 }
  let s = match n.going {
    Some(s) => s
    None => {
      let s = @signals.signal(0, same=fn(a, b) { a == b })
      n.going = Some(s)
      s
    }
  }
  s.get() |> ignore
  if n.left_at < 0.0 && n.back_at < 0.0 {
    return 0.0
  }
  // (the clock followed through the framework's entry while it goes (View::drawn_while: leaving, not all gone yet;
  // coming back, not all back), its end read once it is there: no read of the time of the binding's own)
  let t = self.drawn_while(fn(at) {
    let f = gone_at(n, at)
    if n.left_at >= 0.0 {
      f < 1.0
    } else {
      f > 0.0
    }
  })
  gone_at(n, t)
}

///|
/// When its own leaving ends, as it was told to leave (View::leave: let go then), -1 where it is not leaving.
pub fn View::leaves_at(self : View) -> Double {
  guard self.live() is Some(n) else { return -1.0 }
  if n.left_at >= 0.0 {
    self.tree.leave_ends(self.at)
  } else {
    -1.0
  }
}

///|
/// Whether node `holder` is node `at` or holds it.
fn Tree::holds_at(self : Tree, holder : Int, at : Int) -> Bool {
  let mut i = at
  while i >= 0 {
    if i == holder {
      return true
    }
    i = self.nodes[i].parent
  }
  false
}

///|
/// Whether it is leaving, or what holds it is: no longer pressed. Its value true from the moment that starts, wherever
/// it is read (as it is drawn, in a handler). Followed by what reads it outside what is leaving (told as that starts
/// leaving and as it comes back: what View::going reads, not the clock); what is leaving down a column on a Move is at
/// rest (View::rests), what reads it there told nothing: what is to be done at that moment is View::on_leaving's.
pub fn View::leaving(self : View) -> Bool {
  guard self.live() is Some(_) else { return true }
  let mut i = self.at
  while i >= 0 {
    let n = self.tree.nodes[i]
    let s = match n.going {
      Some(s) => s
      None => {
        let s = @signals.signal(0, same=fn(a, b) { a == b })
        n.going = Some(s)
        s
      }
    }
    s.get() |> ignore
    i = n.parent
  }
  self.tree.leaving_at(self.at)
}

///|
/// Whether it is leaving, or what holds it is, now: View::leaving's answer, read without following it (what a cause's
/// handler or a set-off asks at its moment, makes nothing of any node's).
pub fn View::leaving_now(self : View) -> Bool {
  match self.live() {
    Some(_) => self.tree.leaving_at(self.at)
    None => true
  }
}

///|
/// Whether node `at` takes no press: it, or what holds it, leaving or said to take none (View::presses).
fn Tree::pressless_at(self : Tree, at : Int) -> Bool {
  // (under the topmost modal layer, not in it: none)
  !self.allows_at(at) || self.pressless_own_at(at)
}

///|
/// Whether a wheel turned over node `at` is kept from it: as a press is (Tree::pressless_at), but under the topmost
/// modal layer where that layer lets the wheel through (View::wheel_passes): a popover that leaves the page under it to
/// scroll while it stays open, its presses outside it and its keys still its own. An old frame's modal layer over it
/// keeps it as ever.
fn Tree::wheelless_at(self : Tree, at : Int) -> Bool {
  if self.pressless_own_at(at) {
    return true
  }
  if self.allows_at(at) {
    return false
  }
  match self.modal_top() {
    Some(m) if self.nodes[m.at].wheel_passes => {
      let under = self.held_under_now()
      under > -2 && self.stack_at(at) <= under
    }
    _ => true
  }
}

///|
/// Whether node `at` or what holds it is leaving, said to take no press or left out of its row (View::drops: laid out
/// nowhere), whatever a modal layer says of it.
fn Tree::pressless_own_at(self : Tree, at : Int) -> Bool {
  let len = self.nodes.length()
  let mut i = at
  while i >= 0 && i < len {
    let n = self.nodes.unsafe_get(i)
    // (in its bones: not there yet, View::bones)
    if n.left_at >= 0.0 || n.inert || n.out || n.bones != 0L {
      return true
    }
    i = n.parent
  }
  false
}

///|
/// Whether node `at` is held from the root down: it and each that holds it held by another up to the root. A node put by
/// (View::park) and what it holds are not, till it is taken in again (View::take_in): none of it is in the scene, laid
/// out, placed, drawn, pressed, focused or read out, by nothing but its not being reached from the root.
/// Nor is a shared node's old copy on its flight (Tree::paired takes it out of what held it): its flight draws it
/// where the flight is, and of the tree's it has no place to answer with.
fn Tree::held_from_root(self : Tree, at : Int) -> Bool {
  let mut i = at
  while i > 0 {
    i = self.nodes[i].parent
  }
  i == 0
}

///|
/// Whether node `at` or what holds it is left out of its row as it was last laid out (View::drops): none of it in the
/// scene, nothing of it drawn, pressed, read out or found where it is.
fn Tree::out_at(self : Tree, at : Int) -> Bool {
  let mut i = at
  while i >= 0 {
    if self.nodes[i].out {
      return true
    }
    i = self.nodes[i].parent
  }
  false
}

///|
/// Whether node `id` is leaving, or what holds it is (drawn on its way out, pressed no more: View::leaving), as the
/// tree is now; a node let go of, not.
pub fn Tree::leaving(self : Tree, id : NodeId) -> Bool {
  if id.at < 0 || id.at >= self.nodes.length() {
    return false
  }
  let n = self.nodes[id.at]
  n.live && n.gen == id.gen && self.leaving_at(id.at)
}

///|
fn Tree::leaving_at(self : Tree, at : Int) -> Bool {
  let mut i = at
  while i >= 0 {
    if self.nodes[i].left_at >= 0.0 {
      return true
    }
    i = self.nodes[i].parent
  }
  false
}

///|
/// When node `at`'s leaving or coming back ends (-1: neither): its leaving no sooner than the moves it holds that hold
/// it are over (View::moved_by's `holds_leaving`), each as it ends at the size it is laid out.
fn Tree::leave_ends(self : Tree, at : Int) -> Double {
  let n = self.nodes[at]
  if n.left_at >= 0.0 {
    let mut end = n.left_at + n.span
    if self.leave_holders.length() > 0 {
      self.leave_holders.retain(fn(id) { self.alive_id(id) && self.nodes[id.at].moved_holds is Some(_) })
      for id in self.leave_holders {
        let m = self.nodes[id.at]
        guard m.moved_holds is Some(ends) && self.holds_at(at, id.at) else { continue }
        let e = @signals.untracked(fn() { ends(m.flex.width, m.flex.height) })
        if e > end {
          end = e
        }
      }
    }
    end
  } else if n.back_at >= 0.0 {
    n.back_at + n.back_from * n.span
  } else {
    -1.0
  }
}

///|
/// Whether anything reads the clock (a look by the time, a node leaving whose look reads how far it is gone): each
/// frame draws something new as the clock goes, so what hosts the tree draws them one after another; else nothing
/// moves, and at most a moment is waited for (Tree::wake).
pub fn Tree::clock_read(self : Tree) -> Bool {
  // (what goes by steps asks for no frames of its own: its next step is a moment woken for, Tree::wake; what it
  // changes that shows asks as any change does)
  self.clock.watched_awake()
}

///|
/// The soonest moment anything is due (a leaving or coming back ending, a step), if anything is: what hosts the tree
/// has a frame drawn then.
pub fn Tree::wake(self : Tree) -> Double? {
  let mut soonest : Double? = None
  for d in self.timeline {
    let at = self.due_at(d)
    if at >= 0.0 {
      soonest = match soonest {
        Some(s) if s <= at => Some(s)
        _ => Some(at)
      }
    }
  }
  soonest
}

///|
/// Where the soonest due entry on the timeline was asked (Tree::wake), including `later` timers; "" if unnamed.
pub fn Tree::wake_by(self : Tree) -> String {
  let mut soonest = -1.0
  let mut by = ""
  for d in self.timeline {
    let at = self.due_at(d)
    if at >= 0.0 && (soonest < 0.0 || at < soonest) {
      soonest = at
      by = match d {
        Once(o, _) => o.by
        _ => ""
      }
    }
  }
  by
}

///|
/// How many retired parked nodes are currently queued in `parked_garbage` awaiting deferred slot recycling
/// (`Tree::drain_parked_garbage`), allowing tests to observe eviction separately from final recycling (`work.let_go`).
pub fn Tree::parked_retired_count(self : Tree) -> Int {
  self.parked_garbage.length()
}

///|
fn Tree::timeline_owner_set(self : Tree, live : Ref[Bool], owner : NodeId) -> Unit {
  // Zero production overhead: timer owner tracking is recorded only when `sources=true` (under `Tester`).
  guard self.sources else { return }
  let book = self.rest_book()
  if book.timeline_owners.length() >= book.timeline_retain_at {
    book.timeline_owners.retain(fn(e) { e.0.val })
    let doubled = book.timeline_owners.length() * 2
    book.timeline_retain_at = if doubled > 32 { doubled } else { 32 }
  }
  book.timeline_owners.push((live, owner))
}

///|
fn Tree::timeline_owner_of(self : Tree, live : Ref[Bool]) -> NodeId? {
  guard self.rest_book_opt() is Some(book) else { return None }
  for e in book.timeline_owners {
    if physical_equal(e.0, live) {
      return Some(e.1)
    }
  }
  None
}

///|
/// How many live timeline entries (including `later=true`) are owned by `root` or any descendant of `root`.
/// Works both while `root` is mounted and while `root` is parked (`parent == -1`).
/// Note: timer owner tracking (`Once`/`Holds`/`Steps`) is recorded only when `sources=true` (e.g. under `Tester`).
pub fn Tree::subtree_timeline_count(self : Tree, root : View) -> Int {
  guard root.alive() else { return 0 }
  let rid = root.id()
  let mut count = 0
  for d in self.timeline {
    if self.due_at(d) < 0.0 {
      continue
    }
    let owner : NodeId? = match d {
      Leaves(id, _) => Some(id)
      Once(o, _) => self.timeline_owner_of(o.live)
      Holds(h, _) => self.timeline_owner_of(h.live)
      Steps(s, _) => self.timeline_owner_of(s.live)
    }
    match owner {
      Some(oid) if self.holds(rid, oid) => count = count + 1
      _ => ()
    }
  }
  count
}

///|
/// Callsite strings (`by`) of live timeline entries (including `later=true`) owned by `root` or its descendants.
/// Note: timer owner tracking (`Once`/`Holds`/`Steps`) is recorded only when `sources=true` (e.g. under `Tester`).
pub fn Tree::subtree_timeline_bys(self : Tree, root : View) -> Array[String] {
  guard root.alive() else { return [] }
  let rid = root.id()
  let out : Array[String] = []
  for d in self.timeline {
    if self.due_at(d) < 0.0 {
      continue
    }
    let (owner, by) : (NodeId?, String) = match d {
      Leaves(id, _) => (Some(id), "")
      Once(o, _) => (self.timeline_owner_of(o.live), o.by)
      Holds(h, _) => (self.timeline_owner_of(h.live), "")
      Steps(s, _) => (self.timeline_owner_of(s.live), "")
    }
    match owner {
      Some(oid) if self.holds(rid, oid) => out.push(by)
      _ => ()
    }
  }
  out
}

///|
/// Which timer the soonest due is (Tree::wake_waited): where it was said, for a timer said once (View::at_moment's
/// caller); "" for the rest. What tells one that keeps saying itself again from others that each come once.
pub fn Tree::wake_waited_by(self : Tree) -> String {
  let mut soonest = -1.0
  let mut by = ""
  for d in self.timeline {
    let at = match d {
      Steps(s, _) => if s.live.val && s.k < s.count { stepped_at(s, s.count - 1) } else { -1.0 }
      Once(o, _) if o.later => -1.0
      Holds(h, _) if h.later => -1.0
      _ => self.due_at(d)
    }
    if at >= 0.0 && (soonest < 0.0 || at < soonest) {
      soonest = at
      by = match d {
        Once(o, _) => o.by
        _ => ""
      }
    }
  }
  by
}

///|
/// The moment the last of what is said `later` came due (View::at_moment's `f`, View::holds_for's end), or -1e9 none:
/// what only the clock brings while it is seen (a count's next second, a time on screen run out), as an old view's wait
/// said `later` is, told apart so from what a cause sets going (ui's Tester::clock_came).
pub fn Tree::clock_brought(self : Tree) -> Double {
  self.clock_came_at
}

///|
/// The soonest moment what is yet to be done is done with, if anything is: a leaving or coming back ending, a moment's
/// `f` not said `later` (View::at_moment), what goes by steps at its last step (View::steps: a stretch, its steps all
/// done by then; Tree::wake still each step's). What a test's run goes on to and is not idle before (an old view's wake,
/// Ctx::wake_in, as it is). Not what is said `later`, nor a wait drawn by a cycle (View::cycle: no end of its own).
pub fn Tree::wake_waited(self : Tree) -> Double? {
  let mut soonest : Double? = None
  for d in self.timeline {
    let at = match d {
      Steps(s, _) => if s.live.val && s.k < s.count { stepped_at(s, s.count - 1) } else { -1.0 }
      Once(o, _) if o.later => -1.0
      Holds(h, _) if h.later => -1.0
      _ => self.due_at(d)
    }
    if at >= 0.0 {
      soonest = match soonest {
        Some(s) if s <= at => Some(s)
        _ => Some(at)
      }
    }
  }
  soonest
}

///|
/// The moment of the event being handled (Tree::event), if one is: what it does is of that moment, taken once.
pub fn Tree::moment(self : Tree) -> Double? {
  if self.cause_at >= 0.0 {
    Some(self.cause_at)
  } else {
    None
  }
}

///|
/// The time now, as a change is told (the host's, else the clock's).
fn Tree::time_now(self : Tree) -> Double {
  match self.time {
    Some(f) => f()
    None => self.logic
  }
}

///|
/// An event from outside handled at `at` (its own time) by `f`: what had ended by then settled first, `f` run outside
/// any tracking as one change with `at` as its cause's moment (what it shows or lets go, it does as of then).
pub fn Tree::event(self : Tree, at : Double, f : () -> Unit) -> Unit {
  self.event_said(at, fn() {  }, f)
}

///|
/// An input from outside (a press, a wheel, a back gesture) handled at `at` by `f`, as Tree::event takes an event, the
/// tree brought to its moment first outside its batch (Tree::event_said's `brings`): what `f` reaches is where the frame
/// of that moment draws it.
pub fn Tree::input(self : Tree, at : Double, f : () -> Unit) -> Unit {
  self.event_said(at, fn() {  }, f, brings=true)
}

///|
/// The tree whose outer `Tree::event_said` is currently executing (None outside `event_said`).
// kept across runs: saved and restored around Tree::event_said
let active_event_tree : Ref[Tree?] = Ref(None)

///|
/// One event at `at` whose own facts (`said`: what it came by, as a host says it) are so as of its moment: what was due
/// by then done first (seeing what was so before it), then `said` committed and told (what follows it brought to it,
/// the event's moment their cause), then `f` taken as Tree::event takes it, finding things as they are with it. Inside
/// another event, both in that one's, as one change.
///
/// An input (`brings`: a pointer's, a wheel's, a back gesture's; ui's view_event `input`) finds the tree brought to its
/// moment between `said` and `f`, outside both batches (Tree::bring_to), as a frame lays it out: what that layout tells
/// (a list's slots set, read by bindings through what is worked out of them) is told and laid out in it, not marked in
/// `f`'s batch and left there while `f` finds what it reaches (a row 120 lower than drawn, an input 88 ms after the
/// last frame, 2026-11-12). A key and words typed bring nothing of their own (press_stays_ways_test's Page Down).
///
/// `more`: true for intermediate samples of a coalesced touch/pointer move batch. Commits modal eligibility and records
/// `sight_owe(at)` (and `batch_owed_at` if motion causes are active), while deferring `withins_settled`, `settle_now`,
/// `hand_now`, `sights_now`, and trailing `withins_owed_now` until the final sample (`more=false`), a mid-batch
/// `@view.transition`, or the next frame.
pub fn Tree::event_said(self : Tree, at : Double, said : () -> Unit, f : () -> Unit, brings? : Bool = false, more? : Bool = false) -> Unit {
  // (in an event already: its moment, settled as it began)
  if self.cause_at >= 0.0 {
    @signals.start_batch()
    @signals.untracked(said)
    @signals.untracked(f)
    @signals.end_batch()
    return
  }
  let prev_active = active_event_tree.val
  active_event_tree.val = Some(self)
  let passes_was = self.work.passes
  self.in_events += 1
  // (what the changes before it at its moment owe, settled before it finds anything)
  self.withins_owed_now()
  self.settle(at)
  let was = self.cause_at
  self.cause_at = at
  self.committing += 1
  // (its facts told before it is taken: what is bound to them so as it is found)
  @signals.start_batch()
  @signals.untracked(said)
  @signals.end_batch()
  if brings {
    self.bring_to(at)
  }
  @signals.start_batch()
  @signals.untracked(f)
  @signals.end_batch()
  self.committing -= 1
  self.modals_settled(withins=!more)
  // (what waits for it committed whole, each a change of its own of this moment, in order)
  while self.afters.length() > 0 {
    let next = remove_run(self.afters, 0)
    self.committing += 1
    @signals.start_batch()
    @signals.untracked(next)
    @signals.end_batch()
    self.committing -= 1
    self.modals_settled(withins=!more)
  }
  // (what was let go of and made in it with one id paired, as it is committed whole: shared.mbt)
  if was < 0.0 {
    self.pairs_now()
  }
  self.cause_at = was
  self.change_ended()
  // (where things stand once it is told whole, for the next change: Tree::settle_after_change)
  if was < 0.0 {
    if !more {
      self.settle_now(at)
      self.hand_now()
    } else if self.moves_causes > 0 || self.before_causes > 0 {
      self.batch_owed_at = at
    }
    // (what the page's lists have in sight owed as of this change, an input's or data's: not a binding's the clock or a
    // frame's laying out told (Tree::at_cause's), nor the one that tells it)
    if !self.sights_telling {
      self.sight_owe(at)
    }
    if !more {
      self.sights_now()
    }
  }
  // (and what a change told in it as it was laid out left owed, as it ends: what follows finds it settled)
  if !more {
    self.withins_owed_now()
  }
  self.in_events -= 1
  active_event_tree.val = prev_active
  if was < 0.0 {
    self.event_passes_counted(self.work.passes - passes_was)
  }
}

///|
fn Tree::eager_settle(self : Tree) -> Bool {
  self.before_causes > 0 ||
  (self.moves_causes > 0 && (self.transitions_only_set == 0 || self.answer_unsettled))
}

///|
fn Tree::has_settle_work(self : Tree) -> Bool {
  self.layout_due ||
  !self.places_due.is_empty() ||
  !self.looks_due.is_empty() ||
  self.order_due ||
  !self.bindings_due.is_empty() ||
  !self.pulls_marked.is_empty()
}

///|
fn Tree::mark_unsettled(self : Tree, at : Double) -> Unit {
  if self.gone || self.last_w <= 0.0 || self.standing {
    return
  }
  if !self.has_settle_work() {
    self.scrolls_shown_at(at)
    return
  }
  if at > self.unsettled_at {
    self.unsettled_at = at
  }
  self.unsettled_clean = true
}

///|
fn Tree::clear_unsettled(self : Tree) -> Unit {
  self.unsettled_clean = false
  self.answer_unsettled = false
  self.unsettled_at = -1.0
  self.batch_owed_at = -1.0
}

///|
fn Tree::settle_unsettled_layout_now(self : Tree) -> Unit {
  if self.gone || self.standing || self.laying || self.last_w <= 0.0 || self.unsettled_at < 0.0 || !self.unsettled_clean {
    return
  }
  let at = self.unsettled_at
  self.clear_unsettled()
  let saved_bindings = self.bindings_due.copy()
  clear_bounds(self.bindings_due)
  let saved_pulls = self.pulls_marked.copy()
  clear_bounds(self.pulls_marked)
  let saved_after = self.after_bindings.copy()
  clear_runs(self.after_bindings)
  let cause_was = self.cause_at
  self.cause_at = at
  self.settle_layout_at(at)
  self.cause_at = cause_was
  self.bindings_due.append(saved_bindings)
  self.pulls_marked.append(saved_pulls)
  self.after_bindings.append(saved_after)
  if !self.bindings_due.is_empty() || !self.pulls_marked.is_empty() {
    self.due = true
  }
}

///|
fn Tree::ways_going_at(self : Tree, at : Double) -> Bool {
  self.ways_end() > at || self.clock_read()
}

///|
/// Phase 2 of deferred EachKept eviction: finish slot/flex/host cleanup for retired parked nodes on an idle frame or
/// `Tree::dispose`.
fn Tree::drain_parked_garbage(self : Tree) -> Unit {
  if self.parked_garbage.is_empty() {
    return
  }
  let garbage = self.parked_garbage
  self.parked_garbage = []
  for entry in garbage {
    let (at, gen) = entry
    if at < 0 || at >= self.nodes.length() {
      continue
    }
    let n = self.nodes[at]
    if n.gen != gen || n.live {
      continue
    }
    if !n.leavings.is_empty() {
      clear_runs(n.leavings)
    }
    if !n.backs.is_empty() {
      clear_runs(n.backs)
    }
    n.leave_told = false
    n.on_press = None
    n.on_double_press = None
    n.on_step = None
    n.top_row = false
    n.moves_window = false
    n.on_menu = None
    self.buttons_clear_at(at)
    n.on_wheel = None
    n.on_key = None
    n.on_back = None
    n.on_back_step = None
    n.on_forward = None
    n.on_forward_step = None
    n.forward_when = None
    n.said = None
    n.said_hidden = false
    if n.quiet_cycles {
      self.quiet_cycles_delta(-1)
      n.quiet_cycles = false
    }
    n.bone_whole = false
    n.cut = false
    n.pressed_cell = None
    n.pointed_cell = None
    n.ground_read = 0
    n.ground_over_read = 0
    n.on_pointer_moved = None
    n.pointed_in_cell = None
    n.focusable = false
    n.focus_keys = 0
    n.focus_tab = true
    n.tab_by_stop = false
    n.input_cell = None
    n.cursor = None
    n.as_ground = false
    n.beside = None
    n.beside_last = None
    n.beside_slide = None
    n.beside_unplaced = false
    n.beside_point = None
    n.beside_piece = None
    n.focused_cell = None
    n.row_cell = None
    n.grow_said = false
    n.focus_shown_cell = None
    n.size_cell = None
    n.size_seen = false
    n.shows = None
    n.shows_across = false
    n.shows_room = None
    n.claims = None
    n.claims_from = None
    n.bounds_input = false
    n.tucked_under = None
    n.drawn_clear = None
    n.bar_near = 0.0
    n.bar_across = false
    n.points = false
    n.points_said = false
    n.bar_near_cell = None
    n.on_drag = None
    n.drags_whole = false
    n.drag_captures = false
    n.drag_said = n.drag_said + 1
    n.takes = None
    n.flex.measure = None
    n.flex.room = false
    n.flex.children_cut(0)
    n.flex.holds_gone = false
    n.content = None
    n.let_go_held()
    self.removed.push({ at, gen })
    self.free.push(at)
    self.work.let_go = self.work.let_go + 1
  }
  self.draws_rev = self.draws_rev + 1
  self.draws_any_rev = self.draws_any_rev + 1
  self.hits_bump()
}

///|
/// Once the change under way is told whole (a signal set outside, a batch of them, an event, a moment come on the
/// timeline): where things stand then laid out and placed, where something asks (View::laid_before_causes), so that
/// the next change, whenever it comes and whether a frame is drawn first or not, finds them placed as this one left
/// them: what moves from there for that change's cause goes from there. Asked once for each change.
fn Tree::settle_after_change(self : Tree, at : Double) -> Unit {
  // (what laying out and placing things itself tells, its clock set to the change's moment and back, no change of its
  // own to settle after)
  if (self.before_causes <= 0 && self.moves_causes <= 0) || self.standing {
    return
  }
  // (of the change's own moment: the latest told in it)
  self.settle_at = if self.settle_asked && self.settle_at > at { self.settle_at } else { at }
  if self.settle_asked {
    return
  }
  self.settle_asked = true
  @signals.after_flush(fn() {
    self.settle_asked = false
    // (inside an event or a moment's change: done as that one ends, Tree::event_said, Tree::advance_loop; told as a
    // frame or an input's bringing lays the tree out: that pass lays out and places what it told, Tree::brought)
    if self.committing > 0 || self.cause_at >= 0.0 || self.standing || self.laying {
      return
    }
    self.settle_now(self.settle_at)
  })
}

///|
/// Where things stand as of `at` laid out and placed now, where something asks (View::laid_before_causes): what was told
/// worked out, laid out and placed as a frame would, nothing drawn.
fn Tree::settle_now(self : Tree, at : Double) -> Unit {
  self.batch_owed_at = -1.0
  if self.standing || self.last_w <= 0.0 {
    return
  }
  if self.eager_settle() {
    self.settle_layout_at(at)
    return
  }
  if self.moves_causes > 0 {
    self.settle_bindings_at(at)
  }
}

///|
/// Lightweight event-end settlement for `View::laid_before_moves` under `View::transitions_only`: drains pending
/// property bindings (`bindings_due` / `pulls_marked` / `after_bindings`) without touching `clock`/`beat` or running
/// `@flex.compute` / text measurement / `Tree::place`, then marks the tree unsettled if layout or placing remains due.
fn Tree::settle_bindings_at(self : Tree, at : Double) -> Unit {
  self.batch_owed_at = -1.0
  if self.standing || self.last_w <= 0.0 {
    return
  }
  if !self.bindings_due.is_empty() || !self.pulls_marked.is_empty() || !self.after_bindings.is_empty() {
    self.standing = true
    @signals.untracked(fn() {
      let t_bound = if self.bindings_timing == 0 { self.part_began() } else { -1.0 }
      self.bindings_timing += 1
      self.pull()
      self.draining += 1
      let mut i = 0
      while i < self.bindings_due.length() {
        let b = self.bindings_due[i]
        if b.queued {
          (b.run)()
        }
        i = i + 1
      }
      self.draining -= 1
      clear_bounds(self.bindings_due)
      compact_live_marked_bounds(self.pulls_marked)
      self.after_bindings_run()
      self.bindings_timing -= 1
      self.part_ended("tree bindings", t_bound)
      if self.order_due {
        self.order_due = false
        self.order_again()
        self.work.orders = self.work.orders + 1
        self.drawn_due = true
      }
    })
    self.standing = false
    self.change_ended()
  } else if self.order_due {
    self.order_due = false
    self.order_again()
    self.work.orders = self.work.orders + 1
    self.drawn_due = true
  }
  if self.has_settle_work() {
    self.marked()
    self.mark_unsettled(at)
  } else {
    self.scrolls_shown_at(at)
    self.clear_unsettled()
  }
}

///|
fn Tree::settle_layout_at(self : Tree, at : Double) -> Unit {
  self.batch_owed_at = -1.0
  if self.standing || self.last_w <= 0.0 {
    return
  }
  if !self.has_settle_work() {
    // (nothing laid out again: what it holds stands where it was placed, its column where it is now (the hand moved it))
    self.scrolls_shown_at(at)
    self.clear_unsettled()
    return
  }
  self.standing = true
  self.work.settles = self.work.settles + 1
  let passes_was = self.work.passes
  let shown = self.clock.untracked()
  @signals.untracked(fn() {
    self.clock_to(at, beat=true)
    self.pull()
    self.due = true
    self.pass_via = 3
    self.laid_out(at)
  })
  if shown != at {
    @signals.untracked(fn() {
      self.clock_to(shown, beat=true)
    })
  }
  self.standing = false
  self.clear_unsettled()
  if self.work.passes > passes_was {
    if self.advancing {
      self.withins_restore_due = true
    } else {
      self.withins_restored()
    }
  }
  // (what the bindings it ran asked for, a change told outside every event so ending: Tree::change_ended)
  self.change_ended()
}

///|
/// `f` done once the event being taken now is committed whole (what it told brought about: nodes shown, gone, made anew,
/// a modal layer opened), as a change of its own of that moment; taken in none, now.
fn Tree::after_event(self : Tree, f : () -> Unit) -> Unit {
  if self.cause_at >= 0.0 {
    self.afters.push(f)
  } else {
    f()
  }
}

///|
/// An event from outside about to be handled at `at` (its own time): the tree advanced to it first (Tree::advance).
pub fn Tree::settle(self : Tree, at : Double) -> Unit {
  self.advance(at)
}

///|
/// What is due at a moment of its own (Tree::advance): a node's leaving or coming back ending; a step of what goes by
/// steps. Each with its place in the order told.
enum Due {
  Leaves(NodeId, Int)
  Steps(Stepper, Int)
  Once(Once, Int)
  Holds(Hold, Int)
}

///|
/// What holds from each event till `ms` after it (View::holds_for): whether it holds now (`on`, told as it starts and
/// as it ends), the moment it ends (`until`, set again in place by each event: its one due on the timeline, there exactly
/// while it is not -1); `live` while its node is.
priv struct Hold {
  ms : Double
  on : @signals.Signal[Bool]
  mut until : Double
  live : Ref[Bool]
  /// not waited for (View::holds_for's `later`)
  later : Bool
}

///|
/// Something to be done once at a moment (View::at_moment): `f`, at `at`, if still `live`.
priv struct Once {
  at : Double
  f : () -> Unit
  live : Ref[Bool]
  /// not waited for (View::at_moment's `later`)
  later : Bool
  /// where it was said (View::at_moment's caller): which timer it is (Tree::wake_waited_by)
  by : String
}

///|
/// What goes by steps (View::steps): `step` run with each step's number and moment, at the one clock's ticks at
/// `per_second` from tick `first`, `count` of them, `k` taken; stopped (`live`), no more.
priv struct Stepper {
  /// the tick of the one clock its first step is at (its rate's ticks from the clock's 0, which a host's monotonic
  /// clock puts hours back: Int64; the first after its cause)
  first : Int64
  per_second : Int
  count : Int
  mut k : Int
  step : (Int, Double) -> Unit
  live : Ref[Bool]
}

///|
/// When `d` is due (-1: no more: let go, stopped, done).
fn Tree::due_at(self : Tree, d : Due) -> Double {
  match d {
    Leaves(id, _) => {
      let n = self.nodes[id.at]
      if n.live && n.gen == id.gen {
        self.leave_ends(id.at)
      } else {
        -1.0
      }
    }
    Steps(s, _) =>
      if s.live.val && s.k < s.count {
        stepped_at(s, s.k)
      } else {
        -1.0
      }
    Once(o, _) => if o.live.val { o.at } else { -1.0 }
    Holds(h, _) => if h.live.val && h.until >= 0.0 { h.until } else { -1.0 }
  }
}

///|
/// What was due by `live` (View::at_moment, View::steps), called off or run out: taken off the timeline at once, what
/// it would have done let go with it (nothing of it held till the clock next comes by).
fn Tree::unschedule(self : Tree, live : Ref[Bool]) -> Unit {
  self.timeline.retain(fn(d) {
    match d {
      Steps(s, _) => !physical_equal(s.live, live)
      Once(o, _) => !physical_equal(o.live, live)
      Holds(h, _) => !physical_equal(h.live, live)
      Leaves(_, _) => true
    }
  })
}

///|
/// How many things are due on its timeline (each held till it is done or called off).
pub fn Tree::due_count(self : Tree) -> Int {
  self.timeline.length()
}

///|
/// Node `id`'s leaving or coming back ending, due in its turn (once).
fn Tree::due_leaving(self : Tree, id : NodeId) -> Unit {
  for d in self.timeline {
    if d is Leaves(i, _) && i == id {
      return
    }
  }
  self.timeline.push(Leaves(id, self.told))
  self.told = self.told + 1
}

///|
/// The tree's logic advanced to `upto`: what is due by then done one at a time, in the order of the moments it is due
/// at (of those due together, the first told first), each as of its moment (its cause's, for what it does): a leaving
/// over let go, a coming back done, a step of what goes by steps taken (each of them, none skipped, none run as a
/// larger one). What one does that is due by `upto` too (a cleanup setting another leaving, a step's count) is done in
/// its turn. Frames, inputs and the host's calls each advance it to their moment and no further: how often they come
/// changes nothing of what it does.
pub fn Tree::advance(self : Tree, upto : Double) -> Unit {
  self.advance_logic(upto)
  self.advance_clock(upto)
}

///|
/// What was due before a new change, committed before that change reads or writes anything. The drawing clock is
/// told separately so a structure can tell it together with its own change (Tree::at_cause).
fn Tree::advance_logic(self : Tree, upto : Double) -> Unit {
  // (what the changes of the moment it was at owe, settled as of it before anything of a later one)
  if upto > self.logic && !self.advancing {
    self.withins_owed_now()
  }
  // (one thing due at a time, all it does committed before the next is chosen: asked again while one is being done (a
  // structure it changed committing), the loop doing it goes on from where it is once that one is done)
  if self.advancing {
    return
  }
  self.advancing = true
  self.advance_loop(upto)
  self.advancing = false
  // (where its logic now stands: what is said next is of this moment, not of the last frame; what is drawn is drawn
  // at no moment before it)
  if upto > self.logic {
    self.logic = upto
  }
  if self.withins_restore_due {
    self.withins_restore_due = false
    self.withins_restored()
  }
}

///|
fn Tree::advance_clock(self : Tree, upto : Double) -> Unit {
  if !self.advancing && upto > self.clock.untracked() {
    self.at(upto)
  }
}

///|
/// How many `Once` items newly scheduled during one `advance_loop` at the same moment may run before breaking a
/// same-moment re-scheduling cycle.
let advance_same_moment_most : Int = 256

///|
fn Tree::advance_loop(self : Tree, upto : Double) -> Unit {
  // (a moment whose last change was to be settled with the next of it, that next gone before it came due: settled as
  // the loop ends)
  let mut owed = -1.0
  let loop_start_told = self.told
  let mut last_resched_at = -1.0
  let mut same_resched = 0
  while true {
    let mut next = -1
    let mut next_at = 0.0
    let mut next_seq = 0
    let mut i = 0
    while i < self.timeline.length() {
      let d = self.timeline[i]
      let at = self.due_at(d)
      if at < 0.0 {
        self.timeline.remove(i) |> ignore
        continue
      }
      let seq = match d {
        Leaves(_, s) => s
        Steps(_, s) => s
        Once(_, s) => s
        Holds(_, s) => s
      }
      if d is Once(_, _) && seq >= loop_start_told && at == last_resched_at && same_resched >= advance_same_moment_most {
        i = i + 1
        continue
      }
      if at <= upto && (next < 0 || at < next_at || (at == next_at && seq < next_seq)) {
        next = i
        next_at = at
        next_seq = seq
      }
      i = i + 1
    }
    if next < 0 {
      // (what came due taken out of it: let go of, not kept in its slots past its end)
      self.timeline.release_unused(placeholder=due_gone)
      if owed >= 0.0 {
        self.withins_settled()
        self.settle_now(owed)
        self.hand_now()
        self.sights_now()
      }
      return
    }
    if self.batch_owed_at >= 0.0 {
      let batch_at = self.batch_owed_at
      self.batch_owed_at = -1.0
      self.settle_now(batch_at)
      // (what settling ran may have scheduled or called off timeline work: re-select from the updated timeline)
      continue
    }
    let d = self.timeline[next]
    match d {
      Once(_, seq) if seq >= loop_start_told =>
        if next_at == last_resched_at {
          same_resched += 1
        } else {
          last_resched_at = next_at
          same_resched = 1
        }
      _ => ()
    }
    let was = self.cause_at
    self.cause_at = next_at

    // (one change, committed whole at its moment before what it said of modal layers is told: Tree::modals_settled)
    self.committing += 1
    match d {
      Leaves(id, _) => {
        self.timeline.remove(next) |> ignore
        let n = self.nodes[id.at]
        if n.left_at >= 0.0 {
          if n.parent >= 0 {
            @signals.untracked(fn() { self.handle(n.parent).drop({ tree: self, at: id.at, gen: id.gen }) })
          }
        } else {
          n.back_at = -1.0
          told_going(n)
        }
      }
      Once(o, _) => {
        self.timeline.remove(next) |> ignore
        o.live.val = false
        if o.later {
          self.clock_came_at = next_at
        }
        @signals.start_batch()
        @signals.untracked(fn() { (o.f)() })
        @signals.end_batch()
        // (a change at its moment (View::at_moment's): what the page's lists have in sight owed as of then)
        self.sight_owe(next_at)
      }
      Holds(h, _) => {
        self.timeline.remove(next) |> ignore
        h.until = -1.0
        if h.later {
          self.clock_came_at = next_at
        }
        @signals.start_batch()
        h.on.set(false)
        @signals.end_batch()
      }
      Steps(s, _) => {
        let k = s.k
        s.k = s.k + 1
        @signals.start_batch()
        @signals.untracked(fn() { (s.step)(k, next_at) })
        @signals.end_batch()
      }
    }
    self.committing -= 1
    // (another due at this same moment: where things stand under the pointer and once all of it is told worked out
    // once, after the last of them, as of the moment: nothing can come between two changes of one moment to read where
    // things stood after the first)
    let same_next = was < 0.0 && self.due_at_too(next_at)
    owed = if same_next { next_at } else { -1.0 }
    self.modals_settled(withins=!same_next)
    if was < 0.0 {
      self.pairs_now()
    }
    self.cause_at = was
    self.change_ended()
    // (the last change of its moment told: what waited for it done, as of the moment, before where things stand is
    // worked out: Tree::moment_goes_on)
    if !same_next {
      self.moment_waits_run(next_at)
    }
    // (where things stand once it is told whole, as of its moment, for the next change: Tree::settle_after_change)
    if was < 0.0 && !same_next {
      self.settle_now(next_at)
      self.hand_now()
      self.sights_now()
    }
  }
}

///|
/// Whether the change told now is one of several due at `at`, a later one still to come (Tree::advance_loop): what is
/// worked out of all of them waits for the last (Tree::moment_waits).
fn Tree::moment_goes_on(self : Tree, at : Double) -> Bool {
  self.cause_at == at && self.due_at_too(at)
}

///|
/// What waits for the last change of the moment under way (Tree::advance_loop: another due at that same moment): a
/// page's list's set-out, so that what all the changes of one moment did to its blocks sets out as one
/// (View::scrolls_window). Kept beside the tree, not in it: only while a tree's advance_loop tells one moment's changes
/// is anything in it, run by that same loop (Tree::moment_waits_run), so no window's is ever left for another's.
let tree_moment_waits : Array[() -> Unit] = []

///|
/// `w` waits for the last change of the moment under way (Tree::moment_goes_on).
fn Tree::moment_wait_push(self : Tree, w : () -> Unit) -> Unit {
  ignore(self)
  tree_moment_waits.push(w)
}

///|
/// What waited for the last change of moment `at` (Tree::moment_goes_on), done as that change is told, at its moment.
fn Tree::moment_waits_run(self : Tree, at : Double) -> Unit {
  guard !tree_moment_waits.is_empty() else { return }
  let waits = tree_moment_waits.copy()
  tree_moment_waits.clear()
  let was = self.cause_at
  self.cause_at = at
  for w in waits {
    @signals.start_batch()
    w()
    @signals.end_batch()
  }
  self.cause_at = was
}

///|
/// Whether something on the timeline is due at `at` itself (Tree::advance_loop: another change of that same moment).
fn Tree::due_at_too(self : Tree, at : Double) -> Bool {
  for d in self.timeline {
    if self.due_at(d) == at {
      return true
    }
  }
  false
}

///|
/// When step `k` (from 0) of `s` is due: a tick of the one clock at its rate, by its number alone (a second's
/// `per_second` ticks end at the second, exactly: no step's length added up; what steps at one rate steps at the same
/// moments, whenever each began).
fn stepped_at(s : Stepper, k : Int) -> Double {
  tick_at(s.first + k.to_int64(), s.per_second)
}

///|
/// The moment of tick `n` at `per_second` a second on the one clock (its number alone: no step's length added up).
fn tick_at(n : Int64, per_second : Int) -> Double {
  (n * 1000L).to_double() / per_second.to_double()
}

///|
/// The first tick at `per_second` after `at` on the one clock: the one whose moment (tick_at, as every step's is worked
/// out) is later than `at`, none before it later too (a tick at `at` itself, worked out the same way, is not after it).
fn tick_after(at : Double, per_second : Int) -> Int64 {
  let mut n = (at * per_second.to_double() / 1000.0).floor().to_int64()
  while tick_at(n, per_second) <= at {
    n = n + 1L
  }
  while tick_at(n - 1L, per_second) > at {
    n = n - 1L
  }
  n
}

///|
/// What adds up step by step, said for a stretch from its cause's moment on the one clock (the tree's: there is no
/// clock of its own; it only asks that the clock not jump its steps in that stretch): `step` given each step's number
/// (from 0) and its moment, the clock's ticks at `per_second` a second (the first after its cause), `count` of them
/// (what it adds up is its own, kept by `step`): as the tree's logic advances (Tree::advance), each in
/// its turn, whatever frames are drawn. For what moves by adding up step after step (what a value is worked out of the
/// steps before it); a motion that is a function of the time needs none. The node's: stopped with it, or by what it
/// returns.
pub fn View::steps(self : View, per_second : Int, count : Int, step : (Int, Double) -> Unit) -> () -> Unit {
  guard self.live() is Some(_) && per_second > 0 && count > 0 else { return fn() {  } }
  let live = Ref(true)
  let tree = self.tree
  // (kept by the node while it goes: let go of as it ends, as it is called off, as the node goes, once)
  let unkeep : Ref[() -> Unit] = Ref(fn() {  })
  let stop = fn() {
    if live.val {
      live.val = false
      (unkeep.val)()
      tree.unschedule(live)
    }
  }
  unkeep.val = self.owns_while(stop)
  let last = fn(i : Int, at : Double) {
    step(i, at)
    if i == count - 1 && live.val {
      live.val = false
      (unkeep.val)()
      tree.unschedule(live)
    }
  }
  tree.timeline_owner_set(live, self.id())
  tree.timeline.push(Steps({ first: tick_after(tree.cause_now(), per_second), per_second, count, k: 0, step: last, live }, tree.told))
  tree.told = tree.told + 1
  tree.marked()
  stop
}

///|
/// A frame of `w` by `h` at the clock's time, doing what was marked: the bindings whose reads changed worked out; the
/// nodes marked laid out, and visited of them only those laid out again and what they hold (placed anew by them); the
/// nodes whose place changed (offset, opacity), each alone; the nodes whose look changed, each alone. A node's content
/// made again only as what it draws changed (its look, its size: Tree::changed); one placed or faded otherwise is
/// composed again, what it holds left as it is (Tree::composed); the order made again where what is drawn was made,
/// let go or moved among its siblings. Whether anything drawn changed.
pub fn Tree::frame(self : Tree, w : Double, h : Double, now? : Double) -> Bool {
  // (its logic advanced to `now`, what the host has come to (the clock its drawing is sampled at may be a moment ahead:
  // when the frame is to be shown, Tree::at); none given, the clock's)
  let upto = match now {
    Some(n) => n
    None => self.clock.untracked()
  }
  self.changed.clear()
  self.composed.clear()
  if self.nodes.length() == 0 || !self.nodes[0].live {
    return false
  }
  if w != self.last_w || h != self.last_h {
    let w_changed = w != self.last_w
    let h_changed = h != self.last_h
    self.last_w = w
    self.last_h = h
    let s = self.nodes[0].flex.style
    if w_changed {
      s.set_width(Pt(w))
    }
    if h_changed {
      s.set_height(Pt(h))
    }
    self.layout_marked_at(0)
    // (what follows it changed as of the frame's moment, before it is laid out)
    if w_changed && h_changed {
      @signals.start_batch()
      self.room_w.set(w)
      self.room_h.set(h)
      @signals.end_batch()
    } else if w_changed {
      self.room_w.set(w)
    } else {
      self.room_h.set(h)
    }
    // (the window's new size is the host's change, as of this frame: what a still pointer is over worked out again)
    if !self.hand_owed || upto > self.hand_owed_at {
      self.hand_owed_at = upto
    }
    self.hand_owed = true
    self.sight_owe(upto)
  }
  self.brought(upto)
  let drawn = self.drawn_due
  self.drawn_due = false
  if self.telling_due {
    self.due_frame_taken = true
  }
  drawn
}

///|
/// The tree brought to `at` (an event's moment, before it is handled: what is pressed, where things are, is the
/// tree's as of then, whatever frame came before): the clock set there, what ended by then settled, the bindings told
/// worked out, what is marked laid out, placed and looked at, the order made, as a frame does all of it (what it
/// changed for the host to draw taken by the next frame's host as its own: Tree::take_changed). Nothing laid out before
/// the tree has a size (its first frame).
pub fn Tree::bring_to(self : Tree, at : Double) -> Unit {
  if self.nodes.length() == 0 || !self.nodes[0].live {
    self.batch_owed_at = -1.0
    return
  }
  // (its logic first, to the moment, then what it draws drawn as of it (a frame to be shown later drawn ahead of it:
  // drawn again as of now, for where a press finds things), then what it marked)
  self.advance(at)
  self.batch_owed_at = -1.0
  self.clock_to(at)
  // (what the change under way set so far, and the clock, pulled into its properties: an input in a change's batch
  // finds things where they are then, nothing else told before the change ends)
  self.pull()
  if self.last_w >= 0.0 {
    self.brought(at, via=1)
    // (what that layout told in turn (a page's list's fill telling its blocks' heights to what places them), in the
    // change's batch: pulled and laid out again here, as a frame's passes lay out what its layout tells (its bindings
    // run as told there, told_passes_most of them one inside another); else a press found things where they stood
    // before it told: a block grown 154 since the frame, its slot as tall as counted then, the rows under it that much
    // higher than drawn, and the row four under the one pressed taken for it, 2026-11-12)
    let mut passes = 0
    while self.pulls_marked.length() > 0 && passes < told_passes_most {
      passes = passes + 1
      self.pull()
      self.brought(at, via=1)
    }
  }
}

///|
/// What was marked done, at the clock's now (Tree::frame, Tree::bring_to).
fn Tree::brought(self : Tree, upto : Double, via? : Int = 0) -> Unit {
  let had_unsettled = self.unsettled_at >= 0.0
  // what is due by now done (and the logic at `upto`, nothing due or not: what is said next is of then)
  self.advance(upto)
  let laying_was = self.laying
  self.laying = true
  self.pass_via = via
  // (what the changes of this moment owed of what is under the pointer: this pass lays it out and tells it)
  self.withins_owed = false
  let settling_was = self.settling_unsettled
  self.settling_unsettled = had_unsettled || self.unsettled_at >= 0.0
  self.laid_out(upto)
  self.settling_unsettled = settling_was
  self.laying = laying_was
  // (container flies_in queued while building inside by_room during layout: pair once layout has placed the node)
  if !self.in_change() && self.pairs_asked {
    let was = self.cause_at
    self.cause_at = upto
    self.pairs_now()
    self.cause_at = was
  }
  // (what was let go of in this moment's changes and paired with nothing in them let go of: shared.mbt)
  if !self.in_change() {
    self.departures_kept_go()
  }
  // (what was asked for in its layout, where it still stands: View::image_ask; in a change, as it is committed)
  if !self.in_change() {
    self.images_asked_now()
  }
  // (a binding told and left for a frame nobody was asked for (told again by every layout of the passes it is given, or
  // told where no pass is made): a fault, never drawn a frame late or not at all, nor laid out again without end; a
  // frame asked for it where faults do not stop)
  if !self.due && !self.bindings_due.is_empty() {
    fault("a binding told as the window's tree was laid out, left with no frame asked for it: told again by each of the \{told_passes_most} passes given to what a layout tells, or where none is made")
    self.marked()
  }
  // (what a change told in this frame's bindings left under a still pointer, at that change's moment)
  self.hand_now()
  self.sights_now()
  self.clear_unsettled()
  if !self.in_change() && !self.ways_going_at(upto) {
    self.drain_parked_garbage()
  }
}

///|
/// How many passes, one inside another, the bindings a layout told are given (Tree::laid_out), each laid out
/// again by what they set: one is what a list's fill taking blocks needs; more, something told by every layout it is in.
let told_passes_most : Int = 4

///|
/// How many post-layout re-entry passes (`outs_told`, `sizes_told`, `laid_waits`, `shown_now`, `holds_now`) one
/// outermost `Tree::laid_out` call may run before breaking a feedback cycle and leaving the rest for the next frame.
let laid_passes_most : Int = 64

///|
/// A hover may move the box that says it, leaving no stable state for the
/// pointer. Check for repeated states after ordinary chains have time to settle.
let pointer_passes_check : Int = 32

///|
/// Even a feedback loop that never repeats must not hold a frame forever.
let pointer_passes_most : Int = 256

///|
/// What was marked laid out and drawn at `upto`, the logic not moved: no moment's work done, nothing due run (for where
/// things are as an event finds them in the middle of its change: Tree::laid_now).
fn Tree::laid_out(self : Tree, upto : Double) -> Unit {
  if self.laid_depth == 0 {
    self.laid_passes = 0
  }
  self.laid_depth = self.laid_depth + 1
  self.laid_out_inner(upto)
  self.laid_depth = self.laid_depth - 1
}

///|
fn Tree::laid_out_inner(self : Tree, upto : Double) -> Unit {
  let w = self.last_w
  let h = self.last_h
  if !self.due {
    if !self.after_bindings.is_empty() {
      self.after_bindings_run()
    }
    // (nothing placed now: where its lists' columns are as what they hold stands placed, unless a layout under way since
    // (Tree::measured_now: a change's keys measured, a column told it reaches further) is to place it otherwise)
    if !self.layout_due && self.places_due.is_empty() {
      self.scrolls_shown_at(self.clock.untracked())
      self.clear_unsettled()
    }
    return
  }
  // (what is first due in it, for a pass said by its causes: pass_logged)
  let bound_first = if self.sources && !self.bindings_due.is_empty() { self.bindings_due[0].at } else { -1 }
  // the bindings whose reads changed since, each once, in the order they were told (what they make runs its own now,
  // what they set again marks what it marks)
  let t_bound = if self.bindings_timing == 0 { self.part_began() } else { -1.0 }
  self.bindings_timing += 1
  self.draining += 1
  let mut i = 0
  while i < self.bindings_due.length() {
    // (one run already, pulled as something asked at once: not again)
    let b = self.bindings_due[i]
    if b.queued {
      (b.run)()
    }
    i = i + 1
  }
  self.draining -= 1
  clear_bounds(self.bindings_due)
  // (those marked that ran so, no longer to be pulled; one marked in a change not ended yet still is)
  compact_live_marked_bounds(self.pulls_marked)
  self.after_bindings_run()
  self.bindings_timing -= 1
  self.part_ended("tree bindings", t_bound)
  let t_laid = self.part_began()
  // (laid out in a change holding its boxes, a host drawing a frame at once as it is told of one: those put first)
  self.boxes_flushed()
  self.flush_soft_min()
  // (what goes beside another placed by it only where anything was laid out or placed again: View::beside)
  let placing = self.layout_due || !self.places_due.is_empty()
  // (a pass is one that lays out or places something: one that only runs bindings or changes looks is none)
  if placing {
    self.work.passes = self.work.passes + 1
    if self.sources {
      self.pass_logged(upto, bound_first)
    }
  }
  if self.layout_due {
    // (what is laid out may come out another size: Tree::sizes_told)
    self.sizes_due = true
    self.layout_due = false
    // (laid out already to be read, nothing marked since: placed by that; else laid out now, what was laid out to be
    // read before it and not placed by yet placed too, Tree::measured_now)
    let gen = if self.measured_gen >= 0 {
      if self.walk_from >= 0 { self.walk_from } else { self.measured_gen }
    } else {
      let g = @flex.computes() + 1
      self.alone_laid_out()
      let root = self.nodes[0].flex
      if root.dirty || !root.p_ok || root.p_kw != w || root.p_kh != h {
        self.work.computes = self.work.computes + 1
        self.laids = self.laids + 1
        @flex.compute(root, width=w, height=h, round=false, reuse=true)
        self.layout_marks_invalidate()
      }
      if self.walk_from >= 0 && self.walk_from < g {
        self.walk_from
      } else {
        g
      }
    }
    self.measured_gen = -1
    self.walk_from = -1
    if self.nodes[0].flex.laid_out_at() >= gen {
      self.walk(0, gen, true)
    }
    // (what was laid out alone: placed by from it, where what holds it was not laid out)
    for a in self.alone_laid {
      if self.nodes[a.0].live && self.held_from_root(a.0) {
        let h = self.box_holder(a.0)
        if h < 0 || self.nodes[h].flex.laid_out_at() < gen {
          self.walk(a.0, gen, true)
        }
      }
    }
    self.alone_laid.clear()
  }
  self.part_ended("tree layout", t_laid)
  // (the words measured since this was last said, in that layout or as something asked a size: how long in all)
  if self.measured_ms > 0.0 {
    if self.timed is Some((_, took)) {
      took("tree words measured", self.measured_ms)
    }
    self.measured_ms = 0.0
  }
  let t_placed = self.part_began()
  // (placed or faded by its own: it alone composed again)
  for at in self.places_due {
    let n = self.nodes[at]
    if n.live && n.place_due {
      self.work.visited = self.work.visited + 1
      self.place(at)
    }
  }
  self.places_due.clear()
  self.hits_place_due = false
  if placing {
    // (a page's list's first row on the pixels from where it is now laid out, whatever moved: Tree::rows_placed)
    if self.rows_grid > 0.0 {
      for at in self.rows_lists {
        if self.nodes[at].live && self.nodes[at].list_rows {
          self.place(at)
        }
      }
    }
    self.besides_placed()
    if !self.margin_items.is_empty() {
      self.margins_placed()
    }
  }
  // (what changed of its look alone: its content, nothing else)
  for at in self.looks_due {
    let n = self.nodes[at]
    if n.live && n.look_due {
      self.work.visited = self.work.visited + 1
      self.made_again(at)
    }
  }
  self.looks_due.clear()
  let ordered = self.order_due
  if ordered {
    self.order_due = false
    self.order_again()
    self.work.orders = self.work.orders + 1
  }
  self.work.changes = self.work.changes + self.changed.length() + self.composed.length()
  self.part_ended("tree placing", t_placed)
  self.due = false
  // (bindings told as it was laid out (a page's list's fill giving a block put by another key: what binds the key in
  // it), told as this pass was due already, so marked for no frame: worked out, and laid out by what they set, in this
  // same pass, as were they told before it; past `told_passes_most` of them one inside another, left queued, due no more,
  // for Tree::brought to tell)
  if !self.bindings_due.is_empty() && self.told_passes < told_passes_most {
    self.told_passes = self.told_passes + 1
    self.due = true
    self.again_said(0)
    self.laid_out(upto)
    self.told_passes = self.told_passes - 1
  }
  // (what its rows left out told once all of it is laid out, and what that tells (a ⋯ saying how many) laid out in this
  // same pass: one result, the frame drawing all of it)
  if self.laid_passes < laid_passes_most && self.outs_changed {
    self.outs_told()
    if self.due && self.laid_passes < laid_passes_most {
      self.laid_passes = self.laid_passes + 1
      self.again_said(1)
      self.laid_out(upto)
    }
  }
  // (the sizes followed told once all of it is laid out, and what that tells laid out in this same pass)
  if self.laid_passes < laid_passes_most &&
    self.sizes_due &&
    self.sized.length() > 0 &&
    self.sizes_told() &&
    self.due &&
    self.laid_passes < laid_passes_most {
    self.laid_passes = self.laid_passes + 1
    self.again_said(2)
    self.laid_out(upto)
  }
  // (what waited on all of it laid out, told once now, whether any size it follows came out otherwise or not; what that
  // tells laid out in this same pass)
  if self.laid_passes < laid_passes_most && self.laid_waits.length() > 0 {
    let waits = self.laid_waits.copy()
    self.laid_waits.clear()
    self.laid_waits.release_unused(placeholder=run_gone)
    for f in waits {
      @signals.untracked(f)
    }
    if self.due && self.laid_passes < laid_passes_most {
      self.laid_passes = self.laid_passes + 1
      self.again_said(3)
      self.laid_out(upto)
    }
  }
  // (what is to be brought into sight, where all of it is laid out, before it is drawn; what that moves laid out in
  // this same pass)
  if self.laid_passes < laid_passes_most && self.shows_due.length() > 0 {
    self.shown_now()
    if self.due && self.laid_passes < laid_passes_most {
      self.laid_passes = self.laid_passes + 1
      self.again_said(4)
      self.laid_out(upto)
    }
  }
  // (what the focus has kept in sight by the column it was brought into sight by, where that column's room came out
  // another: placed so it is, in this same pass)
  if self.laid_passes < laid_passes_most &&
    self.focus_holds.length() > 0 &&
    self.holds_now() &&
    self.due &&
    self.laid_passes < laid_passes_most {
    self.laid_passes = self.laid_passes + 1
    self.again_said(5)
    self.laid_out(upto)
  }
  if ordered || self.changed.length() > 0 || self.composed.length() > 0 {
    self.drawn_due = true
  }
  // (what is under the pointer as it is placed now, View::pointer_within: told once all of it is placed, and what that
  // told marked done in this same pass, again till nothing it tells is told otherwise: what it marked all done, as one
  // change's whole)
  let pointer_needed = if self.withins_passing {
    false
  } else {
    let needed = self.pointer_again
    self.pointer_again = false
    needed
  }
  if !self.withins_passing {
    self.pointer_still_holds() |> ignore
  }
  let pointer_ready = !self.withins_passing && self.laid_passes < laid_passes_most
  if (placing || pointer_needed) && pointer_ready {
    self.pointer_pass = self.pointer_pass + 1
    self.withins_passing = true
    let mut passes = 0
    let seen = []
    while self.withins_told() && self.due {
      self.again_said(6)
      self.laid_out(upto)
      self.pointer_still_holds() |> ignore
      passes = passes + 1
      if self.pointer_cycle_seen(passes, seen) {
        break
      }
    }
    self.withins_passing = false
  } else if pointer_ready && self.bar_cols.length() > 0 && (ordered || self.changed.length() > 0 || self.bars_due) {
    // (which column's bar the pointer is along told anew as what is drawn or found there changes without anything
    // placed: an order, what bounds input, what takes it; in this same pass)
    self.pointer_pass = self.pointer_pass + 1
    self.withins_passing = true
    let mut passes = 0
    let seen = []
    while self.bars_near_told() && self.due {
      self.again_said(7)
      self.laid_out(upto)
      self.pointer_still_holds() |> ignore
      passes = passes + 1
      if self.pointer_cycle_seen(passes, seen) {
        break
      }
    }
    self.withins_passing = false
  }
  self.scrolls_shown_at(self.clock.untracked())
  self.clear_unsettled()
}

///|
/// Where each page's list's held is drawn off by its column at `t` kept as where it stood as it was laid out and placed
/// (Node's scroll_shown, View::placed_window_now): the column's own offset at the moment what it holds was placed by it.
/// Kept outside a change only: a change that brings keys to a list at its foot has it laid out reaching further (by
/// those keys as they are counted, its column at its foot that much further down) before it takes them; where what it
/// held stood as the change came is where the change found it drawn, scrolled as it was then.
fn Tree::scrolls_shown_at(self : Tree, t : Double) -> Unit {
  // (laid out inside a change (Tree::laid_now as it is told: a list at its foot laid out as far as the keys it brings are
  // counted, before it takes them): none of that drawn, where it stood as the change came kept)
  guard !self.in_change() else { return }
  for at, _ in self.lists_scrolled {
    let n = self.nodes[at]
    guard n.live && n.scroll_held >= 0 && n.scroll_held < self.nodes.length() else { continue }
    let h = self.nodes[n.scroll_held]
    match h.scroll_off {
      Some(f) if h.live => h.scroll_shown = Some(@signals.untracked(fn() { f(t) }))
      _ => ()
    }
  }
}

///|
/// The sizes followed (View::laid_size_told), all of it laid out, told as one change: whether any was told otherwise.
fn Tree::sizes_told(self : Tree) -> Bool {
  self.sizes_due = false
  let keep = []
  let told = Ref(false)
  @signals.start_batch()
  for at in self.sized {
    let n = self.nodes[at]
    guard n.live && n.size_cell is Some(_) else { continue }
    if !n.size_seen {
      n.size_seen = true
      keep.push(at)
      // (laid out nowhere, it or what holds it (View::laid_nowhere, left out of its row): no size of its own to tell
      // this time, the one it had kept, still followed, till it is laid out somewhere again, as what reads it (how far a
      // column scrolls) keeps its own)
      if !self.held_from_root(at) || self.out_at(at) {
        continue
      }
      match n.size_cell {
        Some(cell) => {
          let size = Some((n.flex.width, n.flex.height))
          if cell.untracked() != size {
            told.val = true
            cell.set(size)
          }
        }
        None => ()
      }
    }
  }
  for at in keep {
    self.nodes[at].size_seen = false
  }
  // (what was first asked as what was told was read: a node made as it was, its size followed from then on, told the
  // next time all is laid out, not forgotten)
  let n = self.sized.length()
  @signals.end_batch()
  let asked = self.sized[n:].to_owned()
  self.sized.clear()
  self.sized.append(keep)
  self.sized.append(asked)
  told.val
}

///|
/// Node `id` (`within`: that part of it, its top and its foot in its own terms, asked once all is laid out; none there,
/// all of it) brought into sight by what holds it that shows what it holds (View::shows: a column that scrolls), once
/// all of it is laid out as it is next, before that is drawn: the innermost first, each that holds it then told where
/// it is as the ones inside it moved it; one that holds it pinned over what it scrolls (a page's list's foot) asked
/// nothing, it being in sight by that. Once, at this cause (the focus come to it): nothing brings it back of itself
/// after.
pub fn Tree::show_in_sight(
  self : Tree,
  id : NodeId,
  within? : () -> (Double, Double)?,
  holds? : () -> Bool,
) -> Unit {
  self.shows_due.push((id, within.unwrap_or(fn() { None }), holds))
  self.marked()
}

///|
/// What each column keeps in sight for the focus (Tree's focus_holds), where its room came out another than it last
/// kept it in (how tall it is, what lies over its top and its foot: the keyboard, its foot grown, the window), and then
/// only: the part, not whole between what covers its ends, brought into sight by the column, as little as does it, its
/// top winning, at once in this layout (no way of its own: what took the room is no motion of the column's). A column
/// whose rows come or go, its room the same, keeps nothing: at its foot it follows its foot, what is kept going up with
/// its rows. Let go of as the focus leaves the part, the part or the column is let go of, or the hand scrolls the
/// column (View::scrolls). Whether it moved any.
fn Tree::holds_now(self : Tree) -> Bool {
  let mut moved = false
  for col in self.focus_holds.keys().to_array() {
    // (the part brought into sight by it, where in it, whether the focus is still there, the room it last kept it in)
    let (part, within, still, kept) = match self.focus_holds.get(col) {
      Some(h) => h
      None => continue
    }
    let n = self.nodes[col]
    guard n.live &&
      self.alive_id(part) &&
      @signals.untracked(still) &&
      n.shows is Some(f) &&
      n.shows_room is Some(r) else {
      self.focus_holds.remove(col)
      continue
    }
    let room = @signals.untracked(r)
    if room == kept.val {
      continue
    }
    kept.val = room
    let (vh, top_cover, foot_cover) = room
    let (_, ty, ts) = self.placed(part.at)
    let (a, b) = match @signals.untracked(within) {
      Some(w) => w
      None => (0.0, self.nodes[part.at].flex.height)
    }
    let (_, vy, vs) = self.placed(col)
    let s = if vs > 0.0 { vs } else { 1.0 }
    let top = (ty + a * ts - vy) / s
    let foot = (ty + b * ts - vy) / s
    if top >= top_cover - 0.5 && foot <= vh - foot_cover + 0.5 {
      continue
    }
    if @signals.untracked(fn() { f(top, foot) }) != 0.0 {
      moved = true
    }
  }
  moved
}

///|
/// What is to be brought into sight (Tree::show_in_sight), all of it laid out: each in turn, as one change.
fn Tree::shown_now(self : Tree) -> Unit {
  let due = self.shows_due.copy()
  self.shows_due.clear()
  @signals.start_batch()
  for e in due {
    let (id, within, holds) = e
    guard self.alive_id(id) else { continue }
    let (tx, ty, ts) = self.placed(id.at)
    let (a, b) = match within() {
      Some(w) => w
      None => (0.0, self.nodes[id.at].flex.height)
    }
    // (where it is in the window, down and across: each that holds it moving it one way or the other, View::shows'
    // `across`)
    let mut y0 = ty + a * ts
    let mut y1 = ty + b * ts
    let mut x0 = tx
    let mut x1 = tx + self.nodes[id.at].flex.width * ts
    let mut i = self.nodes[id.at].parent
    // (the one it was reached from: what a column holds pinned over what it scrolls (a page's list's foot, its bar) is
    // in sight by being pinned, so nothing of the column is asked for it, its place kept (at its foot, following it))
    let mut came = id.at
    while i >= 0 {
      let n = self.nodes[i]
      match n.shows {
        Some(_) if n.scroll_held >= 0 && came != n.scroll_held => ()
        Some(f) => {
          let (vx, vy, vs) = self.placed(i)
          if n.shows_across {
            let moved = @signals.untracked(fn() { f((x0 - vx) / vs, (x1 - vx) / vs) })
            x0 = x0 - moved * vs
            x1 = x1 - moved * vs
          } else {
            let moved = @signals.untracked(fn() { f((y0 - vy) / vs, (y1 - vy) / vs) })
            y0 = y0 - moved * vs
            y1 = y1 - moved * vs
            // (brought for the focus by a column down which it scrolls: kept in sight by it as its room changes, from
            // the room it is in now: Tree::holds_now)
            match (holds, n.shows_room) {
              (Some(still), Some(room)) if n.scroll_held >= 0 =>
                self.focus_holds[i] = (id, within, still, Ref(@signals.untracked(room)))
              _ => ()
            }
          }
        }
        None => ()
      }
      came = i
      i = n.parent
    }
  }
  @signals.end_batch()
}

///|
/// How big it was laid out (its own terms: View::laid_size's), followed: told once all of the layout is done, as one
/// change of all those followed; none till the first layout after it is first asked has been done (not measured yet:
/// no size of nothing). The tree's own alone (what moves it by its size, View::moved_by; what is tucked over a column's
/// top, Scroll::tucks): what is made is never made by what the layout came to, told back (what is made by its room is
/// made in it, View::by_room). Never a motion's target.
fn View::laid_size_told(self : View) -> (Double, Double)? {
  guard self.live() is Some(n) else { return None }
  let cell = match n.size_cell {
    Some(c) => c
    None => {
      let c : @signals.Signal[(Double, Double)?] = @signals.signal(None, same=fn(a, b) { a == b })
      n.size_cell = Some(c)
      self.tree.sized.push(self.at)
      self.tree.sizes_due = true
      self.tree.marked()
      c
    }
  }
  cell.get()
}

///|
/// What its rows left out, all of it laid out, told as one (as one said to take presses no more is, View::presses, at
/// the change's end): where a finger is found; of each left out, what was held in it, its focus and its back let go of;
/// what follows whether each takes input, what hosts it, and what reads which are left out (View::left_out) told
/// once, none seeing half of it.
fn Tree::outs_told(self : Tree) -> Unit {
  self.outs_changed = false
  let gone = self.outs_gone.copy()
  self.outs_gone.clear()
  self.hits_bump()
  @signals.start_batch()
  for at in gone {
    if self.nodes[at].live && self.nodes[at].out {
      match self.focused {
        Some(f) => {
          let mut q = f.at
          while q >= 0 && q != at {
            q = self.nodes[q].parent
          }
          if q == at {
            self.focus_parked = Some((f, self.focus_visible))
          }
        }
        None => ()
      }
      self.hold_lost_in(at)
      self.focus_lost_in(at)
      self.back_lost_in(at)
      self.forward_lost_in(at)
    }
  }
  // (laid out again, what had the focus as it went nowhere, where nothing took it meanwhile: given it back)
  match self.focus_parked {
    Some((p, v)) if self.focused is None && self.alive_id(p) && !self.out_at(p.at) && self.can_focus(p) => {
      self.focus_parked = None
      match self.on_focus_asked {
        Some(f) => f(p, v)
        None => self.focus_set(Some(p), v)
      }
    }
    _ => ()
  }
  // (what hosts it told in the same change: the focus it keeps in what was left out let go of, and given back as that
  // is laid out again, as the tree's own is: Tree::on_outs)
  (self.on_outs)()
  // (what takes input told anew in what was left out or came back alone, not all of it: whether each takes input reads
  // what holds it, and only these changed of that)
  for at in gone {
    if self.nodes[at].live {
      self.inputs_marked(at)
    }
  }
  self.modals_marked()
  self.outs_said.set(self.outs_said.untracked() + 1)
  @signals.end_batch()
}

///|
/// Node `at` after a compute numbered `gen`: placed again, and what it holds where it was laid out again (each placed
/// anew by it, looked at); below what was not laid out again, nothing is visited (what holds a node moved, its place in
/// it is the same).
fn Tree::walk(self : Tree, at : Int, gen : Int, holder_laid : Bool) -> Unit {
  let n = self.nodes[at]
  let gen = if n.unwalked_from >= 0 {
    let u = n.unwalked_from
    n.unwalked_from = -1
    if u < gen { u } else { gen }
  } else {
    gen
  }
  self.work.visited = self.work.visited + 1
  if n.slot {
    if holder_laid {
      for k in n.kids {
        self.walk(k, gen, holder_laid)
      }
    }
    return
  }
  // (laid out by this compute, or one before it not yet placed by: Tree::measured_now)
  let laid = n.flex.laid_out_at() >= gen
  if laid {
    self.work.laid = self.work.laid + 1
    // (laid out anew: what it holds may be laid out otherwise, the middle of what it draws with it)
    if n.look.pivot.drawn() {
      n.drawn_stale = true
    }
  }
  // (where it says shorter words, cuts in the middle, or drew some: what it draws decided anew, its own where it says none now)
  if laid && (n.shorter.length() > 0 || n.cut_middle || n.look.words_drawn is Some(_)) {
    self.shorter_in(at)
  }
  self.place(at)
  if laid {
    for k in n.kids {
      self.walk(k, gen, laid)
    }
  }
}

///|
/// How wide node `at` may be at most, of what is said of it (View::max_width) and what it is, as an old view's box is
/// (ui/layout.mbt's `capped`): words on one line (not wrapped, plain or in pieces), or anything cut short (View::cuts,
/// an old view's `w=Cut`: a card as wide as what it says), in a column (past any slot), no width said of them
/// (View::width), no wider than the column (all of its width; what is said, where the column has less: Within), cut
/// short there; else what is said, else none. (Cut short alone was left out till 2026-11-15: an agent's request's card
/// as wide as its one-line command, said 560 at most, was 560 on a phone's column of 390, past the screen's edge.)
fn Tree::capped_applied(self : Tree, at : Int) -> Unit {
  let n = self.nodes[at]
  guard n.live else { return }
  let mut p = n.parent
  while p >= 0 && self.nodes[p].slot {
    p = self.nodes[p].parent
  }
  let in_column = p >= 0 && !(self.nodes[p].flex.style.direction is (Row | RowReverse))
  let st = n.flex.style
  let one_line = (n.look.words != "" || !n.look.runs.is_empty()) && !n.look.words_look.wrap
  let said = match n.max_w_said {
    Some(Some(w)) => Some(w)
    _ => None
  }
  let max : @flex.Dim = if ((one_line || n.cut) && in_column && st.width_kind() == @flex.LEN_AUTO) || n.max_w_within {
    match said {
      Some(w) => Within(w)
      None => Pct(100.0)
    }
  } else {
    match said {
      Some(w) => Pt(w)
      None => Auto
    }
  }
  if st.get_max_width() != max {
    st.set_max_width(max)
    self.layout_marked_at(at)
  }
  self.soft_min_applied(at)
  self.structure_row_sync(at)
}

///|
/// How node `at` gives way and how narrow it may be, of what is said of it (View::shrink, View::min_width) and what
/// its words say (View::shorter): what is said its own; else, saying shorter words on one line, giving way along a row
/// down to the last of them as its words look now (an old view's one-line words said shorter ways, their least
/// one_line_least_w's); else as a node gives way of itself (none, as narrow as nothing). Cut short (View::cuts):
/// how it gives way its own (Tree::cut_applied).
fn Tree::give_way_applied(self : Tree, at : Int) -> Unit {
  let n = self.nodes[at]
  guard n.live else { return }
  let shorter = n.shorter.length() > 0 && n.look.runs.is_empty() && !n.look.words_look.wrap
  let mut p = n.parent
  while p >= 0 && self.nodes[p].slot {
    p = self.nodes[p].parent
  }
  let along = p >= 0 && self.nodes[p].flex.style.direction is (Row | RowReverse)
  let st = n.flex.style
  if !n.cut {
    let s = match n.shrink_said {
      Some(s) => s
      None => if shorter && along { 1.0 } else { 0.0 }
    }
    if st.shrink != s {
      st.shrink = s
      self.layout_marked_at(at)
    }
  }
  let min : @flex.Dim = match n.min_w_said {
    Some(Some(w)) => if n.min_w_within { Within(w) } else { Pt(w) }
    Some(None) => Auto
    // (along a row alone, as an old view's least of one-line words is: in a column, cut to the column's width)
    None =>
      if shorter && along {
        Pt((self.measure)(n.shorter[n.shorter.length() - 1], n.look.words_look, -1.0, self.words_scale_at(at)).0)
      } else {
        Auto
      }
  }
  if st.get_min_width() != min {
    st.set_min_width(min)
    self.layout_marked_at(at)
  }
  self.soft_min_applied(at)
  self.structure_row_sync(at)
}

///|
/// Last-resort soft minimum width for node `at` (@flex.Style.soft_min):
/// - `>= 0.0`: one-line text leaf floor width (padding + border or explicit min_width)
/// - `-1.0`: ordinary unclipped container eligible to participate recursively in `last_resort`
/// - `NaN`: ineligible (control, clipped, scrolling, fixed width, wrapped text, measured leaf, absolute, etc.)
fn Tree::soft_min_applied(self : Tree, at : Int) -> Unit {
  let n = self.nodes[at]
  guard n.live else { return }
  if n.flex.dirty && self.layout_due && self.rooming < 0 {
    self.soft_min_queue(at)
    return
  }
  self.soft_min_applied_now(at)
}

///|
fn Tree::soft_min_applied_now(self : Tree, at : Int) -> Unit {
  let n = self.nodes[at]
  guard n.live else { return }
  let st = n.flex.style
  let p = self.box_holder(at)
  let ineligible = n.slot ||
    st.position == @flex.PositionType::Absolute ||
    n.min_w_within ||
    st.drop != 0 ||
    self.presses_said(at) ||
    n.focusable ||
    n.hosted ||
    (p >= 0 && (self.presses_said(p) || self.nodes[p].focusable)) ||
    n.clips_said ||
    n.scroll_held >= 0 ||
    st.overflow != @flex.Overflow::Visible ||
    (p >= 0 && self.nodes[p].scroll_across) ||
    !(st.width_kind() == @flex.LEN_AUTO || (st.grow > 0.0 && st.min_held))
  let soft = if ineligible {
    @double.not_a_number
  } else if (n.look.words != "" || !n.look.runs.is_empty()) &&
    !n.look.words_look.wrap &&
    n.flex.children.length() == 0 {
    let pbw = st.padding_left_value() +
      st.padding_right_value() +
      st.border_left_value() +
      st.border_right_value()
    let said_min = match n.min_w_said {
      Some(Some(w)) => w
      _ => 0.0
    }
    dmax(pbw, said_min)
  } else if n.flex.measure is None {
    if n.structure_synced {
      let ci = self.single_flex_kid(at)
      if ci >= 0 {
        let c = self.nodes[ci]
        if !c.cut && c.shorter.length() > 0 && c.look.runs.is_empty() && !c.look.words_look.wrap && c.min_w_said is None {
          st.padding_left_value() + st.padding_right_value() + st.border_left_value() + st.border_right_value()
        } else {
          -1.0
        }
      } else {
        -1.0
      }
    } else {
      -1.0
    }
  } else {
    @double.not_a_number
  }
  let was = st.soft_min
  if !(was == soft || (was != was && soft != soft)) {
    st.soft_min = soft
    self.layout_marked_at(at)
  }
}

///|
/// Recompute soft_min for direct flex children of `at` (e.g. when `at` becomes pressable or focusable).
fn Tree::soft_min_applied_kids(self : Tree, at : Int) -> Unit {
  let kids : Array[Int] = []
  self.flex_kids(at, kids)
  for k in kids {
    self.soft_min_applied(k)
  }
}

///|
/// Mark a structure callback box as directly styled/configured by caller code so it stops mirroring a child.
fn View::mark_structure_own(self : View) -> Unit {
  guard self.live() is Some(n) else { return }
  if n.structure_box && !n.structure_own {
    n.structure_own = true
    self.tree.structure_row_sync_one(self.at)
  }
}

///|
/// Collect direct flex child node indices under `at`, skipping `slot` nodes.
fn Tree::flex_kids(self : Tree, at : Int, out : Array[Int]) -> Unit {
  for k in self.nodes[at].kids {
    let nk = self.nodes[k]
    if !nk.live {
      continue
    }
    if nk.slot {
      self.flex_kids(k, out)
    } else {
      out.push(k)
    }
  }
}

///|
/// Whether `at` is an unstyled, non-animating structure callback box wrapping a single direct flex child.
fn Tree::is_bare_single_structure(self : Tree, at : Int) -> Bool {
  let n = self.nodes[at]
  if !n.live || !n.structure_box || n.structure_own || n.coming {
    return false
  }
  self.single_flex_kid(at) >= 0
}

///|
/// Sync row-shrink contract from a bare single-child structure box `x`'s only flex child onto `x` when `x` sits in a
/// Row; reset `x` if it is no longer eligible.
fn Tree::structure_row_sync_one(self : Tree, x : Int) -> Unit {
  let nx = self.nodes[x]
  if !nx.live || !nx.structure_box {
    return
  }
  let xs = nx.flex.style
  let mut holder = nx.parent
  while holder >= 0 && (self.nodes[holder].slot || self.is_bare_single_structure(holder)) {
    holder = self.nodes[holder].parent
  }
  let ci = if !nx.structure_own &&
    !nx.coming &&
    holder >= 0 &&
    (self.nodes[holder].flex.style.direction is (Row | RowReverse)) {
    self.single_flex_kid(x)
  } else {
    -1
  }
  let mut synced = false
  if ci >= 0 {
    let c = self.nodes[ci]
    let cs = c.flex.style
    let is_shorter = !c.cut && c.shorter.length() > 0 && c.look.runs.is_empty() && !c.look.words_look.wrap
    if c.cut || is_shorter || c.structure_synced {
      synced = true
      let shrink = if c.structure_synced { cs.shrink } else { 1.0 }
      let min_w : @flex.Dim = if c.structure_synced {
        cs.get_min_width()
      } else if c.cut {
        match c.min_w_said {
          Some(Some(w)) => if c.min_w_within { Within(w) } else { Pt(w) }
          _ => Auto
        }
      } else {
        match c.min_w_said {
          Some(Some(w)) => if c.min_w_within { Within(w) } else { Pt(w) }
          _ =>
            Pt(
              (self.measure)(
                c.shorter[c.shorter.length() - 1],
                c.look.words_look,
                -1.0,
                @signals.untracked(fn() { self.words_scale_at(ci) }),
              ).0,
            )
        }
      }
      let max_w : @flex.Dim = if c.structure_synced {
        cs.get_max_width()
      } else {
        match c.max_w_said {
          Some(Some(w)) => if c.max_w_within { Within(w) } else { Pt(w) }
          _ => Auto
        }
      }
      let cut_least = if c.structure_synced {
        cs.cut_least
      } else if c.cut && !c.look.words_look.wrap && (c.look.words != "" || !c.look.runs.is_empty()) {
        @flex.cut_kept_ems * c.look.words_look.size * @signals.untracked(fn() { self.words_scale_at(ci) })
      } else {
        0.0 / 0.0
      }
      let mut changed = false
      if xs.shrink != shrink {
        xs.shrink = shrink
        changed = true
      }
      if xs.get_min_width() != min_w {
        xs.set_min_width(min_w)
        changed = true
      }
      if xs.get_max_width() != max_w {
        xs.set_max_width(max_w)
        changed = true
      }
      let was_cl = xs.cut_least
      if !(was_cl == cut_least || (was_cl != was_cl && cut_least != cut_least)) {
        xs.cut_least = cut_least
        changed = true
      }
      let was_synced = nx.structure_synced
      nx.structure_synced = true
      if changed || !was_synced {
        self.layout_marked_at(x)
        self.soft_min_applied(x)
      }
    }
  }
  if !synced && nx.structure_synced {
    nx.structure_synced = false
    xs.shrink = 0.0
    xs.set_min_width(Auto)
    xs.set_max_width(Auto)
    xs.cut_least = 0.0 / 0.0
    self.layout_marked_at(x)
    self.soft_min_applied(x)
  }
}

///|
/// Sync `at` if it is a structure box, and any consecutive `structure_box` ancestors along `box_holder`.
fn Tree::structure_row_sync(self : Tree, at : Int) -> Unit {
  if self.nodes[at].structure_box {
    self.structure_row_sync_one(at)
  }
  let mut p = self.box_holder(at)
  while p >= 0 && self.nodes[p].structure_box {
    self.structure_row_sync_one(p)
    p = self.box_holder(p)
  }
}

///|
/// How wide what is drawn of words too wide for `room` on one line is where they say `shorter` ways, without a host's
/// own layout of them (a tree made with none: words_measure's): the first of those that fits, else the last cut, by
/// its characters, where it and an ellipsis fit (no space left before it); measured by `measure` at `scale`.
fn shorter_w_by(
  measure : (String, WordsLook, Double, Double) -> (Double, Double),
  words : String,
  shorter : Array[String],
  look : WordsLook,
  room : Double,
  scale : Double,
) -> Double {
  ignore(words)
  let wide = fn(s : String) { measure(s, look, -1.0, scale).0 }
  for alt in shorter {
    if wide(alt) <= room + 0.5 {
      return wide(alt)
    }
  }
  let chars = shorter[shorter.length() - 1].to_array()
  let mut end = chars.length()
  while end > 0 {
    let mut e = end
    while e > 0 && chars[e - 1] == ' ' {
      e = e - 1
    }
    let cut = String::from_array(chars[:e].to_owned()) + "…"
    if wide(cut) <= room + 0.5 {
      return wide(cut)
    }
    end = end - 1
  }
  wide("…")
}

///|
/// Middle-truncate `s` to fit within the laid-out width predicate `fits`, splitting strictly on UAX #29 extended
/// grapheme cluster boundaries (`@text.graphemes`) so combining marks, Hangul Jamo, and emoji sequences are never torn.
/// When `s` ends with a file extension (a dot within the last 12 clusters, excluding a leading dotfile prefix), keeps
/// the extension and trailing stem clusters while binary-searching the widest fitting head prefix so the result fits
/// with a single ellipsis and never triggers a second tail ellipsis at paint time.
fn words_middle_cut(s : String, fits : (String) -> Bool) -> String {
  let g = @text.graphemes(s)
  let k = g.length() - 1
  if k <= 1 {
    return s
  }
  let slice = fn(a : Int, b : Int) -> String {
    if a >= b { "" } else { s.unsafe_substring(start=g[a], end=g[b]) }
  }
  let mut dot = -1
  let scan_from = if k > 12 { k - 12 } else { 1 }
  for i = k - 1; i >= scan_from; i = i - 1 {
    if g[i + 1] - g[i] == 1 && s.unsafe_substring(start=g[i], end=g[i + 1]) == "." {
      dot = i
      break
    }
  }
  let best_head = fn(max_head : Int, tail : String) -> Int {
    if max_head < 1 {
      return 0
    }
    if !fits(slice(0, 1) + "…" + tail) {
      return 0
    }
    let mut lo = 1
    let mut hi = max_head
    while lo < hi {
      let mid = (lo + hi + 1) / 2
      if fits(slice(0, mid) + "…" + tail) {
        lo = mid
      } else {
        hi = mid - 1
      }
    }
    lo
  }
  // 1. Extension-preserving path: keep `.ext` plus up to 6 trailing stem clusters before the dot while preserving
  //    a readable head prefix (`>= 3` clusters when room allows, never letting tail stem exceed head), in a single pass.
  if dot > 0 && dot < k - 1 {
    let ext = slice(dot, k)
    let ext_h = best_head(dot, ext)
    if ext_h >= 1 {
      let mut best_h = ext_h
      let mut best_tail = ext
      let min_stem_before = if dot > 6 { dot - 6 } else { 1 }
      let want_head = if dot >= 4 { 3 } else { 1 }
      let mut probe = dot - 1
      while probe >= min_stem_before && probe >= want_head {
        let cand_tail = slice(probe, k)
        let h = best_head(probe, cand_tail)
        let stem = dot - probe
        if h >= want_head && h + (k - probe) < k && (h >= stem || stem <= 2) {
          best_h = h
          best_tail = cand_tail
          probe -= 1
        } else {
          break
        }
      }
      return slice(0, best_h) + "…" + best_tail
    }
  }
  // 2. Balanced middle-cut fallback (no extension, hidden dotfile, or extension wider than available width).
  let make_balanced = fn(kept : Int) -> String {
    let head_n = (kept * 3 + 2) / 5
    let head_n = if head_n < 1 { 1 } else { head_n }
    let tail_n = kept - head_n
    let tail_n = if tail_n < 1 { 1 } else { tail_n }
    slice(0, head_n) + "…" + slice(k - tail_n, k)
  }
  if k >= 3 && fits(make_balanced(2)) {
    let mut lo = 2
    let mut hi = k - 1
    while lo < hi {
      let mid = (lo + hi + 1) / 2
      if fits(make_balanced(mid)) {
        lo = mid
      } else {
        hi = mid - 1
      }
    }
    return make_balanced(lo)
  }
  // 3. Extremely narrow fallback: first cluster + ellipsis, or bare ellipsis.
  if fits(slice(0, 1) + "…") {
    return slice(0, 1) + "…"
  }
  "…"
}

///|
/// What node `at` shows where it says shorter words (View::shorter) or middle-truncates (View::cut_middle), as it is
/// laid out: its words where they have the room it is laid out in, else the first of the shorter ones that has (or the
/// middle-truncated string fitted to its laid-out width), else the last (cut short there where it lets its words be:
/// View::allow_ellipsis), as an old view's one-line words are (said_in): drawn so, read out, found and measured as its
/// words.
fn Tree::shorter_in(self : Tree, at : Int) -> Unit {
  let n = self.nodes[at]
  let w = n.flex.width
  let fits = fn(s : String) { (self.measure)(s, n.look.words_look, -1.0, self.words_scale_at(at)).0 <= w + 0.5 }
  let mut shown : String? = None
  // (one line's words alone: words that wrap have the room of their lines, as an old view's do; none said now, its own)
  if n.look.runs.is_empty() && !n.look.words_look.wrap && !fits(n.look.words) {
    if n.shorter.length() > 0 {
      shown = Some(n.shorter[n.shorter.length() - 1])
      for alt in n.shorter {
        if fits(alt) {
          shown = Some(alt)
          break
        }
      }
    } else if n.cut_middle && n.look.words != "" {
      shown = Some(words_middle_cut(n.look.words, fits))
    }
  }
  if shown != n.look.words_drawn {
    n.look.words_drawn = shown
    self.look_marked_at(at)
  }
}

///|
/// Node `at` placed where it is in what holds it (its layout's place, its offset), as opaque as itself, as big as it is
/// laid out: composed again where it is placed or faded otherwise, its content made again where its size (or its look)
/// changed.
fn Tree::place(self : Tree, at : Int) -> Unit {
  let n = self.nodes[at]
  n.place_due = false
  // (what draws its ground by where the boxes beside this one are drawn: drawn again, View::ground_by_placed)
  if self.placed_followers.length() > 0 {
    self.placed_told(at)
  }
  // (what moves it by how big it is laid out: by how big it is laid out now, Tree::place's own moment, View::moved_by)
  // (no pair made for each node placed where nothing moves it so, nor for its offset or its pivot: placed every time
  // anything about it is)
  match n.moved_by {
    Some(_) => n.moved = self.moved_of(n)
    None => if n.moved.0 != 0.0 || n.moved.1 != 0.0 { n.moved = zero_pair_d }
  }
  let w = n.flex.width
  let h = n.flex.height
  let g = self.pixel_grid
  let mut dx = n.look.dx
  let mut dy = n.look.dy
  if g > 0.0 && n.offset_snap && (dx != 0.0 || dy != 0.0) {
    dx = (dx * g + 0.5).floor() / g
    dy = (dy * g + 0.5).floor() / g
  }
  let mut sx = n.look.sx * w
  let mut sy = n.look.sy * h
  if g > 0.0 && (sx != 0.0 || sy != 0.0) {
    // (whole pixels of the host's, half-up so two edge-to-edge pages or lanes at p and p - 1 stay flush on integer
    // pixel widths while keeping retained rows whole-pixel aligned and avoiding four-phase glyph re-phasing mid-slide)
    sx = (sx * g + 0.5).floor() / g
    sy = (sy * g + 0.5).floor() / g
  }
  let x = n.flex.left + dx + sx + n.moved.0 + n.flip_across.0
  // (a page's list's first row on the host's pixels where it sets them so: Tree::rows_placed)
  let (iy, _, fo, fa) = n.flip_in
  let y = self.rows_placed(at, n.flex.top + dy + sy + n.moved.1 + iy)
  let a = n.look.alpha * fa
  let mut px = 0.0
  let mut py = 0.0
  if fo != 1.0 {
    // (grown from its top as what holds it changes inside a list's block said `flips`: across from the side what it
    // draws is laid from, as a block of it coming is, Pivot's DrawnSide)
    let words = Ref(0)
    let (x0, _, x1, _) = self.drawn_box_of(at, lines=true, words~)
    px = self.drawn_side_of_box(at, w, x0, x1, words.val)
  } else {
    match n.look.pivot {
      At(fx, fy) => {
        px = fx * w
        py = fy * h
      }
      _ => {
        let p = self.pivot_of(at, w, h)
        px = p.0
        py = p.1
      }
    }
  }
  // (as big as it says, its farthest corner kept within its max_shift: View::scale)
  let s = n.scaled_at(w, h, px, py)
  // (left out of its row: laid out nowhere; told once all of it is laid out, View::left_out; or an overlay beside an
  // anchor that has never been placeable yet: Tree::besides_placed)
  let out = n.flex.left_out() || n.beside_unplaced
  let went = !n.placed || x != n.lx || y != n.ly || a != n.la || s != n.ls || px != n.lpx || py != n.lpy || out != n.out
  // (first placed, or left out of its row or back in it: what holds it reads out another set, what it holds takes presses
  // otherwise: Tree::said_marked)
  let came = !n.placed || out != n.out
  if out != n.out {
    n.out = out
    self.outs_changed = true
    self.sizes_due = true
    // (what of it is let go of, and whether what it holds takes input, told once all of the layout is done:
    // Tree::outs_told)
    self.outs_gone.push(at)
  }
  // (what a node that scrolls holds, moved from where it was placed: scrolled, Tree::take_scrolled; not one it moves
  // by its offset alone, which is drawn as it was wherever it is scrolled to: Node's scroll_off)
  if n.placed &&
    (x != n.lx || y != n.ly) &&
    n.scroll_off is None &&
    n.parent >= 0 &&
    self.nodes[n.parent].scroll_held == at {
    self.scrolled_now = true
    let p = self.nodes[n.parent]
    let id = { at: n.parent, gen: p.gen }
    if !self.scrolled_ats.contains(id) {
      self.scrolled_ats.push(id)
    }
  }
  let sized = !n.placed || w != n.lw || h != n.lh
  n.placed = true
  n.lx = x
  n.ly = y
  n.la = a
  n.lw = w
  n.lh = h
  n.ls = s
  n.lpx = px
  n.lpy = py
  if went || sized {
    self.places_rev = self.places_rev + 1
    self.touched(at, words=came, state=came, kids=came)
  }
  if went {
    self.work.composed = self.work.composed + 1
    self.composed.push({ at, gen: n.gen })
  }
  if sized || n.look_due {
    self.made_again_inner(at, (went || sized) && came)
  }
}

///|
/// Node `at`'s content made again, as it looks now and as big as it is: one of the frame's changes.
fn Tree::made_again(self : Tree, at : Int) -> Unit {
  self.made_again_inner(at, false)
}

///|
fn Tree::made_again_inner(self : Tree, at : Int, already_touched : Bool) -> Unit {
  let n = self.nodes[at]
  if !already_touched {
    self.touched(at)
  }
  n.look_due = false
  let id = { at, gen: n.gen }
  self.work.instances = self.work.instances + 1
  self.draws_rev = self.draws_rev + 1
  let drew = match n.content {
    Some(c) => Some(c.draws_any)
    None => None
  }
  let ring = if self.focused == Some(id) && self.focus_visible {
    n.look.focus_ring.unwrap_or(n.look.ring)
  } else {
    n.look.ring
  }
  let bones = self.bones_of_at(at)
  n.content = Some({
    id,
    w: n.lw,
    h: n.lh,
    ground: blend_ground(n.look.ground, n.look.ground_over),
    ink: n.look.ink,
    words: n.look.words,
    words_drawn: n.look.words_drawn,
    rects: n.look.rects,
    shapes: n.look.shapes,
    lines: n.look.lines,
    tint: n.look.tint,
    radius: n.look.radius,
    corners: n.look.corners,
    edge: n.look.edge,
    ring,
    image: n.look.image,
    image_for: n.look.image_for,
    image_cover: n.look.image_cover,
    image_contain: n.look.image_contain,
    image_cover_at: n.look.image_cover_at,
    image_fade: n.look.image_fade,
    image_in: n.look.image_in,
    glass: n.look.glass,
    adaptive_ink: n.look.adaptive_ink,
    words_look: n.look.words_look,
    runs: n.look.runs,
    runs_look: n.look.runs_look,
    runs_pressed: n.look.runs_pressed,
    runs_picked: n.look.runs_picked,
    runs_marks: n.look.runs_marks,
    shadow: n.look.shadow,
    halo: n.look.halo,
    hosted: n.hosted,
    clips: n.look.clips,
    clips_self: n.look.clips && n.coming && !n.come_uncut,
    clips_way: if n.clips_said {
      if n.clips_down {
        1
      } else {
        0
      }
    } else if self.along_row_at(at) {
      2
    } else if n.come_open_top {
      3
    } else {
      1
    },
    words_center: n.look.words_center,
    words_breaks: n.look.words_breaks,
    words_optical: n.look.words_optical,
    words_tabular: n.look.words_tabular,
    glyphs_said: n.look.glyphs_said,
    ellipsis_past: n.look.ellipsis_past,
    picture: n.look.picture,
    bones,
    bone_as: self.bone_as_at_with(at, bones),
    draws_any: look_draws_any(n.look, n.hosted, ring),
  })
  // (on a flight's way: as big as it is drawn there, as it looks there, shared.mbt; one that fills what is on its way
  // (a picture's box in its frame) as big as that is there: Tree::fills_lifted)
  match (n.lift, n.content) {
    (Some(l), Some(c)) => n.content = Some(self.lifted_content(n, l, c))
    (None, Some(c)) =>
      match self.fills_lifted(at) {
        Some((fw, fh)) => n.content = Some(lifted_filler_content(n, c, fw, fh))
        None => ()
      }
    _ => ()
  }
  // (whether it draws anything of its own told otherwise only where that changed: what a walk keeps of the order)
  match (drew, n.content) {
    (Some(d), Some(c)) if d == c.draws_any => ()
    _ => self.draws_any_rev = self.draws_any_rev + 1
  }
  self.changed.push(id)
  self.pending.push(id)
}

///|
/// The order the nodes are drawn in from node `at` down (no slot: what it holds in its place), what holds it at
/// `holder` in it.
fn Tree::ordered(self : Tree, at : Int, holder : Int, top : Int) -> Unit {
  let n = self.nodes[at]
  // (on a flight's way: drawn in what holds both its ends, put there after the later of them, Tree::ordered_lifted; the
  // one that moves of a flight with an end that stays drawn where it is held, what is drawn after it over it:
  // Tree::lifted_over)
  match n.lift {
    Some(l) if !self.lifting && l.host != at && self.lifted_over(n, l) => {
      self.tops[at] = top
      return
    }
    _ => ()
  }
  self.lifting = false
  if n.slot {
    self.tops[at] = top
    for k in n.kids {
      self.ordered(k, holder, top)
    }
    return
  }
  if self.deferring_sections >= 0 {
    match self.section_slots.get(at) {
      Some((gen, held_at, _)) if gen == n.gen && held_at == self.deferring_sections => {
        self.section_defer.push(at)
        return
      }
      _ => ()
    }
  }
  self.order.push(at)
  self.order_holder.push(holder)
  self.order_end.push(-1)
  let me = self.order.length() - 1
  self.work.order_copied += 1
  self.order_of[at] = me
  self.order_gen[at] = n.gen
  // (the node of the root's it is in: itself where the root holds it, through its slots alone; Tree::top_of)
  let top = if at == 0 { -1 } else if top < 0 { at } else { top }
  self.tops[at] = top
  // (what the root holds, each by its place in the window's stack of layers: Tree::kids_in_order; what flies in it
  // after the one it is drawn after, the rest after all it holds)
  let flying = self.flights.length() > 0 && self.flights.iter().any(fn(f) { f.host == at })
  let is_sec_list = !self.section_lists.is_empty() && self.section_lists.contains(at)
  let prev_defer = self.deferring_sections
  let defer_base = self.section_defer.length()
  if is_sec_list {
    self.deferring_sections = at
  }
  for k in self.kids_in_order(at) {
    self.ordered(k, me, top)
    if flying {
      self.ordered_lifted(at, k, me, top)
    }
  }
  if is_sec_list {
    self.deferring_sections = prev_defer
    for idx in defer_base..<self.section_defer.length() {
      self.ordered(self.section_defer[idx], me, top)
    }
    self.section_defer.truncate(defer_base)
  }
  if flying {
    self.ordered_lifted(at, -1, me, top)
  }
  self.order_end[me] = self.order.length()
}

///|
/// The order from node `at` down made again (Tree::order_from) as Tree::ordered makes it, aside (`order_new`, its first
/// at `p` in the order), where what holds no change since (Tree::order_again's `order_changed`) and was in the run made
/// again (the order from `p` till `e`, as it is till the run is put in its place) put back as it was there, whole,
/// moved: a row brought to another slot, those round it, as they were.
fn Tree::ordered_keeping(self : Tree, at : Int, holder : Int, top : Int, p : Int, e : Int) -> Unit {
  let n = self.nodes[at]
  if n.slot {
    self.tops[at] = top
    for k in n.kids {
      self.order_kept_or_made(k, holder, top, p, e)
    }
    return
  }
  let me = p + self.order_new.length()
  self.order_new.push(at)
  self.work.order_copied += 1
  self.order_new_holder.push(holder)
  self.order_new_end.push(-1)
  self.order_of[at] = me
  self.order_gen[at] = n.gen
  let top = if top < 0 { at } else { top }
  self.tops[at] = top
  let is_sec_list = !self.section_lists.is_empty() && self.section_lists.contains(at)
  let prev_defer = self.deferring_sections
  let defer_base = self.section_defer.length()
  if is_sec_list {
    self.deferring_sections = at
  }
  for k in n.kids {
    self.order_kept_or_made(k, me, top, p, e)
  }
  if is_sec_list {
    self.deferring_sections = prev_defer
    for idx in defer_base..<self.section_defer.length() {
      self.order_kept_or_made(self.section_defer[idx], me, top, p, e)
    }
    self.section_defer.truncate(defer_base)
  }
  self.order_new_end[me - p] = p + self.order_new.length()
}

///|
/// Node `k` put in the order next, what holds it at `holder` there (Tree::ordered_keeping): its run as it was where
/// nothing it holds changed since and it is the node that was there, else made again.
fn Tree::order_kept_or_made(self : Tree, k : Int, holder : Int, top : Int, p : Int, e : Int) -> Unit {
  let n = self.nodes[k]
  if !n.slot && self.deferring_sections >= 0 {
    match self.section_slots.get(k) {
      Some((gen, held_at, _)) if gen == n.gen && held_at == self.deferring_sections => {
        self.section_defer.push(k)
        return
      }
      _ => ()
    }
  }
  let w = self.order_was[k]
  if !n.slot &&
    self.order_changed[k] != self.order_stamp &&
    w >= p &&
    w < e &&
    self.order.unsafe_get(w) == k &&
    self.order_gen[k] == n.gen &&
    self.tops[k] == (if top < 0 { k } else { top }) {
    let base = p + self.order_new.length()
    let d = base - w
    let end = self.order_end.unsafe_get(w)
    self.work.order_copied += end - w
    for i in w..<end {
      let at = self.order.unsafe_get(i)
      self.order_of[at] = i + d
      self.order_new.push(at)
      self.order_new_holder.push(if i == w { holder } else { self.order_holder.unsafe_get(i) + d })
      self.order_new_end.push(self.order_end.unsafe_get(i) + d)
    }
  } else {
    self.ordered_keeping(k, holder, top, p, e)
  }
}

///|
/// What node `at` holds in the order it is drawn, found, read out and gone to by Tab in: its kids as they are; the
/// root's each by its place in the window's stack of layers (Tree::root_layers), what is in a slot of its (show, pick,
/// each) each its own, those of the same place in their order.
fn Tree::kids_in_order(self : Tree, at : Int) -> Array[Int] {
  if at == 0 {
    self.root_layers()
  } else {
    self.nodes[at].kids
  }
}

///|
/// What the root holds, each a node of its own (what is in a slot of its (show, pick, each) its own, the slot left
/// out), in the order of their places in the window's stack of layers (in none first, then by their places, then
/// what is over all else; those of the same place in the order they are held in).
fn Tree::root_layers(self : Tree) -> Array[Int] {
  let tops : Array[Int] = []
  fn flat(k : Int) -> Unit {
    let n = self.nodes[k]
    if n.slot {
      for c in n.kids {
        flat(c)
      }
    } else {
      tops.push(k)
    }
  }
  for k in self.nodes[0].kids {
    flat(k)
  }
  let place = fn(k : Int) {
    let n = self.nodes[k]
    if n.over_all {
      2147483647
    } else {
      n.stack
    }
  }
  let out : Array[Int] = []
  for k in tops {
    let p = place(k)
    let mut j = out.length()
    while j > 0 && place(out[j - 1]) > p {
      j = j - 1
    }
    out.insert(j, k)
  }
  out
}

///|
/// Where node `at` is drawn among the rest (Tree::path_of), what the root holds counted in their order in the window's
/// stack of layers (Tree::root_layers): what is over what, of two.
fn Tree::layer_path(self : Tree, at : Int) -> Array[Int]? {
  let top = self.top_of(at)
  guard top >= 0 else { return None }
  guard self.root_layers().search(top) is Some(rank) else { return None }
  let path : Array[Int] = []
  let mut i = at
  while i != top {
    let p = self.nodes[i].parent
    guard p >= 0 && self.nodes[p].kids.search(i) is Some(k) else { return None }
    path.push(k)
    i = p
  }
  path.push(rank)
  path.rev_in_place()
  Some(path)
}

///|
/// What the last frame made again: the nodes whose content changed.
pub fn Tree::changed(self : Tree) -> Array[NodeId] {
  self.changed
}

///|
/// Whether anything it changed or let go of waits to be taken (take_changed, take_removed): what it was told is laid
/// out and placed, `due` no more, as a tree that lays itself out as each change is told whole does in the change's own
/// event (View::laid_before_causes), and not drawn yet.
pub fn Tree::changes_waiting(self : Tree) -> Bool {
  !self.pending.is_empty() || !self.removed.is_empty()
}

///|
/// The nodes whose content was made again since this was last asked (by frames, by an event bringing the tree to its
/// moment): what the host keeps of each made again. Taken: asked again, only those since.
pub fn Tree::take_changed(self : Tree) -> Array[NodeId] {
  let out = self.pending.copy()
  self.pending.clear()
  out
}

///|
/// The nodes let go since this was last asked (by a frame's structure, a leaving ended, the tree disposed): what the
/// host keeps for each (its drawing, a texture, a native view) is let go with it. Taken: asked again, only those since.
pub fn Tree::take_removed(self : Tree) -> Array[NodeId] {
  let out = self.removed.copy()
  self.removed.clear()
  out
}

///|
/// What the last frame composed again: the nodes placed or faded otherwise (what they hold left as it was).
pub fn Tree::composed(self : Tree) -> Array[NodeId] {
  self.composed
}

///|
/// Whether what a node that scrolls holds (View::scrolls: its held, drawn off by how far it is scrolled) was moved from
/// where it was placed since this was last asked, by any frame or bringing of the tree since: something of it
/// scrolled. Asked once a paint (ui's view_paint), it is said no again till something scrolls again.
pub fn Tree::take_scrolled(self : Tree) -> Bool {
  let was = self.scrolled_now
  self.scrolled_now = false
  was
}

///|
/// The nodes that scroll whose held moved since this was last asked, as Tree::take_scrolled says whether any did: each
/// where it is drawn all drawn anew (ui's view_paint, what a host draws again).
pub fn Tree::take_scrolled_nodes(self : Tree) -> Array[NodeId] {
  let out = self.scrolled_ats.copy()
  self.scrolled_ats.clear()
  out
}

///|
/// Node `at` changed how it is drawn in its place (its content, where it is in what holds it, how opaque or big, what
/// it holds: one come, gone, moved among them): it and each that holds it marked with the count of changes now, what
/// is drawn of each no longer what it was (Tree::drawn_rev). And what is read out of it marked so (Tree::said_marked):
/// where it is alone (`words` false: moved or faded), else its words or what it holds too.
fn Tree::touched(
  self : Tree,
  at : Int,
  words? : Bool = true,
  state? : Bool = false,
  kids? : Bool = false,
) -> Unit {
  self.marked_up(at, true, words, state, kids, false)
}

///|
/// What is read out of node `at` changed (Tree::said_pass goes through it again): it and each that holds it marked
/// with the count of changes now, its words where `words` (what names what holds it), it itself, whether it takes
/// presses or what it says where `state` (what it holds read out so too), and where `kids` what of what holds it is read
/// out in the nearest of those that is read out (or the root): it come, gone, hidden or shown; `holds` the same of what
/// `at` holds (one let go of, moved among them), from `at` itself.
fn Tree::said_marked(
  self : Tree,
  at : Int,
  words? : Bool = true,
  state? : Bool = false,
  kids? : Bool = false,
  holds? : Bool = false,
) -> Unit {
  self.marked_up(at, false, words, state, kids, holds)
}

///|
/// Node `at` and each that holds it marked as Tree::touched (`drawn`) and Tree::said_marked say, in one way up: no
/// further than one marked so already with these counts (each that holds one marked is: what marks one marks all
/// above it, and a node never moves to another holder).
fn Tree::marked_up(
  self : Tree,
  at : Int,
  drawn : Bool,
  words : Bool,
  state : Bool,
  kids : Bool,
  holds : Bool,
) -> Unit {
  guard at >= 0 && at < self.nodes.length() else { return }
  let r = self.drawn_revs
  let sr = self.said_revs
  let me = self.nodes.unsafe_get(at)
  me.own_rev = sr
  if state {
    me.state_rev = sr
  }
  // (the nearest that is read out, or the root, marked as what of it is read out changed: none yet where none is)
  let mut seek = kids || holds
  let mut i = if holds { at } else { me.parent }
  if kids && !holds {
    // (it itself marked as below, the way up from what holds it)
    me.said_rev = sr
    if words {
      me.words_rev = sr
    }
    if drawn {
      me.drawn_rev = r
    }
  } else {
    i = at
  }
  if seek {
    let aux = self.perf_aux()
    let ks_ep = aux.kids_seek_epoch
    let ks_seen = aux.kids_seek_seen
    while i >= 0 && i < self.nodes.length() {
      let n = self.nodes.unsafe_get(i)
      if seek {
        if i == 0 || self.said_entry_at(i) {
          n.kids_rev = sr
          seek = false
          ensure_int_slot(ks_seen, i)
          ks_seen.unsafe_set(i, ks_ep)
        } else if i < ks_seen.length() && ks_seen.unsafe_get(i) == ks_ep {
          seek = false
        } else {
          ensure_int_slot(ks_seen, i)
          ks_seen.unsafe_set(i, ks_ep)
        }
      }
      if !seek &&
        n.said_rev == sr &&
        (!words || n.words_rev == sr) &&
        (!drawn || n.drawn_rev == r) {
        break
      }
      n.said_rev = sr
      if words {
        n.words_rev = sr
      }
      if drawn {
        n.drawn_rev = r
      }
      i = n.parent
    }
    return
  }
  while i >= 0 && i < self.nodes.length() {
    let n = self.nodes.unsafe_get(i)
    if n.said_rev == sr &&
      (!words || n.words_rev == sr) &&
      (!drawn || n.drawn_rev == r) {
      break
    }
    n.said_rev = sr
    if words {
      n.words_rev = sr
    }
    if drawn {
      n.drawn_rev = r
    }
    i = n.parent
  }
}

///|
/// The count of changes as node `id`, or anything it holds, last changed how it is drawn in its place (none for one let
/// go: -1): while it is no more than what was taken (Tree::drawn_rev_taken) as it was drawn, what it draws is what it
/// drew then, moved with it.
pub fn Tree::drawn_rev(self : Tree, id : NodeId) -> Int {
  guard self.alive_id(id) else { return -1 }
  self.nodes.unsafe_get(id.at).drawn_rev
}

///|
/// The count of changes to where any node is drawn as the walk works it out (Tree::each_drawn_in_order, drawn_one), but
/// by the clock: while it is what it was and no node from `id` to the root is drawn off by a column at a moment
/// (Tree::placed_by_clock), node `id` is drawn where it was.
pub fn Tree::places_rev(self : Tree) -> Int {
  self.places_rev
}

///|
/// Whether node `id`, or anything that holds it, is drawn off by how far a column scrolls it at a moment (Node's
/// `scroll_off`): where it is drawn read at that moment, never counted in Tree::places_rev.
pub fn Tree::placed_by_clock(self : Tree, id : NodeId) -> Bool {
  guard self.alive_id(id) else { return false }
  let mut i = id.at
  while i >= 0 {
    let n = self.nodes.unsafe_get(i)
    if n.scroll_off is Some(_) {
      return true
    }
    i = n.parent
  }
  false
}

///|
/// How many nodes node `id` holds in the order it is drawn in (Tree's `order`): none where it is in none.
pub fn Tree::held_count(self : Tree, id : NodeId) -> Int {
  guard self.alive_id(id) && id.at < self.order_of.length() else { return 0 }
  let i = self.order_of.unsafe_get(id.at)
  guard i >= 0 && i < self.order.length() else { return 0 }
  self.order_end.unsafe_get(i) - i - 1
}

///|
/// The count of changes now, taken by what draws the tree as it draws it: each change after it counted past it.
pub fn Tree::drawn_rev_taken(self : Tree) -> Int {
  let r = self.drawn_revs
  self.drawn_revs = r + 1
  r
}

///|
/// Whether node `id` is one of what a node that scrolls holds (View::scrolls), in it or in what comes and goes in it
/// (a slot's): one of a list's rows, drawn as it was wherever it is scrolled to.
pub fn Tree::rides_scroll(self : Tree, id : NodeId) -> Bool {
  guard self.alive_id(id) else { return false }
  let mut p = self.nodes.unsafe_get(id.at).parent
  while p >= 0 && self.nodes[p].slot {
    p = self.nodes[p].parent
  }
  p >= 0 && {
    let s = self.nodes[p].parent
    s >= 0 && self.nodes[s].scroll_held == p
  }
}

///|
/// The scene gone through in the order it is drawn: `f` given each node's content (where it is its own) and where the
/// window draws it and how opaque, composed as it goes from what holds it (none for a node not yet placed); drawn as
/// big as it is laid out (each_drawn_scaled: how big besides).
pub fn Tree::each_drawn(self : Tree, f : (Content, Double, Double, Double) -> Unit) -> Unit {
  self.each_drawn_scaled(fn(c, x, y, a, _) { f(c, x, y, a) })
}

///|
/// The scene gone through as each_drawn goes through it, `f` given besides how big each is drawn (its own scale and its
/// holders', View::scale: what it draws as big about where the window draws its origin).
/// `inputs_only`: what holds nothing that takes a finger or the pointer some way passed over whole (Node's `inputs_in`),
/// for what finds what takes a point.
pub fn Tree::each_drawn_scaled(
  self : Tree,
  f : (Content, Double, Double, Double, Double) -> Unit,
  inputs_only? : Bool = false,
) -> Unit {
  self.each_drawn_in_order(
    fn(_, _, c, x, y, a, s, _, _) {
      f(c, x, y, a, s)
      false
    },
    inputs_only~,
  )
}

///|
/// The scene gone through as each_drawn_scaled goes through it, `f` given besides where each would be drawn were
/// nothing in its way grown or shrunk (View::scale: where it is laid out and drawn off, what holds it so): where what
/// it draws is set on the pixels before it is drawn as big as it is, about that place (as an old view's are, painted
/// where they are laid out, then its looks).
pub fn Tree::each_drawn_laid(self : Tree, f : (Content, Double, Double, Double, Double, Double, Double) -> Unit) -> Unit {
  self.each_drawn_in_order(fn(_, _, c, x, y, a, s, ux, uy) {
    f(c, x, y, a, s, ux, uy)
    false
  })
}

///|
/// The scene gone through as each_drawn_laid goes through it, what a node holds passed over where `f` says so of it
/// (true: it draws all of it itself, as it was drawn before, Tree::drawn_rev). What holds nothing `draws` says draws
/// anything (a list's rows not made) passed over too, but what the window holds itself. `draws_rev`: how many times
/// what `draws` reads besides a node's content changed, where it says so (none: -1): what it said of each kept while
/// neither that nor the order nor whether any node draws anything of its own (its content's `draws_any`, all `draws`
/// reads of a content where it says one) changed, not asked again each walk.
pub fn Tree::each_drawn_laid_or_past(
  self : Tree,
  f : (Content, Double, Double, Double, Double, Double, Double) -> Bool,
  draws? : (Content) -> Bool,
  offsets? : (Content) -> Bool,
  draws_rev? : Int = -1,
) -> Unit {
  self.each_drawn_in_order(
    fn(_, _, c, x, y, a, s, ux, uy) { f(c, x, y, a, s, ux, uy) },
    drawing?=draws,
    offsets?,
    drawing_rev=draws_rev,
  )
}

///|
/// The scene gone through as each_drawn_laid goes through it, `f` given besides each one's place in the order (Tree's
/// `order`, what holds it there `order_holder`'s) and optionally its `PAINT_*` bitmask (`want_flags`).
fn Tree::each_drawn_in_order(
  self : Tree,
  f : (Int, Int, Content, Double, Double, Double, Double, Double, Double) -> Bool,
  drawing? : (Content) -> Bool,
  offsets? : (Content) -> Bool,
  drawing_rev? : Int = -1,
  inputs_only? : Bool = false,
  want_flags? : Bool = false,
) -> Unit {
  // (where each in the order is drawn, how opaque, how big, and where it would be were nothing grown, shrunk or drawn
  // off: kept for the next walk, one for each walk inside another's `f`; each place written
  // before what it holds reads it)
  let len = self.order.length()
  // (none kept past what the tree let go of: Tree::dispose, even from inside a walk)
  while self.walks.length() <= self.walking {
    self.walks.push(Walk::new())
  }
  let w = self.walks[self.walking]
  w.fit(len)
  self.walking = self.walking + 1
  let wx = w.x
  let wy = w.y
  let wa = w.a
  let ws = w.s
  let ux = w.ux
  let uy = w.uy
  // (`drawing`: whether a node draws anything, as the walker draws it: what holds nothing that does (a list's rows not
  // made, only as tall as they were) passed over whole, none of it given to `f`, but what the window holds itself (a
  // layer: what is under it painted first, as where it is in the window's stack says))
  // (as the last walk with the same `drawing_rev` worked it out, where neither the order nor whether any node draws
  // anything of its own changed since; a walk inside another's `f` its own)
  let cache = drawing_rev >= 0 && self.walking == 1
  let kept = cache && self.drawn_next_for == (self.draws_any_rev, drawing_rev, len)
  if cache && self.drawn_next.length() < len {
    self.drawn_next = FixedArray::make(len * 2, 0)
  }
  let nd = if cache { self.drawn_next } else { w.next_drawn }
  let passing = drawing is Some(_)
  if drawing is Some(draws) && !kept {
    let mut next = len
    for j = len - 1; j >= 0; j = j - 1 {
      match self.nodes.unsafe_get(self.order.unsafe_get(j)).content {
        Some(c) if draws(c) => next = j
        _ => ()
      }
      nd.unsafe_set(j, next)
    }
    if cache {
      self.drawn_next_for = (self.draws_any_rev, drawing_rev, len)
    }
  }
  let g = self.pixel_grid
  // (a page's list's rows on its host's grid (Tree::set_rows_grid): the place in the order of the holder of the rows
  // last come to (-1: none), what holds each of them there (a slot is in no order: its holder holds what it holds).
  // Found where what a column scrolls by its offset alone is, as every such holder is (View::scrolls), not looked for
  // at each node. A list's rows after a list of rows in one of them would not be put on the grid (what the walk would
  // ask at every node to know it is out of the inner again): such a list is a fault as it is made,
  // Tree::rows_list_nested_said.)
  let rg = self.rows_grid
  // (what flies: a container's old copy draws what it holds fainter than itself, Tree::held_a)
  let flying = self.flights.length() > 0
  let has_shared_moving = !self.shared_moving.is_empty()
  let nodes = self.nodes
  let order = self.order
  let order_holder = self.order_holder
  let order_end = self.order_end
  let has_stickies = !self.stickies.is_empty()
  let has_sec_stickies = !self.section_stickies.is_empty()
  let has_reveals = !self.reveals.is_empty()
  let has_map_checks = has_stickies || has_sec_stickies || has_reveals
  let paint_bits = if want_flags || has_map_checks {
    self.paint_map_bits_arr()
  } else {
    empty_paint_bits
  }
  let paint_bits_len = paint_bits.length()
  let mut rows_at = -1
  let mut i = 0
  let mut cur_len = len
  while i < cur_len {
    // (each read and written unchecked: `i` within `cur_len <= order.length()`, the order's three arrays as long as it,
    // each node it names one of the tree's, what holds it before it in the order, the walk's room fitted to `len`)
    let at = order.unsafe_get(i)
    let n = nodes.unsafe_get(at)
    let h = order_holder.unsafe_get(i)
    // (left out: it and all it holds, the order's run of them passed over at once)
    if n.out || (inputs_only && n.inputs_in == 0) {
      i = order_end.unsafe_get(i)
      continue
    }
    if passing && h > 0 && nd.unsafe_get(i) >= order_end.unsafe_get(i) {
      i = order_end.unsafe_get(i)
      continue
    }
    // (where it is in what holds it, drawn as big as that is; its own scale about its point: its origin drawn in as far
    // as that leaves it)
    // (drawn off where it is laid out, drawn only, by whole pixels where the host says how many a point, or exactly as
    // far as said where it says so: View::drawn_off)
    let look = n.look
    let mut ox = 0.0
    let mut oy = 0.0
    if !physical_equal(look.drawn_off, zero_pair_d) {
      ox = look.drawn_off.0
      oy = look.drawn_off.1
      // (whole pixels of the host's, in its own terms, as an old view's look's dx is before what holds it is drawn
      // bigger or smaller: draw.mbt's on_pixels(look.dx, scale))
      if (ox != 0.0 || oy != 0.0) && g > 0.0 && !look.drawn_exact {
        ox = (ox * g).round() / g
        oy = (oy * g).round() / g
      }
    }
    // (numbers each its own, no tuple of them made for each node)
    let mut s = n.ls
    let mut x = n.lx + ox
    let mut y = n.ly + oy
    if s != 1.0 {
      let d = 1.0 - s
      x = x + d * n.lpx
      y = y + d * n.lpy
    }
    let mut a = n.la
    // (and were nothing grown or shrunk nor drawn off: its words set on the pixels there, then drawn off by whole
    // pixels, as an old view's are painted where they are laid out and then moved by its look)
    let mut lx = n.lx
    let mut ly = n.ly
    // (as far as a column scrolls it now (Node's scroll_off), but where `offsets` says it is not: what it holds drawn
    // as it is placed in it, it drawn off as a whole by what hosts it, a page's list's header)
    if n.scroll_off is Some(_) {
      if n.list_rows && rg > 0.0 {
        rows_at = i
      }
      if (match (offsets, n.content) {
          (Some(o), Some(c)) => o(c)
          _ => true
        }) {
        let (sx, sy) = self.scroll_off_now(n)
        x = x + sx
        y = y + sy
        lx = lx + sx
        ly = ly + sy
      }
    }
    if h >= 0 {
      let bs = ws.unsafe_get(h)
      if bs != 1.0 {
        x = wx.unsafe_get(h) + bs * x
        y = wy.unsafe_get(h) + bs * y
        s = bs * s
      } else {
        x = wx.unsafe_get(h) + x
        y = wy.unsafe_get(h) + y
      }
      if flying {
        a = wa.unsafe_get(h) * a * self.held_a(order.unsafe_get(h))
        // (what flies apart from an old copy that holds it drawn nowhere in it: View::flies_apart)
        if self.apart_hidden(at) {
          a = 0.0
        }
      } else {
        a = wa.unsafe_get(h) * a
      }
      lx = ux.unsafe_get(h) + lx
      ly = uy.unsafe_get(h) + ly
      // (a mark over what flies: at its own size by its nearest corner, going as the way goes: Tree::mark_on_flight)
      if flying && n.flight_mark {
        match self.mark_on_flight(at, fn(o) { (wx[o], wy[o], ws[o]) }) {
          Some((mx, my, ms, ma)) => {
            x = mx
            y = my
            s = ms
            a = a * ma
          }
          None => ()
        }
      }
      // (a page's list's row on its host's pixels, drawn as big as it is laid out: its top the grid's own number for
      // where it is, however it was summed there: row_on_grid)
      if h == rows_at {
        if s == 1.0 {
          let was = y
          y = row_on_grid(y, rg)
          ly = row_on_grid(ly, rg)
          n.grid_put = y - was - n.near_rest
        } else {
          n.grid_put = 0.0
        }
      } else if rows_at >= 0 && (n.flip_in.2 != 1.0 || (n.flip_in.1 > 0.0 && self.grown_cut_at(at) > 0.0)) {
        // (grown from its top on its block's way (flip_in's), or cut as tall as that way has it (Tree::grown_cut_of):
        // where that way has it, its row's put on the grid taken back, so that its foot, which the way holds where it
        // is, is not seen to shake by half a pixel as its row is put on the grid frame by frame against its growth)
        // (never over the top of what cuts it as it is drawn, its row's or one in it: cut there as it opens)
        let (r, cut) = self.grid_row_of(at, rows_at, wy)
        if r >= 0 {
          y = dmax(y - nodes.unsafe_get(r).grid_put, dmin(y, cut))
        }
      }
    }
    // (on a flight's way: where the flight has it in the window, nothing that holds it counted, shared.mbt)
    if flying {
      match n.lift {
        Some(l) => {
          let (fx, fy, fa, fs) = self.lifted_place(n, l)
          x = fx
          y = fy
          a = fa
          s = fs
          lx = fx
          ly = fy
        }
        None => if has_shared_moving && n.share_stays && self.stays_hidden(n) { a = 0.0 }
      }
    } else if has_shared_moving && n.share_stays && self.stays_hidden(n) {
      a = 0.0
    }
    let mut map_bits = 0
    if has_map_checks || want_flags {
      if at < paint_bits_len {
        map_bits = paint_bits.unsafe_get(at)
      }
      if has_map_checks && map_bits != 0 {
        // (held at a top as what scrolls it moves: View::sticky / View::sticky_section; none said, nothing looked at)
        if has_stickies && (map_bits & PAINT_MAP_STICKY) != 0 && self.stickies.contains(at) {
          let dy = self.sticky_dy_plain_arrays(i, at, n, y, s, wy, ws)
          if dy != 0.0 {
            y = y + dy
            ly = ly + dy
          }
        } else if has_sec_stickies && (map_bits & PAINT_MAP_SEC_STICKY) != 0 && self.section_stickies.contains(at) {
          let dy = self.sticky_dy_section_arrays(at, n, y, s, ws)
          if dy != 0.0 {
            y = y + dy
            ly = ly + dy
          }
        }
        // (what reveals what it holds, its reveal not yet begun (a face still on its way to it): none of it seen, it
        // and all it holds, as the paint draws none of it: View::spatial_reveal)
        if has_reveals && (map_bits & PAINT_MAP_REVEAL) != 0 && self.reveal_waits(at, n.gen) {
          a = 0.0
        }
      }
    }
    wx.unsafe_set(i, x)
    wy.unsafe_set(i, y)
    wa.unsafe_set(i, a)
    ws.unsafe_set(i, s)
    ux.unsafe_set(i, lx)
    uy.unsafe_set(i, ly)
    match n.content {
      Some(c) => {
        let pflags = if want_flags && at != 0 {
          let holder_at = if h >= 0 { order.unsafe_get(h) } else { -1 }
          self.node_paint_flags_fast(at, holder_at, n, look, map_bits, paint_bits, paint_bits_len, flying)
        } else {
          0
        }
        let skip = f(i, pflags, c, x, y, a, s, lx, ly)
        // (only `f` can dispose or shrink `order`; sync `cur_len` here instead of calling `order.length()` on every
        // skipped node)
        let o_len = order.length()
        if o_len < cur_len {
          cur_len = o_len
        }
        if skip {
          // (what it holds drawn by `f` as it was: passed over, as one left out is)
          i = if i < cur_len { order_end.unsafe_get(i) } else { cur_len }
          continue
        }
      }
      None => ()
    }
    i = i + 1
  }
  self.walking = self.walking - 1
}

///|
/// Node `id` as the scene's walk finds it (Tree::each_drawn_laid), alone: its content, where the window draws it, how
/// opaque, how big and where it would be were nothing grown, shrunk or drawn off, worked out from the top down as the
/// walk works each out from what holds it, the same numbers; and its place in the order. None where the walk finds it
/// not: not in the order, left out (it or what holds it), or drawing nothing of its own.
pub fn Tree::drawn_one(
  self : Tree,
  id : NodeId,
) -> (Content, Double, Double, Double, Double, Double, Double, Int)? {
  guard self.alive_id(id) && id.at < self.order_of.length() else { return None }
  let i = self.order_of[id.at]
  guard i >= 0 && i < self.order.length() else { return None }
  guard self.nodes[id.at].content is Some(c) else { return None }
  // (where each of the path is drawn, by its place in the order: what a mark in it is carried by, Tree::mark_on_flight)
  let path_drawn : Map[Int, (Double, Double, Double)] = Map([])
  let path = self.drawn_path
  path.clear()
  let mut j = i
  while j >= 0 {
    path.push(j)
    j = self.order_holder[j]
  }
  let g = self.pixel_grid
  let mut rows_kids = false
  let mut row_put = 0.0
  let mut cut_y = @double.neg_infinity
  let mut x = 0.0
  let mut y = 0.0
  let mut a = 1.0
  let mut s = 1.0
  let mut ux = 0.0
  let mut uy = 0.0
  for k = path.length() - 1; k >= 0; k = k - 1 {
    let pk = path[k]
    let pat = self.order[pk]
    let n = self.nodes[pat]
    if n.out {
      return None
    }
    // (each as Tree::each_drawn_in_order works it out: written the same, the same numbers)
    let mut ox = n.look.drawn_off.0
    let mut oy = n.look.drawn_off.1
    if g > 0.0 && !n.look.drawn_exact && (ox != 0.0 || oy != 0.0) {
      ox = (ox * g).round() / g
      oy = (oy * g).round() / g
    }
    let mut nx = n.lx + ox + (1.0 - n.ls) * n.lpx
    let mut ny = n.ly + oy + (1.0 - n.ls) * n.lpy
    let mut na = n.la
    let mut ns = n.ls
    let mut lx = n.lx
    let mut ly = n.ly
    if n.scroll_off is Some(_) {
      let (sx, sy) = self.scroll_off_now(n)
      nx = nx + sx
      ny = ny + sy
      lx = lx + sx
      ly = ly + sy
    }
    if k < path.length() - 1 {
      nx = x + s * nx
      ny = y + s * ny
      na = a * na * (if self.flights.length() > 0 { self.held_a(self.order[path[k + 1]]) } else { 1.0 })
      if self.flights.length() > 0 && self.apart_hidden(pat) {
        na = 0.0
      }
      ns = s * ns
      lx = ux + lx
      ly = uy + ly
      // (a mark over what flies, as the walk has it: Tree::mark_on_flight)
      if n.flight_mark {
        match self.mark_on_flight(pat, fn(o) { path_drawn.get(o).unwrap_or((0.0, 0.0, 1.0)) }) {
          Some((mx, my, ms, ma)) => {
            nx = mx
            ny = my
            ns = ms
            na = na * ma
          }
          None => ()
        }
      }
      if rows_kids && ns == 1.0 {
        let was = ny
        ny = row_on_grid(ny, self.rows_grid)
        ly = row_on_grid(ly, self.rows_grid)
        row_put = ny - was - n.near_rest
        cut_y = @double.neg_infinity
      } else if rows_kids {
        row_put = 0.0
        cut_y = @double.neg_infinity
      } else if n.flip_in.2 != 1.0 || (n.flip_in.1 > 0.0 && self.grown_cut_at(pat) > 0.0) {
        // (as Tree::each_drawn_in_order: its row's put on the grid taken back, never over what cuts it)
        ny = dmax(ny - row_put, dmin(ny, cut_y))
      }
      if n.look.clips && ny > cut_y {
        cut_y = ny
      }
    }
    // (what it holds a page's list's rows on the grid, as the walk finds them (a slot is in no order: what it holds is
    // its holder's))
    rows_kids = n.list_rows && self.rows_grid > 0.0
    x = nx
    y = ny
    a = na
    s = ns
    ux = lx
    uy = ly
    match n.lift {
      Some(l) => {
        let (fx, fy, fa, fs) = self.lifted_place(n, l)
        x = fx
        y = fy
        a = fa
        s = fs
        ux = fx
        uy = fy
      }
      None => if n.share_stays && self.stays_hidden(n) { a = 0.0 }
    }
    // (held at a top, as the walk has it: View::sticky / View::sticky_section)
    if (!self.stickies.is_empty() && self.stickies.contains(pat)) ||
      (!self.section_stickies.is_empty() && self.section_stickies.contains(pat)) {
      let dy = self.sticky_dy_at(
        pk,
        pat,
        n,
        y,
        s,
        fn(o) { path_drawn.get(o).map_or(0.0, fn(p) { p.1 }) },
        fn(o) { path_drawn.get(o).map_or(1.0, fn(p) { p.2 }) },
      )
      if dy != 0.0 {
        y = y + dy
        uy = uy + dy
      }
    }
    // (what reveals what it holds not yet begun: none of it seen, as the walk has it: View::spatial_reveal)
    if !self.reveals.is_empty() && self.reveal_waits(pat, n.gen) {
      a = 0.0
    }
    path_drawn[pk] = (x, y, s)
  }
  Some((c, x, y, a, s, ux, uy, i))
}

///|
/// What a walk of the scene keeps of each in the order as it goes (Tree::each_drawn_in_order), kept for the next.
priv struct Walk {
  mut x : FixedArray[Double]
  mut y : FixedArray[Double]
  mut a : FixedArray[Double]
  mut s : FixedArray[Double]
  mut ux : FixedArray[Double]
  mut uy : FixedArray[Double]
  // (from each in the order, the first at or past it that draws anything of its own: Tree::each_drawn_in_order's
  // `drawing`)
  mut next_drawn : FixedArray[Int]
}

///|
fn Walk::new() -> Walk {
  { x: [], y: [], a: [], s: [], ux: [], uy: [], next_drawn: [] }
}

///|
/// Room for `len` in the order, at least (grown by half again past it: the order grows a little at a time).
fn Walk::fit(self : Walk, len : Int) -> Unit {
  if self.x.length() >= len {
    return
  }
  let room = len + len / 2 + 16
  self.x = FixedArray::make(room, 0.0)
  self.y = FixedArray::make(room, 0.0)
  self.a = FixedArray::make(room, 1.0)
  self.s = FixedArray::make(room, 1.0)
  self.ux = FixedArray::make(room, 0.0)
  self.uy = FixedArray::make(room, 0.0)
  self.next_drawn = FixedArray::make(room, 0)
}

///|
/// A node's content unfolded where the window draws it, as big as it is drawn.
fn unfolded(c : Content, x : Double, y : Double, a : Double, s : Double) -> Drawn {
  {
    id: c.id,
    x,
    y,
    w: c.w * s,
    h: c.h * s,
    alpha: a,
    ground: c.ground,
    ink: c.ink,
    words: c.words,
    rects: c.rects,
    shapes: c.shapes,
    lines: c.lines,
    tint: c.tint,
    radius: c.radius,
    corners: c.corners,
    edge: c.edge,
    ring: c.ring,
    image: c.image,
    image_for: c.image_for,
    image_cover: c.image_cover,
    image_contain: c.image_contain,
    image_cover_at: c.image_cover_at,
    image_fade: c.image_fade,
    image_in: c.image_in,
    glass: c.glass,
    adaptive_ink: c.adaptive_ink,
    words_look: c.words_look,
    runs: c.runs,
    runs_look: c.runs_look,
    runs_pressed: c.runs_pressed,
    runs_picked: c.runs_picked,
    runs_marks: c.runs_marks,
    shadow: c.shadow,
    halo: c.halo,
    hosted: c.hosted,
    clips: c.clips,
    clips_self: c.clips_self,
    clips_way: c.clips_way,
    words_center: c.words_center,
    words_breaks: c.words_breaks,
    words_optical: c.words_optical,
    words_tabular: c.words_tabular,
    glyphs_said: c.glyphs_said,
    ellipsis_past: c.ellipsis_past,
    picture: c.picture,
    bones: c.bones,
    bone_as: c.bone_as,
  }
}

///|
/// The scene unfolded, in order (a new array: for a test, or a host taking the window whole).
pub fn Tree::drawn(self : Tree) -> Array[Drawn] {
  let out = []
  // (a leaf grown in a block of a page's list on that block's way as tall as it is cut, as much of it as is seen:
  // Tree::grown_cut_of)
  self.each_drawn_scaled(fn(c, x, y, a, s) {
    let cut = self.grown_cut_of(c.id)
    let d = unfolded(c, x, y, a, s)
    out.push(if cut > 0.0 { { ..d, h: dmax(0.0, c.h - cut) * s } } else { d })
  })
  out
}

///|
/// Whether node `at` is a press target as Tree::drawn_held and the rest say it: it has a press (View::on_press) and is
/// not `inert`. `inert` is written by what it says itself (View::presses(false)), cleared as a node is made again, and
/// set on the old copy a shared element leaves where it flies (Tree::paired: that copy drawn fading out on the flight's
/// way, taking nothing). Not what holds it, nor whether it is leaving, in its bones or under a modal layer: what reads
/// this runs in a running app too (ui's Ctx::corners_after_layout, by Tree::laid_held_hosted: as it walks the tree, and
/// of each it kept on every frame an old view builds, no count of changes raised by it: a row pressed whole is the
/// corner container of an old view's box said `Inner` in it), so it is one field read, and a row that starts to leave
/// stays that box's container all the way out, its corner not worked out against another halfway.
fn Tree::presses_said(self : Tree, at : Int) -> Bool {
  self.nodes[at].on_press is Some(_) && !self.nodes[at].inert
}

///|
/// The scene unfolded as Tree::drawn has it, its corners as big as it is drawn too, each with what holds it as drawn (its index in the same array, -1: none
/// drawn round it) and whether it is a press target (Tree::presses_said: not one that says it takes none): for a check of
/// where things stand in what holds them (ui's corner rule). `scales`, where given: how big each is drawn pushed to it in
/// the same order, as the walk composes it (Tree::drawn_scale's, worked out once for all).
pub fn Tree::drawn_held(self : Tree, scales? : Array[Double]) -> Array[(Drawn, Int, Bool)] {
  let out : Array[(Drawn, Int, Bool)] = []
  // (each in the order's place, where it is in what is drawn: -1 where it draws nothing)
  let at_out : Array[Int] = Array::make(self.order.length(), -1)
  self.each_drawn_in_order(fn(i, _, c, x, y, a, s, _, _) {
    let mut h = self.order_holder[i]
    while h >= 0 && at_out[h] < 0 {
      h = self.order_holder[h]
    }
    at_out[i] = out.length()
    // (its corners as big as it is drawn, as its size is: where the window draws it, in the window's points; a leaf
    // grown in a block of a page's list on that block's way as tall as it is cut, as much of it as is seen:
    // Tree::grown_cut_of)
    let cut = self.grown_cut_of(c.id)
    let d = {
      ..unfolded(c, x, y, a, s),
      h: if cut > 0.0 { dmax(0.0, c.h - cut) * s } else { c.h * s },
      radius: c.radius * s,
      corners: c.corners.map(fn(k) { (k.0 * s, k.1 * s, k.2 * s, k.3 * s) }),
    }
    out.push((d, if h >= 0 { at_out[h] } else { -1 }, self.presses_said(c.id.at)))
    match scales {
      Some(sc) => sc.push(s)
      None => ()
    }
    false
  })
  out
}

///|
/// The scene as Tree::drawn_held has it, but each where it is laid out (Tree::laid_origin) as big as it is laid out, its
/// corner too: where an old view hosted in it is laid out, as the old frame lays it out (view_host.mbt's old_place),
/// what it holds worked out against it before it is drawn (ui's corners said Inner).
pub fn Tree::laid_held(self : Tree) -> Array[(Drawn, Int, Bool)] {
  let out : Array[(Drawn, Int, Bool)] = []
  let at_out : Array[Int] = Array::make(self.order.length(), -1)
  self.each_drawn_in_order(fn(i, _, c, x, y, a, _, _, _) {
    let mut h = self.order_holder[i]
    while h >= 0 && at_out[h] < 0 {
      h = self.order_holder[h]
    }
    at_out[i] = out.length()
    let (lx, ly) = self.laid_origin(c.id).unwrap_or((x, y))
    out.push((unfolded(c, lx, ly, a, 1.0), if h >= 0 { at_out[h] } else { -1 }, self.presses_said(c.id.at)))
    false
  })
  out
}

///|
/// The scene as Tree::laid_held has it, but only what `wanted` names, what holds each, and what lies laid out where
/// one of those does, as big (what holds it so, a ground laid beside it as a layer): what is worked out of an old view
/// hosted in it against what holds it (ui's corners said Inner), not all of the tree made into nodes for the few.
pub fn Tree::laid_held_toward(self : Tree, wanted : (Content) -> Bool) -> Array[(Drawn, Int, Bool)] {
  let len = self.order.length()
  let keep : Array[Bool] = Array::make(len, false)
  for i in 0..<len {
    match self.nodes[self.order[i]].content {
      Some(c) if wanted(c) => {
        let mut j = i
        while j >= 0 && !keep[j] {
          keep[j] = true
          j = self.order_holder[j]
        }
      }
      _ => ()
    }
  }
  let out : Array[(Drawn, Int, Bool)] = []
  let at_out : Array[Int] = Array::make(len, -1)
  self.each_drawn_in_order(fn(i, _, c, x, y, a, _, _, _) {
    let h0 = self.order_holder[i]
    // (one left out that is not kept holds nothing kept: none wanted under it, as what holds one wanted is kept, and none
    // laid out as its holder is, its holder left out; what it holds passed over whole)
    let (lx, ly) = if keep[i] || (h0 >= 0 && at_out[h0] >= 0) {
      self.laid_origin(c.id).unwrap_or((x, y))
    } else {
      return true
    }
    // (one not wanted nor holding one: kept only laid out as its holder is, kept, as big)
    if !keep[i] {
      let (hd, _, _) = out[at_out[h0]]
      if (hd.x - lx).abs() > 0.5 ||
        (hd.y - ly).abs() > 0.5 ||
        (hd.w - c.w).abs() > 0.5 ||
        (hd.h - c.h).abs() > 0.5 {
        return true
      }
    }
    let mut h = h0
    while h >= 0 && at_out[h] < 0 {
      h = self.order_holder[h]
    }
    at_out[i] = out.length()
    out.push((unfolded(c, lx, ly, a, 1.0), if h >= 0 { at_out[h] } else { -1 }, self.presses_said(c.id.at)))
    false
  })
  out
}

///|
/// What Tree::laid_held_toward gives of the nodes an old view is hosted in (Content's `hosted`), kept and given again,
/// the same array, while nothing it is worked out of changed: the order and each node's content (`draws_rev`: the order
/// made again, a node made, made again or let go), where each is placed, as opaque and whether left out (`places_rev`),
/// its flex place (`laids`: what Tree::laid_origin sums changes only as one is worked out, placed or not yet), the
/// order's length; never while the order is due to be made again (what holds a node changed before that) or anything
/// flies (the walk then takes what flies where its flight has it now); and each kept one's taking a press as it is said
/// now (Tree::presses_said, which no count says: one field read each, walked afresh where one differs). Nothing else
/// of it is worked out by the clock: a scroller's offset is not taken (each is where it is laid out, Tree::laid_origin),
/// and how opaque one is on a way is what Tree::place last placed it as, each frame of the way a place counted (ui's
/// corners read it: one as good as unseen is no container). It is the
/// tree's own: whoever reads it reads it only, never writing it nor anything in it. For ui's Ctx::corners_after_layout,
/// on every frame an old view builds.
pub fn Tree::laid_held_hosted(self : Tree) -> Array[(Drawn, Int, Bool)] {
  let key = (self.draws_rev, self.places_rev, self.order.length(), self.laids)
  if key == self.held_kept_for && !self.order_due && self.flights.is_empty() {
    let kept = self.held_kept
    let mut same = true
    for k in 0..<kept.length() {
      let (d, _, presses) = kept[k]
      if presses != self.presses_said(d.id.at) {
        same = false
        break
      }
    }
    if same {
      return kept
    }
  }
  self.held_walked = self.held_walked + 1
  let held = self.laid_held_toward(fn(c) { c.hosted })
  // (kept only where it can be said again: none while the order is due, or while anything flies)
  if !self.order_due && self.flights.is_empty() {
    self.held_kept = held
    self.held_kept_for = key
  } else {
    self.held_kept = []
    self.held_kept_for = (-1, -1, -1, -1)
  }
  held
}

///|
/// How many times Tree::laid_held_hosted walked the tree, not giving again what it kept: for a test of when it does.
pub fn Tree::held_walked(self : Tree) -> Int {
  self.held_walked
}

///|
/// Whether node `id` holds a node of its own in the scene now (one living, not left out of its row): what is drawn over
/// its ground, under the edge round it (an old view's box's border_over: drawn after what it holds).
pub fn Tree::holds_drawn(self : Tree, id : NodeId) -> Bool {
  guard self.alive_id(id) else { return false }
  // (by its index: no iterator made, asked of each node drawn with an edge)
  let kids = self.nodes[id.at].kids
  for i in 0..<kids.length() {
    let k = self.nodes[kids[i]]
    if k.live && !k.out {
      return true
    }
  }
  false
}

///|
/// Whether node `inner` is `outer` or held by it (both alive as they are named): what it draws drawn in it.
pub fn Tree::holds(self : Tree, outer : NodeId, inner : NodeId) -> Bool {
  let alive = fn(id : NodeId) {
    id.at >= 0 && id.at < self.nodes.length() && self.nodes[id.at].live && self.nodes[id.at].gen == id.gen
  }
  if !alive(outer) || !alive(inner) {
    return false
  }
  let mut q = inner.at
  while q >= 0 {
    if q == outer.at {
      return true
    }
    q = self.nodes[q].parent
  }
  false
}

///|
/// Whether node `inner` is `outer` or held by it, as Tree::holds says, read off the order as it was last worked out
/// (where each is in it, and where what it holds ends there) for two drawn in it, not gone up to through what holds
/// `inner`: for what is asked of each drawn as the scene is gone through (ui's view_paint, each drawn asked of all
/// still open round it).
pub fn Tree::holds_in_order(self : Tree, outer : NodeId, inner : NodeId) -> Bool {
  if !self.order_due {
    let nlen = self.nodes.length()
    let olen = self.order_of.length()
    let oa = outer.at
    let ia = inner.at
    if oa >= 0 && oa < nlen && oa < olen && ia >= 0 && ia < nlen && ia < olen {
      let on = self.nodes.unsafe_get(oa)
      let in_ = self.nodes.unsafe_get(ia)
      if on.live && on.gen == outer.gen && in_.live && in_.gen == inner.gen {
        let o = self.order_of.unsafe_get(oa)
        let i = self.order_of.unsafe_get(ia)
        if o >= 0 && i >= 0 && o < self.order_end.length() {
          return i >= o && i < self.order_end.unsafe_get(o)
        }
      }
    }
  }
  self.holds(outer, inner)
}

///|
/// Node `id` unfolded where the window draws it, where it lives and has been placed.
pub fn Tree::drawn_of(self : Tree, id : NodeId, drawn? : Bool = false) -> Drawn? {
  if id.at < 0 || id.at >= self.nodes.length() {
    return None
  }
  let n = self.nodes[id.at]
  guard n.live && n.gen == id.gen && n.content is Some(c) && self.held_from_root(id.at) && !self.out_at(id.at) else { return None }
  let (x, y, a, s) = self.projected(id.at, drawn~)
  Some(unfolded(c, x, y, a, s))
}

///|
/// Where node `id` is drawn in the window (Tree::drawn_of's x and y), how opaque and how big (its scale and its
/// holders', Tree::drawn_scale), where it lives and has been placed: none of what it draws unfolded.
pub fn Tree::drawn_place(self : Tree, id : NodeId) -> (Double, Double, Double, Double)? {
  if id.at < 0 || id.at >= self.nodes.length() {
    return None
  }
  let n = self.nodes[id.at]
  guard n.live && n.gen == id.gen && n.content is Some(_) && self.held_from_root(id.at) && !self.out_at(id.at) else { return None }
  Some(self.projected(id.at))
}

///|
/// Where node `at` is drawn in the window, how opaque and how big (its scale and its holders'), as it was last placed:
/// composed from the window down as each_drawn_scaled composes it (a slot adds nothing of its own). The one way the
/// window's terms and a node's are told apart: where it is drawn, where it takes a finger, where it is read out.
fn Tree::projected(
  self : Tree,
  at : Int,
  drawn? : Bool = false,
  for_beside? : Bool = false,
) -> (Double, Double, Double, Double) {
  let chain = []
  let mut i = at
  while i >= 0 {
    if !self.nodes[i].slot {
      chain.push(i)
    }
    i = self.nodes[i].parent
  }
  let mut x = 0.0
  let mut y = 0.0
  let mut a = 1.0
  let mut s = 1.0
  // (held at a top as what scrolls it moves, as the walk of the drawn has it (View::sticky, Tree::sticky_dy): the top
  // of the room the nearest column that scrolls shows in, how big that is, what holds each and how far past its foot
  // what holds one lets it go; none said, none of it looked at)
  let sticks = !self.stickies.is_empty() || !self.section_stickies.is_empty()
  let mut room_y = 0.0
  let mut room_s = 1.0
  let mut held_y = 0.0
  let mut held_s = 1.0
  let mut held_lh = 0.0
  let mut extra = 0.0
  for k = chain.length() - 1; k >= 0; k = k - 1 {
    let m = self.nodes[chain[k]]
    if sticks {
      if m.scroll_off is Some(_) {
        room_y = y
        room_s = s
        extra = 0.0
      }
      match self.sticky_extra.get(chain[k]) {
        Some((g, e)) if g == m.gen => extra = e
        _ => ()
      }
      held_y = y
      held_s = s
      held_lh = if k < chain.length() - 1 { self.nodes[chain[k + 1]].lh } else { 0.0 }
    }
    // (and as far as a column scrolls it now: Node's scroll_off)
    let (sx, sy) = self.scroll_off_now(m)
    // (and, asked `drawn`, as far as it is drawn off where it is laid out: View::drawn_off, as the paint has it; what
    // places an old view, takes a finger or is read out goes by where it is laid out, the old view moved where it is
    // drawn as it is painted, Ctx::moved_shift)
    let (ox, oy) = if drawn { m.look.drawn_off } else { (0.0, 0.0) }
    let ms = if for_beside && !m.look.scale_for_beside { 1.0 } else { m.ls }
    x = x + s * (m.lx + sx + ox + (1.0 - ms) * m.lpx)
    y = y + s * (m.ly + sy + oy + (1.0 - ms) * m.lpy)
    a = a * m.la * (if k < chain.length() - 1 && self.flights.length() > 0 { self.held_a(chain[k + 1]) } else { 1.0 })
    s = s * ms
    // (on a flight's way: where the flight has it, shared.mbt)
    match m.lift {
      Some(l) => {
        let (fx, fy, fa, fs) = self.lifted_place(m, l)
        x = fx
        y = fy
        a = fa
        s = fs
      }
      None => if m.share_stays && self.stays_hidden(m) { a = 0.0 }
    }
    if sticks && k < chain.length() - 1 {
      let dy = self.sticky_offset_for(chain[k], m, y, s, room_y, room_s, held_y, held_s, held_lh, extra, with_drawn_off=drawn)
      if dy != 0.0 {
        y = y + dy
      }
    }
  }
  (x, y, a, s)
}

///|
/// The side the nearest that holds node `id` (it too) and goes beside another (View::beside) went on as it was placed
/// now (the side it was said to go on, or the other where it had not the room): for what hosts an old view in the tree
/// (@ui.old), which builds by where it is placed; none where nothing holding it goes beside another, or none was placed
/// yet.
pub fn Tree::went_over(self : Tree, id : NodeId) -> Side? {
  guard self.alive_id(id) else { return None }
  let mut i = id.at
  while i >= 0 {
    let n = self.nodes[i]
    if n.beside is Some(_) {
      return n.went
    }
    i = n.parent
  }
  None
}

///|
/// Where node `id` is laid out in the window by its layout alone, as each_drawn_scaled goes down to it (a slot adds
/// nothing of its own): each holder's place in what holds it as laid out, with no offset (View::offset, a page slid
/// by its width), no scale, and none of what places one beside another (View::beside) — so what moves or fades it, or
/// what holds it, leaves it where it is, and only its layout moves it. Where what draws it as it is laid out (an old
/// view, hosted) is laid out once, and moved to where it is drawn (Tree::projected) as it is painted. None for one let go.
pub fn Tree::laid_origin(self : Tree, id : NodeId) -> (Double, Double)? {
  guard self.alive_id(id) else { return None }
  let mut x = 0.0
  let mut y = 0.0
  let mut i = id.at
  while i >= 0 {
    let n = self.nodes[i]
    if !n.slot {
      x = x + n.flex.left
      y = y + n.flex.top
    }
    i = n.parent
  }
  Some((x, y))
}

///|
/// A press at (x, y): the topmost node drawn there that does something when pressed does it, outside any tracking, as
/// one change. True if one did. Found where it is drawn (its holders' offsets with its own: View::rect).
pub fn Tree::press(self : Tree, x : Double, y : Double) -> Bool {
  // (one moment for all of it: what is where then, whatever frame came before)
  let at = self.time_now()
  self.bring_to(at)
  match self.target_at(x, y) {
    Pressed(id) => self.run_press_at(id, at, place=(x, y))
    _ => false
  }
}

///|
/// What hosts the tree told as there is first something for a frame to do (it asks for a frame).
pub fn Tree::on_due(self : Tree, f : () -> Unit) -> Unit {
  self.on_due = f
}

///|
/// What hosts the tree told as a node's pointer's shape is said anew (View::cursor), at that change: what shows the
/// pointer's shape again where that is the shape the pointer shows; no frame asked for it.
pub fn Tree::on_cursor(self : Tree, f : () -> Unit) -> Unit {
  self.on_cursor = f
}

///|
/// What hosts the tree told as what may take input changes (a modal layer said on, what is drawn over what, a node let
/// go, leaving, said to take no press), once the change doing it is committed whole: what it holds of its own (a press
/// held on an old view, a back gesture) asks whether it may still take input (Tree::takes_presses), at that cause.
pub fn Tree::on_modals(self : Tree, f : () -> Unit) -> Unit {
  self.on_modals = f
}

///|
/// A node drawn by what hosts the tree (the old view, built its own way, in this node's place, as it is laid out, drawn
/// off and drawn in order), made by `make` as any node is (its size, its place; by default
/// the room its holder leaves it).
pub fn View::hosted(self : View, make? : (View) -> Unit = fn(v) { v.grow(Is(1.0)) |> ignore }) -> View {
  let tree = self.tree
  self.box(fn(v) {
    tree.nodes[v.at].hosted = true
    tree.kids_seek_invalidate()
    tree.soft_min_applied(v.at)
    tree.inputs_own_said(v.at)
    tree.said_marked(v.at, kids=true)
    tree.hosting = v.at
    make(v)
  })
}

///|
/// Whether node `id` is all the tree draws or presses: every other node it draws (the window's aside) shows nothing and
/// takes no press (boxes that only lay out what they hold).
pub fn Tree::alone(self : Tree, id : NodeId) -> Bool {
  let mut alone = true
  self.each_drawn(fn(c, _, _, _) {
    if c.id != id && c.id.at != 0 {
      let n = self.nodes[c.id.at]
      if c.draws() || n.on_press is Some(_) || n.on_drag is Some(_) || n.top_row {
        alone = false
      }
    }
  })
  alone
}

///|
/// Whether something was told since it was last brought (a binding's read changed, a structure, a look): what hosts it
/// brings it before it draws (Tree::frame), whatever told it as the frame went (a message taken in it).
pub fn Tree::told_since(self : Tree) -> Bool {
  self.due
}

///|
/// The node hosting the old view, where there is one.
pub fn Tree::hosting(self : Tree) -> NodeId? {
  if self.hosting < 0 {
    None
  } else {
    Some({ at: self.hosting, gen: self.nodes[self.hosting].gen })
  }
}

///|
/// What a press at a point is for: a node that does something when pressed, the old view in the node hosting it, or
/// nothing of the tree's.
#derive(Eq, Debug)
pub(all) enum Target {
  Pressed(NodeId)
  Dragged(NodeId)
  Hosted(NodeId)
  /// a top row of the app's own, what moves the window (View::moves_window)
  TopRow(NodeId)
  Nothing
}

///|
/// Where a node takes a finger as it is drawn now (Tree::finger_areas).
#derive(Eq, Debug)
pub(all) enum FingerAreas {
  /// rects of the window (x0, y0, x1, y1): none where it takes none
  InWindow(Array[(Double, Double, Double, Double)])
  /// all of it drawn, where what it hosts takes one (View::hosted_takes; a hosted node saying nothing of it)
  AsItHosts
}

///|
/// Where in the window node `id` takes a finger as it is drawn now, at the logic's moment (Tree::target_at's): none where
/// it is not drawn, or takes none (it or what holds it leaving or said to take none, a modal layer over it that it is
/// not in); where it hosts another's and says nothing else of it, as that finds it; else its box, or what it says it
/// takes of it (View::takes).
pub fn Tree::finger_areas(self : Tree, id : NodeId) -> FingerAreas {
  let none = InWindow([])
  guard self.alive_id(id) && !self.pressless_at(id.at) && self.nodes[id.at].content is Some(c) else { return none }
  let n = self.nodes[id.at]
  let (x, y, _, s) = self.projected(id.at)
  self.areas_of(n, x, y, c.w, c.h, s)
}

///|
/// (Node `n`, `w` by `h` in its own terms, drawn at (x, y) in the window `s` as big: where it takes a finger there.)
fn Tree::areas_of(self : Tree, n : Node, x : Double, y : Double, w : Double, h : Double, s : Double) -> FingerAreas {
  self.takes_said(n)
  match n.takes {
    Some(Areas(_)) => {
      // (read by what the node owns for it: Tree::takes_rects)
      let rs = self.takes_rects(n, w, h, self.logic_said())
      InWindow(
        rs
        .iter()
        .filter_map(fn(r) {
          let x0 = x + s * (if r.0 > 0.0 { r.0 } else { 0.0 })
          let y0 = y + s * (if r.1 > 0.0 { r.1 } else { 0.0 })
          let x1 = x + s * (if r.2 < w { r.2 } else { w })
          let y1 = y + s * (if r.3 < h { r.3 } else { h })
          if x1 > x0 && y1 > y0 {
            Some((x0, y0, x1, y1))
          } else {
            None
          }
        })
        .collect(),
      )
    }
    Some(AsHosted(_)) => AsItHosts
    None => if n.hosted { AsItHosts } else { InWindow([(x, y, x + w * s, y + h * s)]) }
  }
}

///|
/// Where in the window what of the tree's own is drawn over node `id` takes a finger now (a press or a hold: nodes drawn
/// after it, those it holds too, taking presses, each where it takes one: Tree::finger_areas), what it hosts not of
/// it: rects of the window (x0, y0, x1, y1). What a host drawing in it is told covers what it draws, with what is over
/// it of what it hosts.
pub fn Tree::taken_over(self : Tree, id : NodeId) -> Array[(Double, Double, Double, Double)] {
  let out = []
  guard self.alive_id(id) else { return out }
  let past = Ref(false)
  self.each_drawn_scaled(fn(c, cx, cy, _, s) {
    if c.id == id {
      past.val = true
      return
    }
    if !past.val || self.pressless_at(c.id.at) {
      return
    }
    let n = self.nodes[c.id.at]
    if n.hosted || (n.on_press is None && n.on_drag is None && !n.top_row) {
      return
    }
    match self.areas_of(n, cx, cy, c.w, c.h, s) {
      InWindow(rs) => out.append(rs)
      AsItHosts => ()
    }
  })
  out
}

///|
/// Whether a press on node `id` moves the window now (View::moves_window).
pub fn Tree::moves_window(self : Tree, id : NodeId) -> Bool {
  self.alive_id(id) && self.nodes[id.at].moves_window
}

///|
/// Whether node `at` takes a finger or the pointer some way, told anew as one of those it says changes: what holds it
/// counts it among those it holds (Node's `inputs_in`).
fn Tree::inputs_own_said(self : Tree, at : Int) -> Unit {
  let n = self.nodes[at]
  if !n.live {
    return
  }
  let own = n.on_press is Some(_) ||
    n.on_drag is Some(_) ||
    n.hosted ||
    n.top_row ||
    n.points ||
    n.pointed_cell is Some(_) ||
    n.claims is Some(_)
  if own != n.inputs_own {
    n.inputs_own = own
    self.inputs_count(at, if own { 1 } else { -1 })
  }
}

///|
/// Whether the pointer over it is over it alone, taking no press nor hold there for it: said to point (View::points), or
/// read as pointed at (View::pointed) where it takes nothing else of the hand and was never said whether it points
/// (said not to, as the web's `pointer-events: none`, it is not).
fn Node::points_alone(self : Node) -> Bool {
  self.points ||
  (
    !self.points_said &&
    self.pointed_cell is Some(_) &&
    self.on_press is None &&
    self.on_drag is None &&
    !self.hosted &&
    !self.top_row &&
    self.claims is None
  )
}

///|
/// Node `at` and each that holds it counting `d` more that take a point among what they hold.
fn Tree::inputs_count(self : Tree, at : Int, d : Int) -> Unit {
  let mut i = at
  while i >= 0 {
    let n = self.nodes[i]
    n.inputs_in = n.inputs_in + d
    i = n.parent
  }
}

///|
/// What a press at (x, y) is for: the topmost node drawn there (by the order drawn, where the scene composed draws it:
/// the same places as what is drawn) that is held (View::on_drag), does something when pressed or hosts the old view;
/// or one drawn over it smaller than a press's room whose room holds (x, y), the nearest (Tree::reached). The one
/// answer of what a point is for: a press down, its let go landing on what it went down on, the pointer lighting what
/// it is over (Tree::follow_point), View::finger_target.
pub fn Tree::target_at(self : Tree, x : Double, y : Double) -> Target {
  self.target_in(x, y, tracked=false).0
}

///|
/// Whether a finger at (x, y) in the window is on what content `c` draws (drawn at (cx, cy), `s` as big: as the scene is
/// composed, Tree::projected) and is taken there: it is drawn there, takes presses (neither leaving nor held by what
/// is, nor said to take none), and takes it where it is in its own terms (View::takes, read `tracked` or not, as of
/// `at`).
fn Tree::finger_on(
  self : Tree,
  c : Content,
  cx : Double,
  cy : Double,
  s : Double,
  x : Double,
  y : Double,
  at : Double,
  tracked~ : Bool,
  wheel? : Bool = false,
) -> Bool {
  if x < cx || y < cy || x >= cx + c.w * s || y >= cy + c.h * s {
    return false
  }
  // (a wheel's: as a press's, but on under a modal layer that lets the wheel through, Tree::wheelless_at)
  let kept = if wheel { self.wheelless_at(c.id.at) } else { self.pressless_at(c.id.at) }
  if kept {
    return false
  }
  // (within what holds it bounds it to: View::bounds_input)
  let (bx0, by0, bx1, by1) = self.input_bounds(c.id)
  if x < bx0 || y < by0 || x >= bx1 || y >= by1 {
    return false
  }
  let n = self.nodes[c.id.at]
  let (lx, ly) = ((x - cx) / s, (y - cy) / s)
  if tracked {
    self.takes_here(n, lx, ly, c.w, c.h, at)
  } else {
    @signals.untracked(fn() { self.takes_here(n, lx, ly, c.w, c.h, at) })
  }
}

///|
/// The same, what decides where a node takes it (View::takes) read `tracked` (followed by what asks it: Tree::point_at)
/// or not, and whether what it found was reached from round it (`near`, Tree::reached).
fn Tree::target_in(self : Tree, x : Double, y : Double, tracked~ : Bool) -> (Target, Bool) {
  // (the logic's moment, what is where taken as of then: View::takes)
  let at = self.logic_said()
  let least = self.least_now()
  let found : Array[Target] = []
  // (each found's place in the walk and its box; what is drawn small near (x, y), passed: Tree::near_said, found in
  // the same walk, none walked again)
  let orders : Array[Int] = []
  let boxes : Array[(Double, Double, Double, Double)] = []
  let near : Array[Near] = []
  let order = Ref(0)
  // (the last drawn there that hides what is under it: Node::covers)
  let covered = Ref(-1)
  self.each_drawn_scaled(fn(c, cx, cy, a, s) {
    let o = order.val
    order.val = o + 1
    self.work.found_walked = self.work.found_walked + 1
    let n = self.nodes[c.id.at]
    // (a completely unseen node at rest lets presses pass through unless it explicitly opts in via View::takes_unseen)
    if a <= unseen_alpha && !n.takes_unseen && self.unseen_at_rest(c.id.at) {
      return
    }
    // (a gesture answering a hold alone, or one only pointed at, takes no press nor drag: what is under it does, as
    // were it not there)
    if n.hold_only is Some(_) || n.points {
      return
    }
    if self.finger_on(c, cx, cy, s, x, y, at, tracked~) {
      // (one that takes over holds (View::claims) takes none at its own down: it is found as it moves)
      let t = if n.on_drag is Some(_) && n.claims is None {
        Dragged(c.id)
      } else if n.on_press is Some(_) {
        Pressed(c.id)
      } else if n.hosted {
        Hosted(c.id)
      } else if n.top_row {
        TopRow(c.id)
      } else {
        if self.covers_at(c.id, a, x, y) {
          covered.val = o
          let mut w = 0
          for i in 0..<found.length() {
            let keep = match found[i] {
              Pressed(id) | Dragged(id) | TopRow(id) => !self.covers_over(id, c.id)
              Hosted(_) => true
              Nothing => false
            }
            if keep {
              found[w] = found[i]
              orders[w] = orders[i]
              boxes[w] = boxes[i]
              w = w + 1
            }
          }
          found.truncate(w)
          orders.truncate(w)
          boxes.truncate(w)
          near.retain(fn(k) {
            match k.target {
              Pressed(id) | Dragged(id) => !self.covers_over(id, c.id)
              _ => false
            }
          })
        }
        return
      }
      found.push(t)
      orders.push(o)
      boxes.push((cx, cy, cx + c.w * s, cy + c.h * s))
    } else {
      self.near_said(n, c, cx, cy, s, x, y, least, o, near)
    }
  }, inputs_only=true)
  let top = self.chosen(found, x, y)
  let (top_order, top_box) = match found.search(top) {
    Some(i) => (orders[i], boxes[i])
    None => (-1, (0.0, 0.0, 0.0, 0.0))
  }
  let res = self.reached(top, top_order, top_box, near, x, y, least, covered=covered.val)
  (res, res != top)
}

///|
/// What is pointed at (View::pointed) where the pointer followed (Tree::follow_point) is over `t`, the one way the tree
/// and what hosts it say it: what says it is pointed at alone over all that takes it there (View::points); else what
/// takes a press or a hold there; else nothing.
pub fn Tree::pointed_of(self : Tree, t : Target) -> NodeId? {
  // (while a node held captures the pointer (View::on_drag's `captures`) it alone is pointed at, and only while the
  // pointer is over it: what the pointer passes over meanwhile is not, its hover and its tip not told, as a captured
  // pointer's are not on the web (setPointerCapture); let go, what is under a still pointer is pointed at again:
  // Tree::held_to)
  match self.held {
    Some(h) if self.alive_id(h) && self.nodes[h.at].drag_captures =>
      return match t {
        Pressed(id) | Dragged(id) if id == h => Some(id)
        _ => None
      }
    _ => ()
  }
  match self.points_hover {
    Some(id) => Some(id)
    None =>
      match t {
        Pressed(id) | Dragged(id) => Some(id)
        _ => None
      }
  }
}

///|
/// What says it is pointed at alone (View::points) the pointer followed (Tree::follow_point) is over, where that is over
/// all that takes the pointer there: what is lit there and shapes the pointer (View::cursor), whatever is under it; none,
/// what takes it there does (Tree::pointed_of).
pub fn Tree::points_now(self : Tree) -> NodeId? {
  self.points_hover
}

///|
/// What says it is pointed at alone (View::points) the pointer at (x, y) is over, where that is drawn over all that
/// takes it there (what target_in finds: what presses, what is held, an old view, a top row): followed, as target_in.
fn Tree::points_over(self : Tree, x : Double, y : Double) -> NodeId? {
  let at = self.logic_said()
  let found : Ref[NodeId?] = Ref(None)
  self.each_drawn_scaled(fn(c, cx, cy, a, s) {
    let n = self.nodes[c.id.at]
    if a <= unseen_alpha && !n.takes_unseen && self.unseen_at_rest(c.id.at) {
      return
    }
    if self.finger_on(c, cx, cy, s, x, y, at, tracked=true) {
      if n.points_alone() {
        found.val = Some(c.id)
      } else if (n.on_drag is Some(_) && n.claims is None && n.hold_only is None) ||
        n.on_press is Some(_) ||
        n.hosted ||
        n.top_row {
        found.val = None
      } else if self.covers_at(c.id, a, x, y) {
        match found.val {
          Some(prev) if self.covers_over(prev, c.id) => found.val = None
          _ => ()
        }
      }
    }
  }, inputs_only=true)
  found.val
}

///|
/// What takes a finger at (x, y) of `found` (all that takes it there, in the order they are drawn): the topmost, unless
/// the host says another of them does (Tree::on_target); none, nothing. Only one of `found`, whatever the host says.
fn Tree::chosen(self : Tree, found : Array[Target], x : Double, y : Double) -> Target {
  match found.last() {
    Some(t) => {
      let said = (self.retarget)(t, found, x, y)
      if found.contains(said) {
        said
      } else {
        t
      }
    }
    None => Nothing
  }
}

///|
/// What hosts the tree tells what it found takes a finger at (x, y) in the window (the topmost of `found`, all that
/// takes it there in the order they are drawn), and asks what takes it instead (one of `found`): for what one node
/// hosted said of another (that it yields a point to what that one hosts takes there). Not said: what was found.
pub fn Tree::on_target(self : Tree, f : (Target, Array[Target], Double, Double) -> Target) -> Unit {
  self.retarget = f
}

///|
/// What hosts the tree is told as a column of it gliding on by itself sets out (View::scrolls' fling: let go at a
/// speed), `glides`: which column (its own number) and how to ask when its glide ends as it is then (none: at rest,
/// held again, stopped), what waits on what moves (a test's run to rest) reading it as an old view's list's glide; and,
/// `gone`, as that column is let go.
pub fn Tree::on_glides(self : Tree, glides : (Int, () -> Double?) -> Unit, gone : (Int) -> Unit) -> Unit {
  self.glides = glides
  self.glides_gone = gone
}

///|
/// What hosts the tree is told as a node says something of it moves (View::said_moving), `moves`: its key (the same
/// for what moves again), what it is and who told it, and when it is at rest as of a moment (-1 done), what waits on
/// what moves (a test's run to rest, Tester::moving, rest_of) reading it as an old view's motion.
pub fn Tree::on_moves(self : Tree, moves : (String, String, (Double) -> Double) -> Unit) -> Unit {
  self.moves = moves
}

///|
/// Says something of this node moves, set out now by its cause: `key` the same each time it is told to go again,
/// `what` what it is and who told it (what a test names it by: Tester::rest_of), `rest` when it is at rest as of a
/// moment (-1 done). Only what waits on what moves reads it; how it is drawn is the node's own (its look's moment).
pub fn View::said_moving(self : View, key : String, what : String, rest : (Double) -> Double) -> Unit {
  (self.tree.moves)(key, what, rest)
}

///|
/// What hosts the tree is told as a column of it moves what it scrolls by its offset alone (Node's scroll_off: a page's
/// list up and down, its bar's thumb), which column (`moved`): nothing of it placed or drawn anew, so nothing asks a
/// frame for it but this; where it moved, as of the moment drawn, is Tree::scroll_off_of's.
pub fn Tree::on_offset(self : Tree, moved : (NodeId) -> Unit) -> Unit {
  self.offset_moved = moved
}

///|
/// Column `at` (View::scrolls) moved what it scrolls by its offset alone (Node's scroll_off), at the logic's moment: what
/// the pointer is within told anew where it is a mouse's (Tree::withins_told: what is under it moved, the pointer not),
/// what goes beside one of what it holds placed again (View::beside: the popover of a row of it goes with it), and what
/// hosts the tree told (Tree::on_offset).
fn Tree::offset_told(self : Tree, at : Int) -> Unit {
  guard at >= 0 && at < self.nodes.length() && self.nodes[at].live else { return }
  let id = { at, gen: self.nodes[at].gen }
  if self.pointer_xy.0 >= 0.0 {
    self.pointer_still_holds() |> ignore
    self.withins_told() |> ignore
  }
  for b in self.besides_at {
    match self.nodes[b].beside {
      Some(s) if self.nodes[b].live && self.alive_id(s.anchor) && self.holds_at(at, s.anchor.at) =>
        self.place_marked_at(b)
      _ => ()
    }
  }
  (self.offset_moved)(id)
}

///|
/// How far node `n` is drawn off by the column that scrolls it (Node's scroll_off) at the moment what is drawn is drawn,
/// read once, nothing followed: what moves it says so (Tree::on_offset). Nothing where none does.
fn Tree::scroll_off_now(self : Tree, n : Node) -> (Double, Double) {
  match n.scroll_off {
    Some(f) => @signals.untracked(fn() { f(self.clock.get()) })
    None => (0.0, 0.0)
  }
}

///|
/// How far node `id` is drawn off at `t` by the column that scrolls it (Node's scroll_off: a page's list's held, its
/// bar's thumb), read once, nothing followed; none where nothing scrolls it so (or it is let go).
pub fn Tree::scroll_off_of(self : Tree, id : NodeId, t : Double) -> (Double, Double)? {
  guard self.alive_id(id) else { return None }
  match self.nodes[id.at].scroll_off {
    Some(f) => Some(@signals.untracked(fn() { f(t) }))
    None => None
  }
}

///|
/// The column that scrolls node `id` by its offset alone (Node's scroll_off): -1 where none does.
pub fn Tree::scroll_off_by(self : Tree, id : NodeId) -> Int {
  guard self.alive_id(id) else { return -1 }
  if self.nodes[id.at].scroll_off is Some(_) {
    self.nodes[id.at].scroll_by
  } else {
    -1
  }
}

///|
/// When what column `at` (View::scrolls) is on by itself ends as it is now (Scroll::glides_till: a fling, a wheel's
/// notches easing in, what shows past an end going back), nothing followed: none at rest, held, or where it scrolls
/// nothing.
pub fn Tree::glide_end_of(self : Tree, at : Int) -> Double? {
  guard at >= 0 && at < self.nodes.length() && self.nodes[at].live else { return None }
  match self.scrolls_at.get(at) {
    Some(s) => s.glides_till()
    None => None
  }
}

///|
/// `f` done once all of it is laid out as it is next (sizes told: View::laid_size_told), as one with that layout, whether
/// anything it follows came out otherwise or not: what waits on where a change it made leaves things (a page's list's
/// fling toward its foot as what is above it grew, Scroll::grew_above).
fn Tree::once_laid_out(self : Tree, f : () -> Unit) -> Unit {
  self.laid_waits.push(f)
  self.marked()
}

///|
/// How a page's list (Scroll::list) moves where what hosts the tree draws it, as it is asked (as the platform's own
/// lists: an old view's list's way there), and how many pixels a point is there (Android's fling and stretch are in
/// them); none said, the desktop's, at 1.
pub fn Tree::lists_feel(self : Tree, f : () -> (ListFeel, Double)) -> Unit {
  self.list_feel = f
}

///|
/// Whether the pointer now drags what scrolls (a page's list, a plain column, a row scrolled across) as a finger does,
/// as it is asked: not where a desktop's page says the mouse drags no list (the wheel and the trackpad scroll it, a
/// drag is the pointer's own: words picked), its column then taking over no hold to scroll (View::scrolls' `claims`),
/// nor one scrolled across (a code block, a table), as an old view's sideways box is not (ui's claim_down): the wheel,
/// the trackpad and its bar scroll it. None said, it does.
/// The bridge of the old frames' saying (ui's Ctx::mouse_drags_lists, the last said holding): once the frames are
/// nodes, the tree's own.
pub fn Tree::pointer_drags_scroll(self : Tree, f : () -> Bool) -> Unit {
  self.drags_scroll = f
}

///|
/// Whether motion is reduced where what hosts the tree draws it, as it is asked: what a structure makes or lets go
/// there at once, no way made (View::comes); none said, not.
pub fn Tree::reduces_motion(self : Tree, f : () -> Bool) -> Unit {
  self.motion_reduced = f
}

///|
/// Node `id` pressed (Tree::target_at's): its callback run outside any tracking, as one change, if it lives.
pub fn Tree::run_press(self : Tree, id : NodeId) -> Bool {
  self.run_press_at(id, self.time_now())
}

///|
/// It pressed now by what is no press delivered to it (a gesture of its own that ends in one, a moment, a reaction):
/// taken as one delivered is (Tree::run_press_at), so none where the hand's would be none (let go or leaving, it or
/// what holds it said to take none, left out of its row or in its bones, a modal layer over it that does not hold
/// it), what it opens or shuts held where it is (press_stays.mbt), its on_press run outside any tracking as one change:
/// in an event already, part of that one; else an event of now. Whether it was pressed.
pub fn View::press(self : View) -> Bool {
  self.tree.run_press(self.id())
}

///|
/// Node `id` pressed as a screen reader asks it, at `at`: as one event of that moment, what had ended by then settled
/// first, what it says worked out as of then, then asked whether it is read out so (it says what it is, nothing over it
/// hides it: Tree::said_now), whether it takes a press now as a finger's would be taken (it lives, takes presses, is
/// held by no modal layer it is not in) and has something done by one; only then its press. Whether it was.
pub fn Tree::activate_at(self : Tree, id : NodeId, at : Double) -> Bool {
  let pressed = Ref(false)
  self.event(at, fn() {
    // (what it says as of then: its bindings marked worked out first, Tree::pull)
    self.pull()
    if !self.takes_presses(id) || !self.allows(id) || self.leaving_at(id.at) || !self.said_now(id.at) {
      return
    }
    match self.nodes[id.at].on_press {
      Some(f) => {
        pressed.val = true
        let held = self.press_stays(id)
        f()
        held()
      }
      None => ()
    }
  })
  pressed.val
}

///|
/// What a step up (`by` 1) or down (-1) asked of it does (a slider's, as a screen reader moves it: its Increment and
/// Decrement): run outside any tracking, as one change, as a press is (View::on_press).
pub fn View::on_step(self : View, f : (Int) -> Unit) -> View {
  guard self.live() is Some(n) else { return self }
  n.on_step = Some(f)
  self.tree.said_marked(self.at, words=false, state=true)
  self
}

///|
/// A step `by` asked of node `id` at moment `at` (a screen reader's Increment, 1, or Decrement, -1), done as its
/// press would be (Tree::activate_at): where it takes it now. Whether it was taken.
pub fn Tree::step_at(self : Tree, id : NodeId, by : Int, at : Double) -> Bool {
  let stepped = Ref(false)
  self.event(at, fn() {
    self.pull()
    if !self.takes_presses(id) || !self.allows(id) || self.leaving_at(id.at) || !self.said_now(id.at) {
      return
    }
    match self.nodes[id.at].on_step {
      Some(f) => {
        stepped.val = true
        f(by)
      }
      None => ()
    }
  })
  stepped.val
}

///|
/// Whether node `id` lives (this making of its index).
pub fn Tree::lives(self : Tree, id : NodeId) -> Bool {
  self.alive_id(id)
}

///|
/// Whether what node `id` holds may be read out and acted on as a screen reader asks, as the tree is now (its bindings
/// marked worked out first): it lives, no modal layer it is not in is over it, neither it nor what holds it is kept
/// from what is read out (View::hides). What an old view hosted in it says, read so.
pub fn Tree::reads_out(self : Tree, id : NodeId) -> Bool {
  self.pull()
  // (left out of its row, or held by what is: nothing of it read out, Tree::out_at)
  if !self.alive_id(id) || !self.held_from_root(id.at) || !self.allows(id) || self.out_at(id.at) {
    return false
  }
  let mut i = id.at
  while i >= 0 {
    // (nor leaving, nor in its bones: View::bones)
    if self.nodes[i].said_hidden || self.nodes[i].left_at >= 0.0 || self.nodes[i].bones != 0L {
      return false
    }
    i = self.nodes[i].parent
  }
  true
}

///|
/// Whether what node `id` holds may be acted on as a screen reader asks, as the tree is now: read out (Tree::reads_out),
/// taking presses (View::presses: neither it nor what holds it off), not leaving.
pub fn Tree::acts_on(self : Tree, id : NodeId) -> Bool {
  self.reads_out(id) && self.takes_presses(id) && !self.leaving_at(id.at)
}

///|
/// Whether node `at` is read out as it is now: it says what it is, and neither it nor what holds it is kept from what is
/// read out (View::hides).
fn Tree::said_now(self : Tree, at : Int) -> Bool {
  if self.nodes[at].said is None {
    return false
  }
  let mut i = at
  while i >= 0 {
    // (nor leaving, nor in its bones: View::bones)
    if self.nodes[i].said_hidden || self.nodes[i].left_at >= 0.0 || self.nodes[i].bones != 0L {
      return false
    }
    i = self.nodes[i].parent
  }
  true
}

///|
/// Whether node `id` has something done by a press (View::on_press), whatever it takes now.
pub fn Tree::presses_do(self : Tree, id : NodeId) -> Bool {
  self.alive_id(id) && self.nodes[id.at].on_press is Some(_)
}

///|
/// Node `id` pressed at `at`: as one event of that moment (Tree::event), what had ended by then settled first, and only
/// then is it looked for (one let go by then presses nothing) and its callback run. Let go at `place` in the window (a
/// finger's or the pointer's), it may be the second of two (View::on_double_press: what that says done in its place);
/// pressed otherwise (a screen reader's), a press alone.
pub fn Tree::run_press_at(
  self : Tree,
  id : NodeId,
  at : Double,
  place? : (Double, Double),
) -> Bool {
  let pressed = Ref(false)
  self.event(at, fn() {
    if id.at < 0 || id.at >= self.nodes.length() {
      return
    }
    let n = self.nodes[id.at]
    // (as a press there would be: what takes none, under a modal layer, left out of its row, none: Tree::takes_presses;
    // as of then: what closes a room under it, called at that moment, leaves nothing in it to press)
    if !n.live || n.gen != id.gen || self.leaving_at(id.at) || !self.takes_presses(id) || !self.allows(id) {
      return
    }
    // (the second of two, where it says what that does: that in its place, and none the first of the next)
    let second = match place {
      Some((wx, wy)) => self.pressed_twice(id, at, wx, wy)
      None => false
    }
    match (second, n.on_double_press, n.on_press) {
      (true, Some(f), _) | (false, _, Some(f)) | (true, None, Some(f)) => {
        pressed.val = true
        let held = self.press_stays(id)
        f()
        held()
      }
      _ => ()
    }
  })
  pressed.val
}

///|
/// `f` done with what `read` gives (as it is now, then as of each change of it: at its cause's moment, committed as a
/// structure's change is), whatever frames are drawn: what is to be done as a state comes to hold, said so, never found
/// by watching it frame by frame. Not `at_start`: as of its changes alone, not as it is when said (a state's turning,
/// not its holding). The node's: done no more once it is let go.
pub fn[T : Eq] View::reacts(self : View, read : () -> T, f : (T) -> Unit, at_start? : Bool = true) -> Unit {
  // (made, and done each time, owned by the node's scope: what it makes let go with the node, its watch none of what
  // was running as it was said, whose running again would let it go)
  self.owning(fn() {
    let stop = self.tree.structured(
      read,
      fn(v) { self.owning(fn() { self.tree.with_answer_held(self.at, fn() { f(v) }) }) },
      at_start~,
    )
    self.owns(stop) |> ignore
  })
}

///|
/// `f` done once at the moment `when` of the one clock (its timeline: in its turn among what is due, as of then;
/// Tree::advance), whatever frames are drawn: what is to show, go or be done at a moment said so, never found by watching
/// the clock. The node's: not done once it is let go, or once what it returns is called. What is to be done is waited
/// for, as what has yet to happen (Tree::wake_waited: a test's run goes on to it, and is not idle before it); `later`,
/// not: a time what is shown does not wait for (a toast's time on screen), as an old view's wake said `later` is. A
/// `when` gone by as it is asked is done at the moment it is asked (Tree::cause_now then), never before it.
///
/// When `while_active=true`, resting removes this entry from `Tree::timeline` immediately and invalidates any queued
/// tick; waking reschedules at `max(when, now)` at most once (never bursting catch-up ticks).
/// `while_covered` defaults to `true` here (unlike `View::when_active`'s `false`) because timers should stop waking the
/// host while a page is covered in a navigation stack, whereas data subscriptions stay warm while covered.
#callsite(autofill(loc))
pub fn View::at_moment(
  self : View,
  when : Double,
  f : () -> Unit,
  later? : Bool = false,
  loc~ : SourceLoc,
) -> () -> Unit {
  guard self.live() is Some(_) else { return fn() {  } }
  let live = Ref(true)
  let tree = self.tree
  // (kept by the node till done, called off, or the node goes: once, whichever comes first)
  let unkeep : Ref[() -> Unit] = Ref(fn() {  })
  let stop = fn() {
    if live.val {
      live.val = false
      (unkeep.val)()
      tree.unschedule(live)
    }
  }
  unkeep.val = self.owns_while(stop)
  let done = fn() {
    live.val = false
    (unkeep.val)()
    f()
  }
  // (a moment gone by as it is asked (a way's end that never set out: 0) is done at the moment it is asked, its cause's
  // that one, never at the one gone by: what is committed with it is not told as of before what asked it; one between
  // two frames, at its own (the coordinator of the migration, 2026-11-12))
  let at = dmax(when, tree.cause_now())
  tree.timeline_owner_set(live, self.id())
  tree.timeline.push(Once({ at, f: done, live, later, by: loc.to_string() }, tree.told))
  tree.told = tree.told + 1
  tree.marked()
  stop
}

///|
/// Park-aware `View::at_moment`: resting removes this entry from `Tree::timeline` immediately and invalidates any queued
/// tick; waking reschedules at `max(when, now)` at most once (never bursting catch-up ticks).
/// `while_covered` defaults to `true` (unlike `View::when_active`'s `false`) because timers should stop waking the host
/// while a page is covered in a navigation stack, whereas data subscriptions stay warm while covered.
#callsite(autofill(loc))
pub fn View::at_moment_active(
  self : View,
  when : Double,
  f : () -> Unit,
  later? : Bool = false,
  while_covered? : Bool = true,
  loc~ : SourceLoc,
) -> () -> Unit {
  guard self.live() is Some(_) else { return fn() {  } }
  let tree = self.tree
  let by = loc.to_string()
  let owner = self.id()
  let finished = Ref(false)
  let cur_live : Ref[(Ref[Bool], Ref[Bool])?] = Ref(None)
  let unkeep : Ref[() -> Unit] = Ref(fn() {  })
  let unhook : Ref[() -> Unit] = Ref(fn() {  })
  let unschedule_cur = fn() {
    match cur_live.val {
      Some((live, armed)) => {
        cur_live.val = None
        armed.val = false
        if live.val {
          live.val = false
          tree.unschedule(live)
        }
      }
      None => ()
    }
  }
  let cleanup = fn() {
    if !finished.val {
      finished.val = true
      unschedule_cur()
      let uk = unkeep.val
      unkeep.val = fn() {  }
      uk()
      let uh = unhook.val
      unhook.val = fn() {  }
      uh()
    }
  }
  let schedule_cur = fn() {
    if finished.val || !self.alive() {
      return
    }
    unschedule_cur()
    let live = Ref(true)
    let armed = Ref(true)
    cur_live.val = Some((live, armed))
    let done = fn() {
      if finished.val || !armed.val {
        return
      }
      finished.val = true
      cur_live.val = None
      armed.val = false
      live.val = false
      let uk = unkeep.val
      unkeep.val = fn() {  }
      uk()
      let uh = unhook.val
      unhook.val = fn() {  }
      uh()
      f()
    }
    let at = dmax(when, tree.cause_now())
    tree.timeline_owner_set(live, owner)
    tree.timeline.push(Once({ at, f: done, live, later, by }, tree.told))
    tree.told = tree.told + 1
    tree.marked()
  }
  unkeep.val = self.owns_while(cleanup)
  match self.on_rest_hook(unschedule_cur, schedule_cur, while_covered) {
    Some((initially_asleep, _, unreg)) => {
      unhook.val = unreg
      if !initially_asleep {
        schedule_cur()
      }
    }
    None => cleanup()
  }
  cleanup
}

///|
/// Lightweight fixed-period park-aware polling wrapper built on `View::when_active` + `View::at_moment(while_active=true)`.
/// Stops and clears its timeline entry on rest (including covered), fires at most once on wake if a deadline elapsed
/// while asleep (`run_on_wake=true`), and never reschedules if `f` parks or disposes `self`.
#callsite(autofill(loc))
pub fn View::while_active_every(
  self : View,
  ms : Double,
  f : () -> Unit,
  later? : Bool = true,
  run_on_wake? : Bool = true,
  loc~ : SourceLoc,
) -> View {
  guard self.alive() && ms > 0.0 else { return self }
  let first_enter = Ref(true)
  let next_due = Ref(-1.0)
  self.when_active(
    while_covered=true,
    fn() {
      let active = Ref(true)
      let cancel : Ref[() -> Unit] = Ref(fn() {  })
      fn schedule_at(target : Double) -> Unit {
        if !active.val || !self.alive() {
          return
        }
        next_due.val = target
        cancel.val = self.at_moment_active(
          target,
          fn() {
            if !active.val || !self.alive() {
              return
            }
            cancel.val = fn() {  }
            f()
            if active.val && self.alive() {
              schedule_at(self.cause_at() + ms)
            }
          },
          later~,
          while_covered=true,
          loc~,
        )
      }
      let now = self.cause_at()
      let target = if first_enter.val {
        first_enter.val = false
        now + ms
      } else if run_on_wake && next_due.val >= 0.0 {
        dmax(next_due.val, now)
      } else {
        now + ms
      }
      schedule_at(target)
      fn() {
        active.val = false
        let stop = cancel.val
        cancel.val = fn() {  }
        stop()
      }
    },
  )
}

///|
/// What holds for `ms` from each event (a word said a moment once pressed: 已复制 for a while after each copy), owned by
/// the node: told (the first of what this returns) as an event is handled, it holds from that event's moment (its
/// cause's, View::cause_at) till that moment and `ms`; told again meanwhile, its end is set again from the new moment, the
/// one before taken off the timeline (its one due there, set again in place, as a leaving's end is: no count of events,
/// no handle kept by its caller). Whether it holds now is the second (what reads it followed: told as it starts and as it
/// ends, not as the clock goes). Its end is waited for (Tree::wake_waited: a test's run goes on to it) unless `later` (a
/// time what is shown does not wait for, as View::at_moment's). Let go with the node: its end taken off the timeline,
/// told no more.
pub fn View::holds_for(self : View, ms : Double, later? : Bool = false) -> (() -> Unit, () -> Bool) {
  let h : Hold = { ms, on: @signals.signal(false, same=fn(a, b) { a == b }), until: -1.0, live: Ref(true), later }
  let tree = self.tree
  guard self.live() is Some(_) else { return (fn() {  }, fn() { h.on.get() }) }
  tree.timeline_owner_set(h.live, self.id())
  let unkeep = self.owns_while(fn() {
    if h.live.val {
      h.live.val = false
      h.until = -1.0
      tree.unschedule(h.live)
    }
  })
  ignore(unkeep)
  let event = fn() {
    guard h.live.val else { return }
    if h.until < 0.0 {
      tree.timeline.push(Holds(h, tree.told))
      tree.told = tree.told + 1
    }
    h.until = tree.cause_now() + h.ms
    h.on.set(true)
    tree.marked()
  }
  (event, fn() { h.on.get() })
}

///|
/// The node held now (`h`, none): updates `View::pressed()` (`pressed_cell`) immediately for input logic, and updates
/// `View::press_shown()` for visual press feedback (delayed in scrollers unless `immediate=true`, e.g. handed-off
/// holds from `Tree::hand_on`).
fn Tree::held_to(self : Tree, h : NodeId?, immediate? : Bool = false) -> Unit {
  let was = self.held
  self.held = h
  // (held by another, or by none: what a still hold of the one before was to hand on, no more)
  match self.through {
    Some(th) if h != Some(th.cover) => self.through = None
    _ => ()
  }
  if was != h {
    self.drag_destination = None
    self.pressing = h
    self.hand_told(was, fn(n) { n.pressed_cell }, false)
    self.hand_told(h, fn(n) { n.pressed_cell }, true)
    self.press_shown_update(h, immediate)
    // (what a still pointer is over worked out again: held by what captures it, nothing else is pointed at; let go, what
    // is under it is again: Tree::pointed_of)
    self.hits_bump()
  }
}

///|
/// Node `id`'s cell (`cell` of it, where one was made: something reads it) told `on`, where it lives.
fn Tree::hand_told(self : Tree, id : NodeId?, cell : (Node) -> @signals.Signal[Bool]?, on : Bool) -> Unit {
  guard id is Some(i) && self.alive_id(i) else { return }
  match cell(self.nodes[i.at]) {
    // (every node lit for what measures the hand: Tree::lit_all)
    Some(s) => s.set(on || self.lit_every)
    None => ()
  }
}

///|
/// Whether a finger or the pointer is held on it now (from its down till it is let go or called off): what reads it
/// told only as that comes or goes. Its cell made as first read, let go with it.
pub fn View::pressed(self : View) -> Bool {
  guard self.live() is Some(n) else { return false }
  self.tree.ground_reads(ground_read_hand)
  let s = match n.pressed_cell {
    Some(s) => s
    None => {
      let s = @signals.signal(self.tree.lit_every || self.tree.pressing == Some(self.id()), same=fn(a, b) { a == b })
      n.pressed_cell = Some(s)
      s
    }
  }
  s.get()
}

///|
/// Whether the pointer is over it now, of what takes a press there the topmost (Tree::point_at): what reads it told only
/// as the pointer comes over it or leaves it. Its cell made as first read, let go with it. Read so, it is pointed at
/// whatever else it takes: one that takes no press nor hold is pointed at alone, as one said to point (View::points),
/// what is pressed there as it was (Node::points_alone; a tip of what is no control: Android's setTooltipText, the
/// web's :hover).
pub fn View::pointed(self : View) -> Bool {
  guard self.live() is Some(n) else { return false }
  self.tree.ground_reads(ground_read_hand)
  let s = match n.pointed_cell {
    Some(s) => s
    None => {
      let s = @signals.signal(self.tree.lit_every || self.tree.pointed == Some(self.id()), same=fn(a, b) { a == b })
      n.pointed_cell = Some(s)
      // (read as pointed at, it is: what takes no press nor hold is pointed at alone from now (Node::points_alone),
      // what is where found anew)
      if !n.inputs_own {
        self.tree.inputs_own_said(self.at)
        self.tree.hits_bump()
      }
      s
    }
  }
  s.get()
}

///|
/// Whether the pointer is over it or over what it holds now, of what takes a press there the topmost (View::pointed: the
/// topmost that takes it, it or one in it; not where something else over it takes it, nor where it is only within its
/// box), as an old view's `hovered` is of what its target holds: what reads it told only as that comes and goes. Its cell
/// made as first read, let go with it.
pub fn View::pointed_in(self : View) -> Bool {
  guard self.live() is Some(n) else { return false }
  self.tree.ground_reads(ground_read_hand)
  let s = match n.pointed_in_cell {
    Some(s) => s
    None => {
      let s = @signals.signal(self.tree.lit_every || self.tree.pointed_within_at(self.at), same=fn(a, b) { a == b })
      n.pointed_in_cell = Some(s)
      s
    }
  }
  s.get()
}

///|
/// (Whether what the pointer is over, of what takes a press, is node `at` or held by it.)
fn Tree::pointed_within_at(self : Tree, at : Int) -> Bool {
  guard self.pointed is Some(p) && self.alive_id(p) else { return false }
  let mut i = p.at
  while i >= 0 {
    if i == at {
      return true
    }
    i = self.nodes[i].parent
  }
  false
}

///|
/// What enclosing node above `at` takes the pointer at its current place (`self.pointer_xy`) when `at` (which held
/// `self.pointed`) is let go or parked: the nearest live ancestor that takes presses, drags, or points there, so
/// `pointed_in` on that ancestor and what holds it stays true without dropping to `None` in between.
fn Tree::pointed_fallback_above(self : Tree, at : Int) -> NodeId? {
  guard !self.gone else {
    self.points_hover = None
    return None
  }
  let (px, py) = self.pointer_xy
  guard px >= 0.0 && py >= 0.0 else {
    self.points_hover = None
    return None
  }
  let mut p = self.nodes[at].parent
  while p > 0 {
    let m = self.nodes[p]
    if m.live && !m.slot && !self.letting.contains(p) {
      let alone = m.points_alone()
      let takes = alone ||
        (m.on_drag is Some(_) && m.claims is None && m.hold_only is None) ||
        m.on_press is Some(_)
      if takes && m.content is Some(c) {
        let (cx, cy, _, s) = self.projected(p)
        if self.finger_on(c, cx, cy, s, px, py, self.logic_said(), tracked=false) {
          let id : NodeId = { at: p, gen: m.gen }
          self.points_hover = if alone { Some(id) } else { None }
          return Some(id)
        }
      }
    }
    p = m.parent
  }
  self.points_hover = None
  None
}

///|
/// The pointer at (x, y) in the window (a mouse's: a finger points at nothing), as of now: what takes a press there, the
/// topmost, is pointed at (View::pointed), nothing else; none where (x, y) is none (the pointer gone). The one it was
/// over and the one it is over now told, nothing else.
pub fn Tree::point_at(self : Tree, x : Double, y : Double) -> Unit {
  // (none: nothing followed, nothing pointed at from now)
  if x < 0.0 || y < 0.0 {
    self.pointer_now(x, y)
    self.point_stopped()
    self.pointed_to(None)
    return
  }
  self.follow_point(x, y, fn(t) { self.pointed_to(self.pointed_of(t)) })
}

///|
/// What it does as the pointer moves onto it or over it (a mouse's, as it is pointed at: View::pointed), at that
/// moment: the pointer's own moving alone, never the layout or the order putting it under a pointer that stays still.
pub fn View::on_pointer_moved(self : View, f : () -> Unit) -> View {
  guard self.live() is Some(n) else { return self }
  n.on_pointer_moved = Some(f)
  self
}

///|
/// What is at (x, y) followed (Tree::target_at, what decides where a node takes it (View::takes) read so): `then` told
/// it now and as it changes, whatever it is (a node's, the old view's, nothing), till the next point is followed, or
/// none (x or y below 0: nothing told, nothing followed), or the tree is let go. What is where, as the layout or the
/// order changes, is followed by being said again (Tree::hits_said).
pub fn Tree::follow_point(self : Tree, x : Double, y : Double, then : (Target) -> Unit) -> Unit {
  // (the pointer moved: what it is over as this is first told told so after `then`, View::on_pointer_moved, whoever
  // follows it (Tree::point_at, what hosts the tree); what comes under it after as the layout or the order changes, or
  // the same point followed again, not)
  let moved = Ref(x >= 0.0 && y >= 0.0 && (self.pointer_xy != (x, y) || self.moves_are_held()))
  let then = fn(t : Target) {
    then(t)
    if moved.val {
      moved.val = false
      // (to what is pointed at there, the one way it is said: what is pointed at alone over all else there, else what
      // takes a press or a hold there, Tree::pointed_of)
      match self.pointed_of(t) {
        Some(id) if self.alive_id(id) =>
          match self.nodes[id.at].on_pointer_moved {
            Some(f) => @signals.untracked(f)
            None => ()
          }
        _ => ()
      }
    }
  }
  self.pointer_now(x, y)
  self.point_stopped()
  // (what it was over, said anew as it is found)
  self.points_hover = None
  if x < 0.0 || y < 0.0 {
    return
  }
  // (this one the one followed from now: what it is first told may let it go (another point, none, the tree let go),
  // which this one's number then no longer is)
  let mine = self.point_said
  let stop = self.queued(
    fn() {
      let (t, from_near) = self.target_in(x, y, tracked=true)
      let p = match (from_near, t, self.points_over(x, y)) {
        (true, Pressed(tid) | Dragged(tid), Some(pid)) =>
          if self.over_all_of(pid) > self.over_all_of(tid) {
            Some(pid)
          } else {
            None
          }
        (_, _, p) => p
      }
      (t, p)
    },
    fn(found) {
      self.points_hover = found.1
      then(found.0)
    },
  )
  if self.gone || self.point_said != mine {
    stop()
  } else {
    self.point_stop = Some(stop)
  }
}

///|
/// The pointer at (x, y) in the window as it is said (none: below 0), what is followed there (Tree::follow_point, the
/// host's way and Tree::point_at's): where it is kept, and only where it moved, what goes beside its point placed again
/// (View::beside's `at_pointer`: its place alone, nothing laid out again).
fn Tree::pointer_now(self : Tree, x : Double, y : Double) -> Unit {
  let p = if x < 0.0 || y < 0.0 { (-1.0, -1.0) } else { (x, y) }
  if self.pointer_xy == p {
    return
  }
  self.pointer_still = None
  self.pointer_again = false
  self.pointer_xy = p
  self.withins_told() |> ignore
  if p.0 < 0.0 {
    self.withins_owed = false
  }
  for at in self.besides_at {
    match self.nodes[at].beside {
      Some(b) if b.at_pointer && self.nodes[at].live => self.place_marked_at(at)
      _ => ()
    }
  }
}

///|
/// Whether the pointer (a mouse's: a finger points at nothing) is within it as it was last placed (where it is drawn,
/// as big as it is laid out, its holders' place and scale with it), whatever is over it there and whether it takes
/// presses (View::pointed: only what takes them, the topmost), followed: what reads it told as the pointer comes in or
/// goes out, by its moving or by what is placed moving under it (Tree::withins_told: at the pointer's each move and
/// as the frame places what changed). A bar shown while the pointer is along the top, under the bar as it shows.
pub fn View::pointer_within(self : View) -> Bool {
  guard self.live() is Some(n) else { return false }
  let s = match n.within_cell {
    Some(s) => s
    None => {
      let s = @signals.signal(self.tree.within(self.at), same=fn(a, b) { a == b })
      n.within_cell = Some(s)
      // (once for it and which piece of it the pointer is over: View::pointer_piece)
      if n.piece_cell is None {
        self.tree.withins_at.push((self.at, n.gen))
      }
      s
    }
  }
  s.get()
}

///|
/// Whether the pointer is within node `at` as it was last placed (none placed yet: not).
fn Tree::within(self : Tree, at : Int) -> Bool {
  let (px, py) = self.pointer_xy
  if px < 0.0 || py < 0.0 || self.nodes.length() == 0 || self.last_w <= 0.0 {
    return false
  }
  let n = self.nodes[at]
  let (x, y, s) = self.placed(at)
  px >= x && px < x + n.lw * s && py >= y && py < y + n.lh * s
}

///|
/// Each node whose being under the pointer is read told it again, as it is now (the pointer moved, or what is placed):
/// those let go dropped. Whether any was told otherwise.
fn Tree::withins_told(self : Tree) -> Bool {
  let keep = []
  let mut changed = self.bars_near_told()
  for w in self.withins_at {
    let (at, gen) = w
    let n = self.nodes[at]
    if !n.live || n.gen != gen {
      continue
    }
    if self.pointer_within_still(at, gen) {
      keep.push(w)
      continue
    }
    match n.within_cell {
      Some(cell) => {
        let now = self.within(at)
        if cell.untracked() != now {
          changed = true
          cell.set(now)
        }
      }
      None => ()
    }
    match n.piece_cell {
      Some((cell, piece)) => {
        let now = self.piece_in(at, piece)
        if cell.untracked() != now {
          changed = true
          cell.set(now)
        }
      }
      None => ()
    }
    if n.within_cell is Some(_) || n.piece_cell is Some(_) {
      keep.push(w)
    }
  }
  self.withins_at.clear()
  self.withins_at.append(keep)
  changed
}

///|
/// Whether the pointer is along its right edge, `near` in from it (0: it has no bar to come out now, nothing to scroll),
/// as what scrolls the bar of comes out there (a column that scrolls, its bar: scroll_bar.mbt), followed: of all those,
/// the last drawn the pointer is in (the innermost of those holding one another, the upper of those over one another;
/// where what holds it lets it be found, taking input: Tree::input_bounds), if the pointer is along its edge; none
/// where that one's is not, except that a horizontal (`across`) scroller nested inside a vertical column does not
/// shadow that ancestor's right edge while the pointer is off the horizontal scroller's foot. Told as the pointer
/// moves, as the frame places what changed, and as what is drawn or found there changes otherwise.
pub fn View::bar_near(self : View, near : Double, across? : Bool = false) -> Bool {
  guard self.live() is Some(n) else { return false }
  // (said anew, none where it has no bar now (nothing to scroll: 0): which one the pointer is along told anew too)
  if n.bar_near != near || n.bar_across != across {
    n.bar_near = near
    n.bar_across = across
    self.tree.bars_due = true
    self.tree.marked()
  }
  let cell = match n.bar_near_cell {
    Some(c) => c
    None => {
      let c = @signals.signal(self.tree.bar_near_at() == Some(self.at), same=fn(a, b) { a == b })
      n.bar_near_cell = Some(c)
      self.tree.bar_cols.push((self.at, self.gen))
      c
    }
  }
  cell.get()
}

///|
/// The column whose bar the pointer is along now (View::bar_near): of those, the last drawn the pointer is in (found
/// there within what holds it, taking input), if the pointer is along its edge.
fn Tree::bar_near_at(self : Tree) -> Int? {
  let (px, py) = self.pointer_xy
  guard px >= 0.0 && self.nodes.length() > 0 else { return None }
  // (of the columns whose bars come out so, the last drawn the pointer is in, found there within what holds it and
  // taking input: the innermost of those holding one another, the upper of those over one another; nothing else drawn
  // counts, its bar's own room over it none of it. Vertical and horizontal (bar_across) scrollers track independently so
  // a full-width horizontal scroller inside a vertical list never shadows the list's right edge while the pointer is
  // off the horizontal scroller's foot.)
  let mut top_v = -1
  let mut top_v_ord = -1
  let mut top_h = -1
  let mut top_h_ord = -1
  for e in self.bar_cols {
    let (at, gen) = e
    guard at >= 0 && at < self.nodes.length() else { continue }
    let n = self.nodes[at]
    guard n.live && n.gen == gen && n.bar_near > 0.0 && n.bar_near_cell is Some(_) && !self.pressless_at(at) else {
      continue
    }
    match self.drawn_one({ at, gen }) {
      Some((c, cx, cy, _, s, _, _, ord)) if px >= cx &&
        py >= cy &&
        px < cx + c.w * s &&
        py < cy + c.h * s => {
        let best = if n.bar_across { top_h_ord } else { top_v_ord }
        if ord > best {
          let (bx0, by0, bx1, by1) = self.input_bounds({ at, gen })
          if px >= bx0 && py >= by0 && px < bx1 && py < by1 {
            if n.bar_across {
              top_h = at
              top_h_ord = ord
            } else {
              top_v = at
              top_v_ord = ord
            }
          }
        }
      }
      _ => ()
    }
  }
  let near_h = if top_h >= 0 {
    let n = self.nodes[top_h]
    let (_, y, sc) = self.placed(top_h)
    let foot = y + n.flex.height * sc
    py >= foot - n.bar_near && py < foot
  } else {
    false
  }
  let near_v = if top_v >= 0 {
    let n = self.nodes[top_v]
    let (x, _, sc) = self.placed(top_v)
    let right = x + n.flex.width * sc
    px >= right - n.bar_near && px < right
  } else {
    false
  }
  let is_descendant = fn(child : Int, ancestor : Int) -> Bool {
    let mut p = self.nodes[child].parent
    while p >= 0 {
      if p == ancestor {
        return true
      }
      p = self.nodes[p].parent
    }
    false
  }
  if near_h && near_v {
    Some(if top_h_ord > top_v_ord { top_h } else { top_v })
  } else if near_h && top_h_ord > top_v_ord {
    Some(top_h)
  } else if near_v && (top_h < 0 || top_v_ord > top_h_ord || is_descendant(top_h, top_v)) {
    Some(top_v)
  } else {
    None
  }
}

///|
/// Which column's bar the pointer is along (View::bar_near) told anew, each that follows it: whether any was told
/// otherwise.
fn Tree::bars_near_told(self : Tree) -> Bool {
  self.bars_due = false
  guard self.bar_cols.length() > 0 else { return false }
  let at = self.bar_near_at()
  let keep = []
  let mut changed = false
  for e in self.bar_cols {
    let (i, gen) = e
    let n = self.nodes[i]
    match n.bar_near_cell {
      Some(cell) if n.live && n.gen == gen => {
        if self.pointer_bar_still(i, gen) {
          keep.push(e)
          continue
        }
        let now = at == Some(i)
        if cell.untracked() != now {
          changed = true
          cell.set(now)
        }
        keep.push(e)
      }
      _ => ()
    }
  }
  self.bar_cols.clear()
  self.bar_cols.append(keep)
  changed
}

///|
/// The pointer at (x, y) in the window, where it is and nothing followed there (none: below 0): what is under the
/// pointer by where it is told so (View::pointer_within), whatever is over it then that takes it (an old view's layer
/// over all of it: what it points at the old view's), as only the pointer's going or a finger's coming says none.
pub fn Tree::pointer_is(self : Tree, x : Double, y : Double) -> Unit {
  self.pointer_now(x, y)
}

///|
/// What is at the pointer followed no more (Tree::follow_point), its place kept as it is: over what an old view's layer
/// over all of it takes, the pointer still where it is (Tree::pointer_is).
pub fn Tree::unfollow(self : Tree) -> Unit {
  self.point_stopped()
}

///|
/// What follows the point let go (Tree::follow_point): told nothing more.
fn Tree::point_stopped(self : Tree) -> Unit {
  // (what is being made to follow one no longer the one: Tree::follow_point)
  self.point_said = self.point_said + 1
  match self.point_stop {
    Some(stop) => stop()
    None => ()
  }
  self.point_stop = None
}

///|
/// What the pointer is over now `now`, of what takes a press there (View::pointed): the one it was over and the one it
/// is over told, as they change.
pub fn Tree::pointed_to(self : Tree, now : NodeId?) -> Unit {
  let was = self.pointed
  if was != now {
    self.pointed = now
    self.hand_told(was, fn(n) { n.pointed_cell }, false)
    self.hand_told(now, fn(n) { n.pointed_cell }, true)
    // (and what holds either, as what it is over comes into it or leaves it: View::pointed_in)
    for id in [was, now] {
      guard id is Some(i) && self.alive_id(i) else { continue }
      let mut at = i.at
      while at >= 0 {
        match self.nodes[at].pointed_in_cell {
          Some(c) => c.set(self.lit_every || self.pointed_within_at(at))
          None => ()
        }
        at = self.nodes[at].parent
      }
    }
  }
}

///|
/// How many times what a point hits may have changed so far (Tree's `hits`): what is pointed at by a still pointer
/// is worked out again past one, not every frame.
pub fn Tree::hits_said(self : Tree) -> Int {
  self.hits
}

///|
/// What the pointer is over now, of what takes a press there (Tree::point_at), None nothing.
pub fn Tree::pointed_now(self : Tree) -> NodeId? {
  self.pointed
}

///|
/// Whether node `a` is drawn after node `b` as the tree is now (after what holds it, after what is before it among what
/// holds them both: Tree::path_of): what is over what, of two that take the same input. False where either is held by
/// nothing the root holds.
pub fn Tree::drawn_later(self : Tree, a : NodeId, b : NodeId) -> Bool {
  guard self.alive_id(a) && self.alive_id(b) else { return false }
  match (self.layer_path(a.at), self.layer_path(b.at)) {
    (Some(pa), Some(pb)) => drawn_after(pa, pb)
    _ => false
  }
}

///|
fn Tree::alive_id(self : Tree, id : NodeId) -> Bool {
  // (read unchecked once its index is known to be one of the nodes')
  id.at >= 0 &&
  id.at < self.nodes.length() && {
    let n = self.nodes.unsafe_get(id.at)
    n.live && n.gen == id.gen
  }
}

///|
/// The box `v` a structure made since `said` properties had been said (Tree::said_count): where it made nothing
/// (Tree::made_none), so said of its box (flex's Style structural: nothing to a box that takes no room holding nothing
/// while it holds no box). Whether it made nothing.
fn Tree::structural(self : Tree, v : View, said : Int) -> Bool {
  guard v.live() is Some(n) && self.made_none(v.at, said) else { return false }
  n.flex.style.structural = true
  true
}

///|
/// Whether node `at`, a structure's box made since `said` properties had been said (Tree::said_count), made nothing:
/// none said on what it made, and no box in it.
fn Tree::made_none(self : Tree, at : Int, said : Int) -> Bool {
  if self.said_count != said {
    return false
  }
  let into : Array[@flex.Node] = []
  for k in self.nodes[at].kids {
    self.boxes(k, into)
  }
  into.is_empty()
}

///|
/// What a point hits may have changed: told so (Tree::hits_said); in a change (an event, a moment's change, a binding a
/// change told, not the clock), what is under a still pointer owed to be worked out again at that change's moment
/// (Tree::hand_now). As a way goes, nothing: what moves under a still pointer is worked out once, at its end
/// (Tree::hand_at_end).
fn Tree::hits_bump(self : Tree) -> Unit {
  self.hits = self.hits + 1
  let in_change = if self.laying {
    // (a frame's laying out (its rooms, what it measures): its own, unless a binding a change told runs in it)
    self.binding_running > 0 && !self.bound_by_clock && self.cause_at >= 0.0
  } else {
    self.committing > 0 || (self.cause_at >= 0.0 && !self.bound_by_clock)
  }
  if !self.handing && in_change {
    let at = self.cause_now()
    if !self.hand_owed || at > self.hand_owed_at {
      self.hand_owed_at = at
    }
    self.hand_owed = true
  }
}

///|
/// A moment `at` a way that may move something under a still pointer ends (View::drawn_past's, a structure's way in or
/// out, a glide, a Way read as it goes): what is under it worked out again then, a moment of the timeline, once for each
/// moment, whatever frames are drawn; where another said ends later, at that one instead (once all of it is at rest).
pub fn Tree::hand_at_end(self : Tree, at : Double) -> Unit {
  if !(at > self.logic) || !(at > self.hand_ends_done) || at == @double.infinity || self.hand_ends.contains(at) {
    return
  }
  self.hand_ends.insert(at)
  self.hand_ends_add(at)
  let live = Ref(true)
  self.timeline.push(
    Once(
      {
        at,
        f: fn() {
          self.hand_ends.remove(at)
          let rem_max = self.hand_ends_remove(at)
          if at > self.hand_ends_done {
            self.hand_ends_done = at
          }
          // (worked out once all that goes then is at rest: a later end still to come does it then)
          if rem_max > at {
            return
          }
          self.hand_owed = true
          if at > self.hand_owed_at {
            self.hand_owed_at = at
          }
          self.sight_owe(at)
        },
        live,
        later: true,
        by: "",
      },
      self.told,
    ),
  )
  self.told = self.told + 1
  self.marked()
}

///|
/// The latest moment a way under way now ends, as the ways said it (Tree::hand_at_end: a Move, a way in or out, a
/// glide, a Way read as it goes): where all that moves now comes to rest; -1 where none is on its way (what a finger
/// drags has no end said: none). The Tester's to read (where the focus a key moved comes to rest:
/// ui's tester_focus_off.mbt), never an app's: what is built or done reads no motion's state (the app's AGENTS.md:
/// no logic reads whether a motion runs).
pub fn Tree::ways_end(self : Tree) -> Double {
  self.hand_ends_max()
}

///|
/// What is under a still pointer told to what follows the hand (Tree::on_hand) where a change or a way's end owed it,
/// as the change is told whole: once, at its moment.
fn Tree::hand_now(self : Tree) -> Unit {
  // (not in the middle of what is due being done: as that ends, its change or the frame it is of tells it)
  if !self.hand_owed || self.handing || self.advancing || self.committing > 0 || self.cause_at >= 0.0 {
    return
  }
  self.hand_owed = false
  let at = self.hand_owed_at
  self.hand_owed_at = -1.0
  self.handing = true
  self.hand_at = at
  (self.hand)(at)
  self.handing = false
}

///|
/// The moment what is drawn was last drawn or brought to (a frame's, an input's), not followed: whether a moment is
/// ahead of where the tree was laid out.
pub fn Tree::brought_at(self : Tree) -> Double {
  self.clock.untracked()
}

///|
/// What hosts the tree is told as what a still pointer is over may have changed, at the moment it did (a change's, a
/// way's end): the hand worked out there, nowhere else but at an input (Tree::point_at, what hosts the tree).
pub fn Tree::on_hand(self : Tree, hand : (Double) -> Unit) -> Unit {
  self.hand = hand
}

///|
/// A way that may move something under a still pointer ends at `at` (Tree::hand_at_end): what a Way read as it goes
/// says (motion's Way::shown_on).
pub fn View::hand_at_end(self : View, at : Double) -> Unit {
  // (read for how something looks alone: its end moves nothing under the pointer)
  if self.tree.looks_reading {
    return
  }
  self.tree.hand_at_end(at)
}

///|
/// What the page's lists have in sight owed to be told as of moment `at` (list_sight.mbt): at the hand's moments alone.
fn Tree::sight_owe(self : Tree, at : Double) -> Unit {
  // (no list told it: nothing owed, nothing kept)
  if self.sight_tellers.is_empty() {
    return
  }
  if !self.sight_owed || at > self.sight_owed_at {
    self.sight_owed_at = at
  }
  self.sight_owed = true
}

///|
/// What the page's lists have in sight told to what is told it where that is owed, as the change or the way's end it
/// is owed for is told whole (where Tree::hand_now tells the hand): in a change of its own at that moment, read off
/// their blocks as they are counted and their scrolls, nothing laid out or measured for it; nothing where no list is
/// told it.
fn Tree::sights_now(self : Tree) -> Unit {
  if self.sight_tellers.is_empty() ||
    !self.sight_owed ||
    self.sights_telling ||
    self.handing ||
    self.advancing ||
    self.committing > 0 ||
    self.cause_at >= 0.0 {
    return
  }
  self.sight_owed = false
  let at = if self.sight_owed_at >= 0.0 { self.sight_owed_at } else { self.logic_said() }
  self.sight_owed_at = -1.0
  self.sights_telling = true
  self.event(at, fn() {
    for _, t in self.sight_tellers {
      t()
    }
  })
  self.sights_telling = false
}

///|
/// Each page's list's blocks drawn over the rest of their list while they make their way whole (View::scrolls_window's
/// `comes_whole`), every one on its way: the list's node and the block's, both alive. Read by the paint, which moves
/// what each block draws to after what the list draws (its keys under it, its pinned foot), in the list's order, cut
/// as where it is: none on a list with none.
pub fn Tree::raised_blocks(self : Tree) -> Array[(NodeId, NodeId)] {
  if self.list_raised.is_empty() {
    return []
  }
  let out = []
  self.list_raised.each(fn(list, bs) {
    if list >= 0 && list < self.nodes.length() && self.nodes[list].live {
      for b in bs {
        if self.alive_id(b) {
          out.push(({ at: list, gen: self.nodes[list].gen }, b))
        }
      }
    }
  })
  out
}

///|
/// Drawn over the rest of what `list` (a node holding it) draws while `on` holds: a key lifted out of its list and
/// moved over its neighbours. The paint's order alone, as a page's list's block on its way whole (Tree::raised_blocks):
/// cut and faded as where it is; found by a press, read out and gone to by Tab where it is in the tree. Let go, as it
/// was. Never on a page's list (`list` a View::scrolls_window's node): that list sets its own blocks drawn over it
/// whole (`comes_whole`), and would put this one's out. One level only: one raised while another that holds it or that
/// it holds is (the paint moves one block at a time) is a fault, and is not raised.
pub fn View::drawn_over_in(self : View, list : View, on : Live[Bool]) -> View {
  let id = self.id()
  let set = fn(v : Bool) {
    let was = self.tree.list_raised.get(list.at).unwrap_or([])
    let now = was.filter(fn(b) { b != id })
    if v && self.tree.alive_id(id) {
      let nested = self.tree
        .raised_blocks()
        .iter()
        .any(fn(r) { r.1 != id && (self.tree.holds_in_order(r.1, id) || self.tree.holds_in_order(id, r.1)) })
      if nested {
        self.fault("View::drawn_over_in: raised inside another raised node, or holding one (one level only)")
      } else {
        now.push(id)
      }
    }
    self.tree.raise_in_list(list.at, now)
  }
  match on {
    Is(v) => set(v)
    By(f) => self.reacts(f, set)
  }
  self.owns(fn() { set(false) }) |> ignore
  self
}

///|
/// Blocks `bs` of the page's list at node `list` drawn over the rest of it (none where empty): the list's own.
fn Tree::raise_in_list(self : Tree, list : Int, bs : Array[NodeId]) -> Unit {
  let was = self.list_raised.get(list).unwrap_or([])
  if bs.is_empty() {
    self.list_raised.remove(list)
  } else {
    self.list_raised[list] = bs
  }
  if was != bs {
    // (drawn in another order: painted again)
    self.draws_rev = self.draws_rev + 1
    self.draws_any_rev = self.draws_any_rev + 1
    self.drawn_due = true
    self.marked()
  }
}

///|
/// A build of the old views hosted in the tree begun (the old frame's, a pass of it): counted.
pub fn Tree::old_views_building(self : Tree) -> Unit {
  self.old_builds_begun = self.old_builds_begun + 1
}

///|
/// A build of the old views hosted in the tree done (laid out, and told the tree before the tree is brought for it):
/// counted, and what waited for it done (a page's list's set-out from what its pinned foot gave back, where an old view
/// in that foot lays its new height only as it is built: View::scrolls_window). A bridge while old views are hosted in a
/// list's foot (the chat's composer); it goes with them (the coordinator of the migration, 2026-11-14).
pub fn Tree::old_views_built(self : Tree) -> Unit {
  self.old_builds = self.old_builds + 1
  self.old_waits_run(false)
}

///|
/// All the frame builds of the old views done, the frame about to be painted: what still waited for a build is done
/// now, by what the old views are laid out as (none of it is left to a later frame: Tree::old_views_built).
pub fn Tree::old_views_settled(self : Tree) -> Unit {
  self.old_waits_run(true)
}

///|
fn Tree::old_waits_run(self : Tree, settled : Bool) -> Unit {
  if self.old_built_waits.is_empty() {
    return
  }
  let waits = self.old_built_waits.copy()
  self.old_built_waits.clear()
  self.old_built_waits.release_unused(placeholder=waits_gone)
  for w in waits {
    w(settled)
  }
  self.flights_refresh_now()
}

///|
/// Whether node `at` or what it holds is an old view hosted in the tree (View::hosted).
fn Tree::holds_hosted(self : Tree, at : Int) -> Bool {
  guard at >= 0 && at < self.nodes.length() && self.nodes[at].live else { return false }
  let n = self.nodes[at]
  if n.hosted {
    return true
  }
  for ki = 0; ki < n.kids.length(); ki = ki + 1 {
    if self.holds_hosted(n.kids[ki]) {
      return true
    }
  }
  false
}

///|
/// Whether node `at` or what it holds is an old view hosted in the tree as tall as what it holds (ui's `old`, `natural`)
/// whose height the old frame has not laid out yet (as tall as nothing till then, its height said by no number): a
/// list's pinned foot holding one does not end where it will (View::scrolls_window's `foot_unbuilt`), whatever frame
/// was painted since it was made (a page made while it waits to be drawn: its old view built by no frame yet).
fn Tree::holds_unlaid_hosted(self : Tree, at : Int) -> Bool {
  guard at >= 0 && at < self.nodes.length() && self.nodes[at].live else { return false }
  let n = self.nodes[at]
  if n.hosted && n.flex.style.height_kind() == @flex.LEN_AUTO {
    return true
  }
  for ki = 0; ki < n.kids.length(); ki = ki + 1 {
    if self.holds_unlaid_hosted(n.kids[ki]) {
      return true
    }
  }
  false
}

///|
/// Node `at` drawn by `f` as what holds it in a block of a page's list said `flips` changes inside it (Node's flip_in:
/// how far down off where it is laid out, how much shorter its own ground, how big from its top, how opaque), as that
/// list's way goes: the list's (View::scrolls_window), bound once for the node, read as it is placed, nothing laid out.
#callsite(autofill(loc))
fn Tree::flip_in_by(
  self : Tree,
  at : Int,
  f : () -> ((Double, Double, Double, Double), (Double, Double), (Double, Double, Double, Double)?),
  loc~ : SourceLoc,
) -> Unit {
  let tree = self
  self.handle(at).bind(loc~, FlipIn, By(f), Place, fn(all) {
    let (d, across, round) = all
    let n = tree.nodes[at]
    let was = n.flip_in
    let across_was = n.flip_across
    let round_was = n.flip_round
    n.flip_in = d
    n.flip_across = across
    n.flip_round = round
    // (its ground alone changed (a ground's grown share, narrower, its corners): no place of it moves, its ground drawn
    // again all the same)
    if d.1 != was.1 || across.1 != across_was.1 || round != round_was {
      tree.places_rev = tree.places_rev + 1
      tree.touched(at, words=false)
      tree.composed.push({ at, gen: tree.nodes[at].gen })
    }
  })
}

///|
/// Drawn clear of how `by` (what holds it) draws what it holds, as View::drawn_clear_of, only while `on` holds: a key
/// lifted out of its list and held at the edge of what scrolls it drawn whole there, faded again as it rests in its
/// slot. Paint's.
pub fn View::drawn_clear_while(self : View, by : View, on : Live[Bool]) -> View {
  let set = fn(v : Bool) {
    guard self.live() is Some(n) else { return }
    let now = if v { Some(by.id()) } else { None }
    if n.drawn_clear != now {
      n.drawn_clear = now
      // (drawn otherwise: painted again)
      self.tree.draws_rev = self.tree.draws_rev + 1
      self.tree.draws_any_rev = self.tree.draws_any_rev + 1
      self.tree.drawn_due = true
      self.tree.marked()
    }
  }
  match on {
    Is(v) => set(v)
    By(f) => self.reacts(f, set)
  }
  self
}
