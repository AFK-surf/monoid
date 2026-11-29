# mbui's sizes and idle memory (MB), each main commit that built them

Written by .github/workflows/mbui-size.yml; every line in mbui-size.jsonl (bytes).

## Full app (`apps/mbui`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle | Android idle PSS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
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
| [31e3ab6e8](https://github.com/AFK-surf/monoid/commit/31e3ab6e87246c0e9537abf173ff4445451467a1) feat(rescue): live-binary chaos E2E tests and R3 f | 2.76 | 3.74 | 15.54 | 38.66 | 59.94 | 33.89 | 69.39 | 104.92 | 127.66 |
| [07452cd95](https://github.com/AFK-surf/monoid/commit/07452cd95592ebe6afd3c8d181b9e3af61ea3c5e) perf(ui): eliminate Windows paint glyphs lockstep  | 2.76 | 3.74 | 15.54 | 38.66 | 59.94 | 33.89 | 69.39 | 104.92 | 127.66 |
| [3e484d1d4](https://github.com/AFK-surf/monoid/commit/3e484d1d45ee09e9ec68d014dd9a51c4ef60742a) feat(rescue): independent OS services, slow rescue | 2.76 | 3.74 | 15.53 | 38.66 | 59.94 | 33.9 | 69.39 | 104.96 | 136.79 |
| [e268da1be](https://github.com/AFK-surf/monoid/commit/e268da1bef087ab7553197a270fa67d8fbb28643) fix(mbui): allow shell-tapped screen.view frames t | 2.76 | 3.74 | 15.53 | 38.66 | 59.94 | 33.9 | 69.39 | 105.51 | 129.69 |
| [9c9da56e2](https://github.com/AFK-surf/monoid/commit/9c9da56e29dbdff213c7a3c8f038c166f5ee7bee) feat(station): add station_rescue MCP tool and res | 2.76 | 3.74 | 15.53 | 38.66 | 59.94 | 33.89 | 69.39 | 104.91 | 128.45 |
| [be480edcf](https://github.com/AFK-surf/monoid/commit/be480edcf7c8415db7c5d992b27ab3ba4eba2ac8) fix(mbui): move live output rates card to the bott | 2.76 | 3.74 | 15.53 | 38.66 | 59.93 | 33.89 | 69.38 | 105.07 | 118.3 |
| [96b514d7e](https://github.com/AFK-surf/monoid/commit/96b514d7ea0d8c05740f70cc2fcc0a94ea7cf3ac) perf(ui): cut view tree walk/build/origin_x and fl | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 104.86 | 137.14 |
| [2b44856f8](https://github.com/AFK-surf/monoid/commit/2b44856f8230555c9a3b7d7120020896a1e75f9a) feat(mbui): add libs/ui to AFK-surf/invar sync pip | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 104.86 | 137.14 |
| [99345a14d](https://github.com/AFK-surf/monoid/commit/99345a14d9d9089c27318433e370833eba7bab32) test(launcher): eliminate Linux ETXTBSY race by cr | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 104.86 | 137.14 |
| [edbba054d](https://github.com/AFK-surf/monoid/commit/edbba054d0ab9ef8f24bd0cc2a5e37f295bedfd3) fix(station): replace a Linux front started withou | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 104.86 | 137.14 |
| [2a13fbef6](https://github.com/AFK-surf/monoid/commit/2a13fbef6cab0e1c600ed93db705f4471be60c45) fix(pion-station): fail closed on sync.begin write | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 104.86 | 137.14 |
| [d5b0045db](https://github.com/AFK-surf/monoid/commit/d5b0045dbad7841e43dedbe32e8d70032a663047) feat(station): sync rescue trust.json, signed desc | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 104.86 | 137.14 |
| [e9cce4b29](https://github.com/AFK-surf/monoid/commit/e9cce4b295dd7a29e79496d2e52f80bc534c8830) fix(pion-station): guard post-set symlink removes  | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 104.86 | 137.14 |
| [56b2b329d](https://github.com/AFK-surf/monoid/commit/56b2b329dd3f057959a858178d9e32cb7b6cc66f) feat(station): add minimal failure-domain-isolated | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 104.86 | 137.14 |
| [a7544e848](https://github.com/AFK-surf/monoid/commit/a7544e848190386ca9c82a52097ae699ed76ca02) feat(pion-station): answer device reads on the rea | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 104.86 | 137.14 |
| [31c1967d6](https://github.com/AFK-surf/monoid/commit/31c1967d6f363067fbf6187e47725724d481b597) perf(pion-station): eliminate O(N^2) sync sorting, | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 104.86 | 137.14 |
| [8e282e802](https://github.com/AFK-surf/monoid/commit/8e282e8021f16428b8dab940eb298553a2c5e7c2) fix(pion-station): flush runner done frame before  | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 104.86 | 137.14 |
| [c964ce38f](https://github.com/AFK-surf/monoid/commit/c964ce38ff7aef898130cd59d647572e2646c717) fix(station): cap Linux front glibc arenas, disabl | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 104.86 | 137.14 |
| [07f9aad5e](https://github.com/AFK-surf/monoid/commit/07f9aad5e0d91532ef24d0c19aa45b7a74d5b10c) perf(mbc): accelerate csplit hot paths in C (1.7-2 | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 104.86 | 137.14 |
| [7e278e37d](https://github.com/AFK-surf/monoid/commit/7e278e37d1bcb8ce5bb932a1dff5a23457a71c26) feat(pion-station): add a worker pool for blocking | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 104.86 | 137.14 |
| [85079502c](https://github.com/AFK-surf/monoid/commit/85079502c52d67543affa50ab1593cbaab799a89) feat(station): default every target to Pion on bet | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 104.86 | 137.14 |
| [e144b0647](https://github.com/AFK-surf/monoid/commit/e144b0647c85456c411336f65692397e87e4426a) fix(pion-station): adopt Node mirror manifests and | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 105.14 | 125.17 |
| [5e4c0c8cf](https://github.com/AFK-surf/monoid/commit/5e4c0c8cfb37328155d85b6f9e5d67637ec759ac) fix(ui): render viewer_bar_node back button as an  | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 105.14 | 125.17 |
| [ad6a38b31](https://github.com/AFK-surf/monoid/commit/ad6a38b3190718d67b32a3650d9451dbe7e43f03) fix(mbui): cancel sent-unseen probe and clear pend | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.89 | 69.38 | 105.14 | 125.17 |
| [71f89c31b](https://github.com/AFK-surf/monoid/commit/71f89c31bb4767b7aef7643efe29ad25f277cce9) feat(mbui,core): reveal downloaded files in folder | 2.76 | 3.74 | 15.53 | 38.65 | 59.93 | 33.88 | 69.36 | 105.37 | 131.89 |

## Minimal framework baseline (`libs/ui` `demo`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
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
| [31e3ab6e8](https://github.com/AFK-surf/monoid/commit/31e3ab6e87246c0e9537abf173ff4445451467a1) feat(rescue): live-binary chaos E2E tests and R3 f | 0.6 | 0.78 | 3.05 | 4.08 | 7.58 | 2.24 | 6.34 | 58.95 |
| [07452cd95](https://github.com/AFK-surf/monoid/commit/07452cd95592ebe6afd3c8d181b9e3af61ea3c5e) perf(ui): eliminate Windows paint glyphs lockstep  | 0.6 | 0.78 | 3.05 | 4.08 | 7.58 | 2.24 | 6.34 | 58.84 |
| [3e484d1d4](https://github.com/AFK-surf/monoid/commit/3e484d1d45ee09e9ec68d014dd9a51c4ef60742a) feat(rescue): independent OS services, slow rescue | 0.6 | 0.78 | 3.05 | 4.08 | 7.58 | 2.24 | 6.34 | 58.8 |
| [e268da1be](https://github.com/AFK-surf/monoid/commit/e268da1bef087ab7553197a270fa67d8fbb28643) fix(mbui): allow shell-tapped screen.view frames t | 0.6 | 0.78 | 3.05 | 4.08 | 7.58 | 2.24 | 6.34 | 58.98 |
| [9c9da56e2](https://github.com/AFK-surf/monoid/commit/9c9da56e29dbdff213c7a3c8f038c166f5ee7bee) feat(station): add station_rescue MCP tool and res | 0.6 | 0.78 | 3.05 | 4.08 | 7.58 | 2.24 | 6.34 | 58.89 |
| [be480edcf](https://github.com/AFK-surf/monoid/commit/be480edcf7c8415db7c5d992b27ab3ba4eba2ac8) fix(mbui): move live output rates card to the bott | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 59.11 |
| [96b514d7e](https://github.com/AFK-surf/monoid/commit/96b514d7ea0d8c05740f70cc2fcc0a94ea7cf3ac) perf(ui): cut view tree walk/build/origin_x and fl | 0.6 | 0.78 | 3.05 | 4.08 | 7.58 | 2.24 | 6.34 | 58.98 |
| [2b44856f8](https://github.com/AFK-surf/monoid/commit/2b44856f8230555c9a3b7d7120020896a1e75f9a) feat(mbui): add libs/ui to AFK-surf/invar sync pip | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.64 |
| [99345a14d](https://github.com/AFK-surf/monoid/commit/99345a14d9d9089c27318433e370833eba7bab32) test(launcher): eliminate Linux ETXTBSY race by cr | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.9 |
| [edbba054d](https://github.com/AFK-surf/monoid/commit/edbba054d0ab9ef8f24bd0cc2a5e37f295bedfd3) fix(station): replace a Linux front started withou | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.74 |
| [2a13fbef6](https://github.com/AFK-surf/monoid/commit/2a13fbef6cab0e1c600ed93db705f4471be60c45) fix(pion-station): fail closed on sync.begin write | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.67 |
| [d5b0045db](https://github.com/AFK-surf/monoid/commit/d5b0045dbad7841e43dedbe32e8d70032a663047) feat(station): sync rescue trust.json, signed desc | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.97 |
| [e9cce4b29](https://github.com/AFK-surf/monoid/commit/e9cce4b295dd7a29e79496d2e52f80bc534c8830) fix(pion-station): guard post-set symlink removes  | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 59.08 |
| [56b2b329d](https://github.com/AFK-surf/monoid/commit/56b2b329dd3f057959a858178d9e32cb7b6cc66f) feat(station): add minimal failure-domain-isolated | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.74 |
| [a7544e848](https://github.com/AFK-surf/monoid/commit/a7544e848190386ca9c82a52097ae699ed76ca02) feat(pion-station): answer device reads on the rea | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.67 |
| [31c1967d6](https://github.com/AFK-surf/monoid/commit/31c1967d6f363067fbf6187e47725724d481b597) perf(pion-station): eliminate O(N^2) sync sorting, | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.89 |
| [8e282e802](https://github.com/AFK-surf/monoid/commit/8e282e8021f16428b8dab940eb298553a2c5e7c2) fix(pion-station): flush runner done frame before  | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.82 |
| [c964ce38f](https://github.com/AFK-surf/monoid/commit/c964ce38ff7aef898130cd59d647572e2646c717) fix(station): cap Linux front glibc arenas, disabl | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.97 |
| [07f9aad5e](https://github.com/AFK-surf/monoid/commit/07f9aad5e0d91532ef24d0c19aa45b7a74d5b10c) perf(mbc): accelerate csplit hot paths in C (1.7-2 | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.84 |
| [7e278e37d](https://github.com/AFK-surf/monoid/commit/7e278e37d1bcb8ce5bb932a1dff5a23457a71c26) feat(pion-station): add a worker pool for blocking | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.89 |
| [85079502c](https://github.com/AFK-surf/monoid/commit/85079502c52d67543affa50ab1593cbaab799a89) feat(station): default every target to Pion on bet | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.7 |
| [e144b0647](https://github.com/AFK-surf/monoid/commit/e144b0647c85456c411336f65692397e87e4426a) fix(pion-station): adopt Node mirror manifests and | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 59.07 |
| [5e4c0c8cf](https://github.com/AFK-surf/monoid/commit/5e4c0c8cfb37328155d85b6f9e5d67637ec759ac) fix(ui): render viewer_bar_node back button as an  | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.75 |
| [ad6a38b31](https://github.com/AFK-surf/monoid/commit/ad6a38b3190718d67b32a3650d9451dbe7e43f03) fix(mbui): cancel sent-unseen probe and clear pend | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 59.13 |
| [71f89c31b](https://github.com/AFK-surf/monoid/commit/71f89c31bb4767b7aef7643efe29ad25f277cce9) feat(mbui,core): reveal downloaded files in folder | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.67 |
