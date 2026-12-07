# Working in `pion/app/packages/sfbase` (for agents)

- A workspace plugin's view runs only at the `views.sidebar_applet` API this app speaks (`plugin_view_api`, through
  `plugin_proto`'s `check_surface_api`; its alpha only while 实验性功能's `plugins` is on), checked before any module is
  compiled: one of another version stops in place with its words, no memory held. `OP_UI_INIT` says `hostApi` and
  `capabilities` as fields a view built before may ignore.
- The `.mbui` vocabulary a view is promised is `viz_mbui_contract.pion`'s, frozen by `plugin_view_api_test.pion`: a type
  or key `viz_render_node` draws is never taken away or redrawn otherwise while its API version is spoken; one added is
  added to the vocabulary in the same change. A node this app cannot draw as asked (`minApi`, `requires`, an unknown
  `type`) goes to its `fallback` or nothing, never failing the tree around it; a node asking none of these is drawn as
  before.
