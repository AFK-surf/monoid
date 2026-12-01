///|
fn intent_card_surface(card : @view.View) -> Unit {
  card
  .radius(Is(@sf.card_corner))
  .ground(By(@sf.panel_ground))
  .edge(By(fn() { (@sf.control_edge_w, @sf.panel_edge()) }))
  .shadow(By(@sf.glass_control_shadow))
  .shadow_outside(Is(true))
  .clips(Is(true))
  |> ignore
}
