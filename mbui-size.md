# mbui's sizes and idle memory (MB), each main commit that built them

Written by .github/workflows/mbui-size.yml; every line in mbui-size.jsonl (bytes).

## Full app (`apps/mbui`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle | Android idle PSS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [747cefc28](https://github.com/AFK-surf/monoid/commit/747cefc2810b3062e79347471d708747ffea5031) fix(ui): composite layered video streams into Wind | 2.77 | 3.75 | 15.61 | 38.88 | 60.14 | 34.04 | 69.54 | 106.04 | 133.49 |
| [10a0a6598](https://github.com/AFK-surf/monoid/commit/10a0a65984e117c158791bb0d48b2a3e8685f336) feat(i18n): add Traditional Chinese, Japanese, and | 2.77 | 3.75 | 15.61 | 38.88 | 60.14 | 34.04 | 69.54 | 105.87 | 129.54 |
| [48e699e58](https://github.com/AFK-surf/monoid/commit/48e699e58ae1ae8a3cad5b34077b511b362d3939) fix(ui): detach inputs_in before let_go callbacks  | 2.77 | 3.75 | 15.61 | 38.88 | 60.14 | 34.04 | 69.54 | 105.87 | 129.54 |
| [88d2d04c4](https://github.com/AFK-surf/monoid/commit/88d2d04c468dea590cb5316f17cdcbf0b00bb7fa) feat(station-pion): add device-side lock/ways/stat | 2.77 | 3.76 | 15.59 | 38.87 | 60.12 | 34.04 | 69.53 | 105.79 | 125.71 |
| [73caf9d6f](https://github.com/AFK-surf/monoid/commit/73caf9d6f37b005b0d34d834a79abcbb3f91b1fa) fix(mbui): morph expanded bottom-bar menu corner r | 2.77 | 3.76 | 15.59 | 38.87 | 60.12 | 34.04 | 69.53 | 105.79 | 125.71 |
| [4a83c9425](https://github.com/AFK-surf/monoid/commit/4a83c942589455c933dd3e873a751579ae8fa75d) feat(pion/station): P0-G3 chat_post/chat_state pro | 2.77 | 3.76 | 15.59 | 38.87 | 60.12 | 34.04 | 69.53 | 105.83 | 132.92 |
| [ba76f68f6](https://github.com/AFK-surf/monoid/commit/ba76f68f63db24177e129dcc4fce658adf65b027) Use copy-on-write cloning in mbc, worktree checkou | 2.77 | 3.76 | 15.59 | 38.87 | 60.12 | 34.04 | 69.53 | 105.83 | 132.92 |
| [e164ba9d8](https://github.com/AFK-surf/monoid/commit/e164ba9d8ac05ad73a760efd57b80b55ce80783b) fix(station): retry synchronous private writes pas | 2.77 | 3.76 | 15.59 | 38.87 | 60.12 | 34.04 | 69.53 | 105.83 | 132.92 |
| [d9775ec75](https://github.com/AFK-surf/monoid/commit/d9775ec75e4aedb2d3c1964c5572563a6df7453d) feat(pion-station): wire health.json, presence/clo | 2.77 | 3.76 | 15.59 | 38.87 | 60.12 | 34.04 | 69.53 | 105.83 | 132.92 |
| [c343932c9](https://github.com/AFK-surf/monoid/commit/c343932c9a95314b31aa3a6197e304ebbf4e1502) fix(ui): restore iOS 27 45pt lifted lens overhang  | 2.77 | 3.76 | 15.59 | 38.87 | 60.12 | 34.04 | 69.53 | 105.83 | 132.92 |
| [f093e1991](https://github.com/AFK-surf/monoid/commit/f093e1991848c8a4caa7f96267df580a657a317c) feat(mbui,core): remove chats and usage hover card | 2.77 | 3.76 | 15.59 | 38.87 | 60.12 | 34.04 | 69.53 | 106.01 | 134.62 |
| [4c61afc6f](https://github.com/AFK-surf/monoid/commit/4c61afc6feb6c33872a1f51f22d3a934698398d2) fix(mbui): use CFEqual for Apple primary-font fast | 2.77 | 3.76 | 15.6 | 38.89 | 60.18 | 34.06 | 69.58 | 105.96 | 133.22 |
| [154a1b835](https://github.com/AFK-surf/monoid/commit/154a1b835502932265c12873871d477c133daafc) fix(ui,mbui): accelerate content_lens blur pyramid | 2.77 | 3.76 | 15.6 | 38.89 | 60.18 | 34.06 | 69.58 | 105.96 | 133.22 |
| [b7697a61b](https://github.com/AFK-surf/monoid/commit/b7697a61bb51fd3b160c919c7145db4c5fcfa010) fix(ui,mbui): use text font slot for message previ | 2.77 | 3.76 | 15.6 | 38.89 | 60.17 | 34.06 | 69.56 | 105.45 | 118.47 |
| [c25c7a04a](https://github.com/AFK-surf/monoid/commit/c25c7a04ad6aa5f66526678038c54fc4866bae5d) fix(ui): keep iOS field focus when keyboard hides  | 2.77 | 3.76 | 15.6 | 38.89 | 60.17 | 34.06 | 69.56 | 105.94 | 127.52 |
| [74d2b1903](https://github.com/AFK-surf/monoid/commit/74d2b1903d01aa6b59f540355772266b1bb63437) perf(ui): avoid CoreText caret-table builds in App | 2.77 | 3.76 | 15.6 | 38.89 | 60.17 | 34.06 | 69.56 | 105.71 | 135.56 |
| [e96d9e77f](https://github.com/AFK-surf/monoid/commit/e96d9e77f16b6b94270fd697206c0f69140c96e1) fix(pion-station): defer MCP door bind and announc | 2.77 | 3.76 | 15.6 | 38.89 | 60.17 | 34.06 | 69.56 | 105.76 | 128.45 |
| [4c41ba265](https://github.com/AFK-surf/monoid/commit/4c41ba265510bcc80871c89bc1e7378124272167) fix(test): return unique Slack ts per chat.postMes | 2.77 | 3.76 | 15.6 | 38.89 | 60.17 | 34.06 | 69.56 | 105.76 | 128.45 |
| [6ac314832](https://github.com/AFK-surf/monoid/commit/6ac314832191b4473d5e4e909489f9381d8a4a5f) fix(website): center vertical dot annotations in W | 2.77 | 3.75 | 15.57 | 38.75 | 60.09 | 33.92 | 69.49 | 105.1 | 117.23 |
| [4db9ed903](https://github.com/AFK-surf/monoid/commit/4db9ed903be31ec9b9034037028790b904631ef7) fix(mbui): stabilize narrow Profiles Manage table  | 2.77 | 3.75 | 15.57 | 38.75 | 60.09 | 33.92 | 69.49 | 105.1 | 117.23 |
| [902a1c851](https://github.com/AFK-surf/monoid/commit/902a1c8517db8c1c652067eb7e2c2aa35521c9c5) feat(vault): first-time personal vault setup TOFU  | 2.77 | 3.75 | 15.56 | 38.74 | 60.03 | 33.92 | 69.46 | 105.1 | 130.58 |
| [4d00f60e0](https://github.com/AFK-surf/monoid/commit/4d00f60e033dc1e14e241efee2b0bba1b2a4680b) fix(station): create deferred_files upload_name in | 2.77 | 3.75 | 15.56 | 38.74 | 60.03 | 33.92 | 69.46 | 105.1 | 130.58 |
| [3d9f97c76](https://github.com/AFK-surf/monoid/commit/3d9f97c76a1b29f22b97020af94f8d591a122fac) fix(pion-station): wire whole-daemon peer sync rou | 2.77 | 3.75 | 15.56 | 38.74 | 60.03 | 33.92 | 69.46 | 105.1 | 130.58 |
| [8c957b8c0](https://github.com/AFK-surf/monoid/commit/8c957b8c01437bd0ff6ca459a8334c29951d1a5e) fix(station): serve cached thumbnails, posters and | 2.77 | 3.75 | 15.56 | 38.74 | 60.03 | 33.92 | 69.46 | 105.1 | 130.58 |
| [d4a50f17e](https://github.com/AFK-surf/monoid/commit/d4a50f17ea0163a1d84dff4e0a9dd6aea6580851) fix(pion-station): support outbound and inbound at | 2.77 | 3.75 | 15.56 | 38.73 | 60.03 | 33.92 | 69.46 | 105.12 | 113.51 |
| [3246b61eb](https://github.com/AFK-surf/monoid/commit/3246b61eb9bd5821da35fa38a11e1f4e99f128cd) perf(ui): eliminate GIF moving_key decode storm, b | 2.77 | 3.75 | 15.56 | 38.73 | 60.03 | 33.92 | 69.46 | 105.12 | 113.51 |
| [f4415f49d](https://github.com/AFK-surf/monoid/commit/f4415f49dba0b003e8679d12d456a94d68a6edde) fix(ci): prevent preview windows 5m timeout on bra | 2.77 | 3.75 | 15.56 | 38.73 | 60.02 | 33.91 | 69.46 | 104.91 | 130.89 |
| [8d67574bd](https://github.com/AFK-surf/monoid/commit/8d67574bd497ba67ef679c1cef1e1646fa03c463) fix(pion-station): persist queued remote tasks and | 2.77 | 3.75 | 15.56 | 38.73 | 60.02 | 33.91 | 69.46 | 104.91 | 130.89 |
| [cf17e3a4e](https://github.com/AFK-surf/monoid/commit/cf17e3a4eeba49d0e80284a2335946c308482065) fix(mesh): remove Incoming stream head-of-line blo | 2.77 | 3.75 | 15.56 | 38.73 | 60.02 | 33.91 | 69.46 | 104.91 | 130.89 |
| [bad86b37c](https://github.com/AFK-surf/monoid/commit/bad86b37cd67afe90f1e482d69aab09311340e70) fix(pion-station): fix thread SSE fields, agent at | 2.77 | 3.75 | 15.56 | 38.73 | 60.02 | 33.91 | 69.46 | 105.1 | 137.19 |
| [774921c64](https://github.com/AFK-surf/monoid/commit/774921c64ed4d9846cb87148d636bede9764ba46) feat(mbui,ui): port Comma GlassTabBar overflow men | 2.77 | 3.75 | 15.56 | 38.73 | 60.02 | 33.91 | 69.46 | 105.1 | 137.19 |
| [dfc1dd4cd](https://github.com/AFK-surf/monoid/commit/dfc1dd4cd971acf93ca9027374760ca7b6d4039f) fix(shell): hold no buffer for idle carried stream | 2.76 | 3.74 | 15.54 | 38.72 | 59.95 | 33.89 | 69.39 | 105.02 | 110.97 |
| [1378631ec](https://github.com/AFK-surf/monoid/commit/1378631ecc7cf44b63ef2d971b0a97bdbb40ef21) ci(test): add weighted longest-first check-core sl | 2.76 | 3.74 | 15.54 | 38.66 | 59.95 | 33.9 | 69.39 | 105.1 | 122.19 |
| [b3308b43a](https://github.com/AFK-surf/monoid/commit/b3308b43a20331aff2d14bf3946422a01120b0b2) fix(mbui): move Duo fullscreen tab actions into na | 2.76 | 3.74 | 15.54 | 38.66 | 59.95 | 33.9 | 69.39 | 105.1 | 122.19 |
| [ff3678aac](https://github.com/AFK-surf/monoid/commit/ff3678aac9ee8b4605b7ba59d826825f5c0e470c) ci(pion): align Pion workflows to 3m timeout cap,  | 2.76 | 3.74 | 15.54 | 38.67 | 59.94 | 33.89 | 69.39 | 105.19 | 108.39 |
| [57813da7f](https://github.com/AFK-surf/monoid/commit/57813da7f3ac1653845d0eb8dce98e120505b585) fix(pion-station): accept pooled rig-e2e tells, fi | 2.76 | 3.74 | 15.54 | 38.67 | 59.94 | 33.89 | 69.39 | 105.19 | 108.39 |
| [0e9211787](https://github.com/AFK-surf/monoid/commit/0e9211787e4e59a6ade2a96761bc8522f5e68abd) fix(rescue): silence macOS unreachable-code and de | 2.76 | 3.74 | 15.54 | 38.67 | 59.94 | 33.89 | 69.39 | 105.19 | 108.39 |
| [7b85d1d3f](https://github.com/AFK-surf/monoid/commit/7b85d1d3f12bd948cf95b7c32f0ad1a63e1109f2) fix(ui,sync-invar): stage --packages dep closure/A | 2.76 | 3.74 | 15.54 | 38.67 | 59.94 | 33.89 | 69.39 | 105.19 | 108.39 |
| [12535a33a](https://github.com/AFK-surf/monoid/commit/12535a33a3947bbaf1ae9f84888374cefa230145) feat(comma): support Comma-managed memory takeover | 2.76 | 3.74 | 15.54 | 38.66 | 59.94 | 33.89 | 69.39 | 104.92 | 127.66 |
| [5ade6a680](https://github.com/AFK-surf/monoid/commit/5ade6a680b207f27e1a683a77e22af0cfd47a031) fix(rescue): open no console window on Windows (#9 | 2.76 | 3.74 | 15.54 | 38.66 | 59.94 | 33.89 | 69.39 | 104.92 | 127.66 |

## Minimal framework baseline (`libs/ui` `demo`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [747cefc28](https://github.com/AFK-surf/monoid/commit/747cefc2810b3062e79347471d708747ffea5031) fix(ui): composite layered video streams into Wind | 0.6 | 0.79 | 3.06 | 4.08 | 7.61 | 2.25 | 6.37 | 58.87 |
| [10a0a6598](https://github.com/AFK-surf/monoid/commit/10a0a65984e117c158791bb0d48b2a3e8685f336) feat(i18n): add Traditional Chinese, Japanese, and | 0.6 | 0.79 | 3.06 | 4.08 | 7.61 | 2.25 | 6.37 | 59.25 |
| [48e699e58](https://github.com/AFK-surf/monoid/commit/48e699e58ae1ae8a3cad5b34077b511b362d3939) fix(ui): detach inputs_in before let_go callbacks  | 0.6 | 0.79 | 3.06 | 4.08 | 7.61 | 2.25 | 6.37 | 58.82 |
| [88d2d04c4](https://github.com/AFK-surf/monoid/commit/88d2d04c468dea590cb5316f17cdcbf0b00bb7fa) feat(station-pion): add device-side lock/ways/stat | 0.6 | 0.78 | 3.06 | 4.08 | 7.6 | 2.25 | 6.36 | 58.75 |
| [73caf9d6f](https://github.com/AFK-surf/monoid/commit/73caf9d6f37b005b0d34d834a79abcbb3f91b1fa) fix(mbui): morph expanded bottom-bar menu corner r | 0.6 | 0.78 | 3.06 | 4.08 | 7.6 | 2.25 | 6.36 | 58.95 |
| [4a83c9425](https://github.com/AFK-surf/monoid/commit/4a83c942589455c933dd3e873a751579ae8fa75d) feat(pion/station): P0-G3 chat_post/chat_state pro | 0.6 | 0.78 | 3.06 | 4.08 | 7.6 | 2.25 | 6.36 | 58.75 |
| [ba76f68f6](https://github.com/AFK-surf/monoid/commit/ba76f68f63db24177e129dcc4fce658adf65b027) Use copy-on-write cloning in mbc, worktree checkou | 0.6 | 0.78 | 3.06 | 4.08 | 7.6 | 2.25 | 6.36 | 59.02 |
| [e164ba9d8](https://github.com/AFK-surf/monoid/commit/e164ba9d8ac05ad73a760efd57b80b55ce80783b) fix(station): retry synchronous private writes pas | 0.6 | 0.78 | 3.06 | 4.08 | 7.6 | 2.25 | 6.36 | 59.08 |
| [d9775ec75](https://github.com/AFK-surf/monoid/commit/d9775ec75e4aedb2d3c1964c5572563a6df7453d) feat(pion-station): wire health.json, presence/clo | 0.6 | 0.78 | 3.06 | 4.08 | 7.6 | 2.25 | 6.36 | 58.67 |
| [c343932c9](https://github.com/AFK-surf/monoid/commit/c343932c9a95314b31aa3a6197e304ebbf4e1502) fix(ui): restore iOS 27 45pt lifted lens overhang  | 0.6 | 0.78 | 3.06 | 4.08 | 7.6 | 2.25 | 6.36 | 58.87 |
| [f093e1991](https://github.com/AFK-surf/monoid/commit/f093e1991848c8a4caa7f96267df580a657a317c) feat(mbui,core): remove chats and usage hover card | 0.6 | 0.78 | 3.06 | 4.08 | 7.6 | 2.25 | 6.36 | 59.02 |
| [4c61afc6f](https://github.com/AFK-surf/monoid/commit/4c61afc6feb6c33872a1f51f22d3a934698398d2) fix(mbui): use CFEqual for Apple primary-font fast | 0.6 | 0.78 | 3.06 | 4.08 | 7.6 | 2.25 | 6.36 | 58.69 |
| [154a1b835](https://github.com/AFK-surf/monoid/commit/154a1b835502932265c12873871d477c133daafc) fix(ui,mbui): accelerate content_lens blur pyramid | 0.6 | 0.78 | 3.06 | 4.08 | 7.6 | 2.25 | 6.36 | 58.77 |
| [b7697a61b](https://github.com/AFK-surf/monoid/commit/b7697a61bb51fd3b160c919c7145db4c5fcfa010) fix(ui,mbui): use text font slot for message previ | 0.6 | 0.78 | 3.06 | 4.08 | 7.59 | 2.25 | 6.36 | 59 |
| [c25c7a04a](https://github.com/AFK-surf/monoid/commit/c25c7a04ad6aa5f66526678038c54fc4866bae5d) fix(ui): keep iOS field focus when keyboard hides  | 0.6 | 0.78 | 3.06 | 4.08 | 7.59 | 2.25 | 6.36 | 59 |
| [74d2b1903](https://github.com/AFK-surf/monoid/commit/74d2b1903d01aa6b59f540355772266b1bb63437) perf(ui): avoid CoreText caret-table builds in App | 0.6 | 0.78 | 3.06 | 4.08 | 7.59 | 2.25 | 6.36 | 58.77 |
| [e96d9e77f](https://github.com/AFK-surf/monoid/commit/e96d9e77f16b6b94270fd697206c0f69140c96e1) fix(pion-station): defer MCP door bind and announc | 0.6 | 0.78 | 3.06 | 4.08 | 7.59 | 2.25 | 6.36 | 58.87 |
| [4c41ba265](https://github.com/AFK-surf/monoid/commit/4c41ba265510bcc80871c89bc1e7378124272167) fix(test): return unique Slack ts per chat.postMes | 0.6 | 0.78 | 3.06 | 4.08 | 7.59 | 2.25 | 6.36 | 58.57 |
| [6ac314832](https://github.com/AFK-surf/monoid/commit/6ac314832191b4473d5e4e909489f9381d8a4a5f) fix(website): center vertical dot annotations in W | 0.6 | 0.78 | 3.06 | 4.08 | 7.59 | 2.25 | 6.36 | 59.05 |
| [4db9ed903](https://github.com/AFK-surf/monoid/commit/4db9ed903be31ec9b9034037028790b904631ef7) fix(mbui): stabilize narrow Profiles Manage table  | 0.6 | 0.78 | 3.06 | 4.08 | 7.59 | 2.25 | 6.36 | 59.07 |
| [902a1c851](https://github.com/AFK-surf/monoid/commit/902a1c8517db8c1c652067eb7e2c2aa35521c9c5) feat(vault): first-time personal vault setup TOFU  | 0.6 | 0.78 | 3.06 | 4.08 | 7.59 | 2.25 | 6.36 | 58.79 |
| [4d00f60e0](https://github.com/AFK-surf/monoid/commit/4d00f60e033dc1e14e241efee2b0bba1b2a4680b) fix(station): create deferred_files upload_name in | 0.6 | 0.78 | 3.06 | 4.08 | 7.59 | 2.25 | 6.36 | 58.75 |
| [3d9f97c76](https://github.com/AFK-surf/monoid/commit/3d9f97c76a1b29f22b97020af94f8d591a122fac) fix(pion-station): wire whole-daemon peer sync rou | 0.6 | 0.78 | 3.06 | 4.08 | 7.59 | 2.25 | 6.36 | 58.85 |
| [8c957b8c0](https://github.com/AFK-surf/monoid/commit/8c957b8c01437bd0ff6ca459a8334c29951d1a5e) fix(station): serve cached thumbnails, posters and | 0.6 | 0.78 | 3.06 | 4.08 | 7.59 | 2.25 | 6.36 | 58.82 |
| [d4a50f17e](https://github.com/AFK-surf/monoid/commit/d4a50f17ea0163a1d84dff4e0a9dd6aea6580851) fix(pion-station): support outbound and inbound at | 0.6 | 0.78 | 3.06 | 4.08 | 7.59 | 2.25 | 6.36 | 58.7 |
| [3246b61eb](https://github.com/AFK-surf/monoid/commit/3246b61eb9bd5821da35fa38a11e1f4e99f128cd) perf(ui): eliminate GIF moving_key decode storm, b | 0.6 | 0.78 | 3.06 | 4.08 | 7.59 | 2.25 | 6.36 | 58.95 |
| [f4415f49d](https://github.com/AFK-surf/monoid/commit/f4415f49dba0b003e8679d12d456a94d68a6edde) fix(ci): prevent preview windows 5m timeout on bra | 0.6 | 0.78 | 3.05 | 4.07 | 7.59 | 2.25 | 6.36 | 59.05 |
| [8d67574bd](https://github.com/AFK-surf/monoid/commit/8d67574bd497ba67ef679c1cef1e1646fa03c463) fix(pion-station): persist queued remote tasks and | 0.6 | 0.78 | 3.05 | 4.07 | 7.59 | 2.25 | 6.36 | 58.93 |
| [cf17e3a4e](https://github.com/AFK-surf/monoid/commit/cf17e3a4eeba49d0e80284a2335946c308482065) fix(mesh): remove Incoming stream head-of-line blo | 0.6 | 0.78 | 3.05 | 4.07 | 7.59 | 2.25 | 6.36 | 58.95 |
| [bad86b37c](https://github.com/AFK-surf/monoid/commit/bad86b37cd67afe90f1e482d69aab09311340e70) fix(pion-station): fix thread SSE fields, agent at | 0.6 | 0.78 | 3.05 | 4.07 | 7.59 | 2.25 | 6.36 | 58.69 |
| [774921c64](https://github.com/AFK-surf/monoid/commit/774921c64ed4d9846cb87148d636bede9764ba46) feat(mbui,ui): port Comma GlassTabBar overflow men | 0.6 | 0.78 | 3.05 | 4.07 | 7.59 | 2.25 | 6.36 | 58.77 |
| [dfc1dd4cd](https://github.com/AFK-surf/monoid/commit/dfc1dd4cd971acf93ca9027374760ca7b6d4039f) fix(shell): hold no buffer for idle carried stream | 0.6 | 0.78 | 3.05 | 4.08 | 7.58 | 2.24 | 6.36 | 58.92 |
| [1378631ec](https://github.com/AFK-surf/monoid/commit/1378631ecc7cf44b63ef2d971b0a97bdbb40ef21) ci(test): add weighted longest-first check-core sl | 0.6 | 0.78 | 3.05 | 4.08 | 7.58 | 2.24 | 6.36 | 58.87 |
| [b3308b43a](https://github.com/AFK-surf/monoid/commit/b3308b43a20331aff2d14bf3946422a01120b0b2) fix(mbui): move Duo fullscreen tab actions into na | 0.6 | 0.78 | 3.05 | 4.08 | 7.58 | 2.24 | 6.36 | 58.61 |
| [ff3678aac](https://github.com/AFK-surf/monoid/commit/ff3678aac9ee8b4605b7ba59d826825f5c0e470c) ci(pion): align Pion workflows to 3m timeout cap,  | 0.6 | 0.78 | 3.05 | 4.08 | 7.58 | 2.24 | 6.36 | 58.89 |
| [57813da7f](https://github.com/AFK-surf/monoid/commit/57813da7f3ac1653845d0eb8dce98e120505b585) fix(pion-station): accept pooled rig-e2e tells, fi | 0.6 | 0.78 | 3.05 | 4.08 | 7.58 | 2.24 | 6.36 | 58.98 |
| [0e9211787](https://github.com/AFK-surf/monoid/commit/0e9211787e4e59a6ade2a96761bc8522f5e68abd) fix(rescue): silence macOS unreachable-code and de | 0.6 | 0.78 | 3.05 | 4.08 | 7.58 | 2.24 | 6.36 | 58.75 |
| [7b85d1d3f](https://github.com/AFK-surf/monoid/commit/7b85d1d3f12bd948cf95b7c32f0ad1a63e1109f2) fix(ui,sync-invar): stage --packages dep closure/A | 0.6 | 0.78 | 3.05 | 4.08 | 7.58 | 2.24 | 6.36 | 58.8 |
| [12535a33a](https://github.com/AFK-surf/monoid/commit/12535a33a3947bbaf1ae9f84888374cefa230145) feat(comma): support Comma-managed memory takeover | 0.6 | 0.78 | 3.05 | 4.08 | 7.58 | 2.24 | 6.34 | 58.93 |
| [5ade6a680](https://github.com/AFK-surf/monoid/commit/5ade6a680b207f27e1a683a77e22af0cfd47a031) fix(rescue): open no console window on Windows (#9 | 0.6 | 0.78 | 3.05 | 4.08 | 7.58 | 2.24 | 6.34 | 59.11 |
