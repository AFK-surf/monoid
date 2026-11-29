# mbui's sizes and idle memory (MB), each main commit that built them

Written by .github/workflows/mbui-size.yml; every line in mbui-size.jsonl (bytes).

## Full app (`apps/mbui`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle | Android idle PSS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [c1339b840](https://github.com/AFK-surf/monoid/commit/c1339b8406a69b0e197edeb2f7837c64d96a874a) fix(ci): publish stable's Mac station natives to t | 2.99 | 4.09 | 17.41 | 39.7 | 62.04 | 34.88 | 71.41 | 113.89 | 141.09 |
| [56de42e01](https://github.com/AFK-surf/monoid/commit/56de42e01b98498c36328e742669a359999bde82) ci(mbui): speed up cold release/* realsize and app | 2.99 | 4.09 | 17.41 | 39.7 | 62.04 | 34.88 | 71.41 | 113.89 | 141.09 |
| [df1ef0f3f](https://github.com/AFK-surf/monoid/commit/df1ef0f3fba85fbd06d5b21453f80623e1e54c79) revert(website): keep monoid.build as it was befor | 2.99 | 4.09 | 17.41 | 39.69 | 62.02 | 34.87 | 71.39 | 114.77 | 139.59 |
| [4cbbfc0dd](https://github.com/AFK-surf/monoid/commit/4cbbfc0dd1aa37cd4e6653ba4350766bb2f4a4e7) feat(website): render monoid.build's device showca | 2.99 | 4.09 | 17.41 | 39.69 | 62.02 | 34.87 | 71.39 | 114.77 | 139.59 |
| [c2745a1fb](https://github.com/AFK-surf/monoid/commit/c2745a1fbf5a1dc4b6b4a822dec025d1448c9952) feat(peek): optimize archived chat hover preview a | 2.99 | 4.09 | 17.41 | 39.69 | 62.02 | 34.87 | 71.39 | 113.76 | 139.59 |
| [477821142](https://github.com/AFK-surf/monoid/commit/477821142770ab3f1e62ebbf6bd21a7de4501365) fix(launcher): abandon unkillable nodes after SIGK | 2.99 | 4.09 | 17.41 | 39.69 | 62.02 | 34.87 | 71.39 | 113.76 | 139.59 |
| [d442c351b](https://github.com/AFK-surf/monoid/commit/d442c351bc5be39c4914898edd7ac2f58d63df3a) feat(website): refresh still.fail and youdid.wtf U | 2.99 | 4.09 | 17.41 | 39.69 | 62.02 | 34.87 | 71.39 | 113.76 | 139.59 |
| [0617e5c35](https://github.com/AFK-surf/monoid/commit/0617e5c3517452ada225160a43ee2e7ed7beca26) feat(station): post chat notice when an account st | 2.99 | 4.09 | 17.41 | 39.69 | 62.02 | 34.87 | 71.39 | 113.76 | 139.59 |
| [d536ee5d0](https://github.com/AFK-surf/monoid/commit/d536ee5d02ecf50c56bc60c39e79b8e6f219ca10) feat(mbui,ui): redesign Medium/Large viewer top ba | 2.99 | 4.09 | 17.41 | 39.69 | 62.02 | 34.87 | 71.39 | 113.26 | 129.29 |
| [77675ed38](https://github.com/AFK-surf/monoid/commit/77675ed38adc966ad633a77d8aa8cf3c69218dcc) fix(station,pion-station): match client overview/h | 2.99 | 4.09 | 17.39 | 39.68 | 61.97 | 34.86 | 71.36 | 113.2 | 135.83 |
| [6348c4b79](https://github.com/AFK-surf/monoid/commit/6348c4b790613b048b039db48f63226aad842a8c) feat(core,mbui,station): drop Report and offer Con | 2.99 | 4.09 | 17.39 | 39.68 | 61.97 | 34.86 | 71.36 | 113.2 | 135.83 |
| [d9ecc53e7](https://github.com/AFK-surf/monoid/commit/d9ecc53e7b8553d3c7c1e986d23bb17dedac730f) ci(station): weight 4-worker lock/rules tests by c | 2.99 | 4.09 | 17.39 | 39.67 | 61.96 | 34.86 | 71.36 | 113.48 | 132.89 |
| [75a477a22](https://github.com/AFK-surf/monoid/commit/75a477a220da648769bcf98d60c3ec334e54fb58) fix(ui): let wide Markdown tables scroll to align  | 2.99 | 4.09 | 17.39 | 39.67 | 61.96 | 34.86 | 71.36 | 113.48 | 132.89 |
| [ec301a157](https://github.com/AFK-surf/monoid/commit/ec301a1572f0d5ae63186e6513acffa82803ab2b) fix(ui): release dropped MBFrame outside present_m | 2.99 | 4.09 | 17.39 | 39.67 | 61.96 | 34.86 | 71.36 | 113.48 | 132.89 |
| [40ac9e84d](https://github.com/AFK-surf/monoid/commit/40ac9e84da6d981aa80e892ba0d9918b887c3aa0) feat(station-pion): complete Comma protocol, cross | 2.99 | 4.09 | 17.39 | 39.67 | 61.96 | 34.86 | 71.36 | 113.66 | 137.25 |
| [1c39e461d](https://github.com/AFK-surf/monoid/commit/1c39e461d8e0f4d1ad6226164bfd52ff1272f0f4) fix(pion-station): send conn.close instead of endp | 2.99 | 4.09 | 17.39 | 39.67 | 61.96 | 34.86 | 71.36 | 113.66 | 137.25 |
| [2647defc2](https://github.com/AFK-surf/monoid/commit/2647defc2ad2560f7fef193708d816cec5aead3e) fix(station): align Pion side E2E tests with post- | 2.99 | 4.09 | 17.39 | 39.67 | 61.96 | 34.86 | 71.36 | 113.66 | 137.25 |
| [cb8740007](https://github.com/AFK-surf/monoid/commit/cb8740007e6ee644678634f36edaf8d1955d9a93) feat(mbui,ui): move wide update prompt above botto | 2.99 | 4.09 | 17.39 | 39.67 | 61.96 | 34.86 | 71.36 | 113.58 | 117.89 |
| [6d73758cf](https://github.com/AFK-surf/monoid/commit/6d73758cf60a17b1356bd2e0e3664f07f43b3a50) feat(pion-station): wire outbound dirsync/back, /p | 2.99 | 4.09 | 17.39 | 39.67 | 61.96 | 34.86 | 71.36 | 113.69 | 121.16 |
| [df34cd926](https://github.com/AFK-surf/monoid/commit/df34cd92696cde683f14a690183003dd6c6d4471) fix(station,core): use subscription overage credit | 2.99 | 4.09 | 17.39 | 39.67 | 61.96 | 34.84 | 71.28 | 113.43 | 137.26 |
| [5dc35971c](https://github.com/AFK-surf/monoid/commit/5dc35971c61f6dba332d755f1dda79e128f1192c) fix(mbui): remove opaque band scrim and badge halo | 2.99 | 4.09 | 17.39 | 39.67 | 61.96 | 34.84 | 71.28 | 113.43 | 137.26 |
| [591763268](https://github.com/AFK-surf/monoid/commit/591763268eb444e50e178c900a5790d7d06f8462) feat(pion-station): wire replica backup runner and | 2.99 | 4.09 | 17.39 | 39.66 | 61.87 | 34.84 | 71.28 | 113.43 | 140.27 |
| [d42211e9a](https://github.com/AFK-surf/monoid/commit/d42211e9a85ff0148dde83f7b02ba1d9e8e2cf3c) fix(mbui,ui): remove sidebar-switch animations exc | 2.99 | 4.09 | 17.39 | 39.66 | 61.87 | 34.84 | 71.28 | 113.43 | 140.27 |
| [7c47fb337](https://github.com/AFK-surf/monoid/commit/7c47fb337e4f63b8650b1d33dff72ee6c9763abc) feat(station-pion): implement cursor, copilot, dsh | 2.99 | 4.09 | 17.39 | 39.66 | 61.87 | 34.84 | 71.28 | 113.43 | 140.27 |
| [fd4392340](https://github.com/AFK-surf/monoid/commit/fd4392340faed6588dddbad73b737eb352b840b9) feat(pion/station): cross-station & for=me session | 2.99 | 4.09 | 17.39 | 39.66 | 61.87 | 34.84 | 71.28 | 113.61 | 133.9 |
| [03066ed43](https://github.com/AFK-surf/monoid/commit/03066ed43b2a727d69da279d3e3073f7ba72a71c) feat(pion-station): add active cross-station memor | 2.99 | 4.09 | 17.39 | 39.66 | 61.87 | 34.84 | 71.28 | 113.61 | 133.9 |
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

## Minimal framework baseline (`libs/ui` `demo`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [c1339b840](https://github.com/AFK-surf/monoid/commit/c1339b8406a69b0e197edeb2f7837c64d96a874a) fix(ci): publish stable's Mac station natives to t | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 58.97 |
| [56de42e01](https://github.com/AFK-surf/monoid/commit/56de42e01b98498c36328e742669a359999bde82) ci(mbui): speed up cold release/* realsize and app | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 58.97 |
| [df1ef0f3f](https://github.com/AFK-surf/monoid/commit/df1ef0f3fba85fbd06d5b21453f80623e1e54c79) revert(website): keep monoid.build as it was befor | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 58.9 |
| [4cbbfc0dd](https://github.com/AFK-surf/monoid/commit/4cbbfc0dd1aa37cd4e6653ba4350766bb2f4a4e7) feat(website): render monoid.build's device showca | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 59.21 |
| [c2745a1fb](https://github.com/AFK-surf/monoid/commit/c2745a1fbf5a1dc4b6b4a822dec025d1448c9952) feat(peek): optimize archived chat hover preview a | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 59.11 |
| [477821142](https://github.com/AFK-surf/monoid/commit/477821142770ab3f1e62ebbf6bd21a7de4501365) fix(launcher): abandon unkillable nodes after SIGK | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 68.95 |
| [d442c351b](https://github.com/AFK-surf/monoid/commit/d442c351bc5be39c4914898edd7ac2f58d63df3a) feat(website): refresh still.fail and youdid.wtf U | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 58.97 |
| [0617e5c35](https://github.com/AFK-surf/monoid/commit/0617e5c3517452ada225160a43ee2e7ed7beca26) feat(station): post chat notice when an account st | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 59.43 |
| [d536ee5d0](https://github.com/AFK-surf/monoid/commit/d536ee5d02ecf50c56bc60c39e79b8e6f219ca10) feat(mbui,ui): redesign Medium/Large viewer top ba | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 58.97 |
| [77675ed38](https://github.com/AFK-surf/monoid/commit/77675ed38adc966ad633a77d8aa8cf3c69218dcc) fix(station,pion-station): match client overview/h | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 58.75 |
| [6348c4b79](https://github.com/AFK-surf/monoid/commit/6348c4b790613b048b039db48f63226aad842a8c) feat(core,mbui,station): drop Report and offer Con | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 58.92 |
| [d9ecc53e7](https://github.com/AFK-surf/monoid/commit/d9ecc53e7b8553d3c7c1e986d23bb17dedac730f) ci(station): weight 4-worker lock/rules tests by c | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 58.98 |
| [75a477a22](https://github.com/AFK-surf/monoid/commit/75a477a220da648769bcf98d60c3ec334e54fb58) fix(ui): let wide Markdown tables scroll to align  | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 59.08 |
| [ec301a157](https://github.com/AFK-surf/monoid/commit/ec301a1572f0d5ae63186e6513acffa82803ab2b) fix(ui): release dropped MBFrame outside present_m | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 58.75 |
| [40ac9e84d](https://github.com/AFK-surf/monoid/commit/40ac9e84da6d981aa80e892ba0d9918b887c3aa0) feat(station-pion): complete Comma protocol, cross | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 58.75 |
| [1c39e461d](https://github.com/AFK-surf/monoid/commit/1c39e461d8e0f4d1ad6226164bfd52ff1272f0f4) fix(pion-station): send conn.close instead of endp | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 58.82 |
| [2647defc2](https://github.com/AFK-surf/monoid/commit/2647defc2ad2560f7fef193708d816cec5aead3e) fix(station): align Pion side E2E tests with post- | 0.6 | 0.79 | 3.06 | 4.09 | 7.62 | 2.26 | 6.39 | 58.62 |
| [cb8740007](https://github.com/AFK-surf/monoid/commit/cb8740007e6ee644678634f36edaf8d1955d9a93) feat(mbui,ui): move wide update prompt above botto | 0.6 | 0.79 | 3.06 | 4.09 | 7.61 | 2.25 | 6.37 | 58.74 |
| [6d73758cf](https://github.com/AFK-surf/monoid/commit/6d73758cf60a17b1356bd2e0e3664f07f43b3a50) feat(pion-station): wire outbound dirsync/back, /p | 0.6 | 0.79 | 3.06 | 4.09 | 7.61 | 2.25 | 6.37 | 58.95 |
| [df34cd926](https://github.com/AFK-surf/monoid/commit/df34cd92696cde683f14a690183003dd6c6d4471) fix(station,core): use subscription overage credit | 0.6 | 0.79 | 3.06 | 4.09 | 7.61 | 2.25 | 6.37 | 58.67 |
| [5dc35971c](https://github.com/AFK-surf/monoid/commit/5dc35971c61f6dba332d755f1dda79e128f1192c) fix(mbui): remove opaque band scrim and badge halo | 0.6 | 0.79 | 3.06 | 4.09 | 7.61 | 2.25 | 6.37 | 58.9 |
| [591763268](https://github.com/AFK-surf/monoid/commit/591763268eb444e50e178c900a5790d7d06f8462) feat(pion-station): wire replica backup runner and | 0.6 | 0.79 | 3.06 | 4.08 | 7.61 | 2.25 | 6.37 | 58.79 |
| [d42211e9a](https://github.com/AFK-surf/monoid/commit/d42211e9a85ff0148dde83f7b02ba1d9e8e2cf3c) fix(mbui,ui): remove sidebar-switch animations exc | 0.6 | 0.79 | 3.06 | 4.09 | 7.61 | 2.25 | 6.37 | 58.8 |
| [7c47fb337](https://github.com/AFK-surf/monoid/commit/7c47fb337e4f63b8650b1d33dff72ee6c9763abc) feat(station-pion): implement cursor, copilot, dsh | 0.6 | 0.79 | 3.06 | 4.08 | 7.61 | 2.25 | 6.37 | 58.8 |
| [fd4392340](https://github.com/AFK-surf/monoid/commit/fd4392340faed6588dddbad73b737eb352b840b9) feat(pion/station): cross-station & for=me session | 0.6 | 0.79 | 3.06 | 4.08 | 7.61 | 2.25 | 6.37 | 58.8 |
| [03066ed43](https://github.com/AFK-surf/monoid/commit/03066ed43b2a727d69da279d3e3073f7ba72a71c) feat(pion-station): add active cross-station memor | 0.6 | 0.79 | 3.06 | 4.08 | 7.61 | 2.25 | 6.37 | 58.92 |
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
