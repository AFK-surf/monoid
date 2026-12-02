# mbui's sizes and idle memory (MB), each main commit that built them

Written by .github/workflows/mbui-size.yml; every line in mbui-size.jsonl (bytes).

## Full app (`apps/mbui`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle | Android idle PSS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [65c00f8e1](https://github.com/AFK-surf/monoid/commit/65c00f8e194d29f09747986995402de90b69543d) feat(pion): pin pion@1cc3770752 + invar@22dd1d0310 | 3.06 | 4.19 | 17.83 | 40.48 | 63.14 | 35.59 | 72.39 | 123.7 | 139.37 |
| [bf726c40d](https://github.com/AFK-surf/monoid/commit/bf726c40d6f0a64220d54b2aefb8e7259e838b3d) fix(core-ts): preserve live QUIC across freeze idl | 3.06 | 4.19 | 17.83 | 40.48 | 63.14 | 35.59 | 72.39 | 123.67 | 128.51 |
| [47658df7f](https://github.com/AFK-surf/monoid/commit/47658df7fa08f51216435038ce8c4d0ee71de422) perf(ui): optimize ride scanning, clip reads, rest | 3.06 | 4.19 | 17.83 | 40.48 | 63.14 | 35.59 | 72.39 | 123.67 | 128.51 |
| [a7d9fffbd](https://github.com/AFK-surf/monoid/commit/a7d9fffbd203064f80dab3f2bf80a90f6ec1b278) fix(mbui): pass -W to adb am start in Android idle | 3.06 | 4.19 | 17.83 | 40.48 | 63.14 | 35.59 | 72.39 | 123.67 | 128.51 |
| [4a6f98cc0](https://github.com/AFK-surf/monoid/commit/4a6f98cc01316cad62f6ead2db8b438cb57a63f0) feat(mbui): add Update all button to station updat | 3.06 | 4.19 | 17.83 | 40.48 | 63.14 | 35.59 | 72.39 | 123.67 | 128.51 |
| [4ec93674e](https://github.com/AFK-surf/monoid/commit/4ec93674e3e096e3ad8aff2c3bdd59113838fdfe) fix(station): refuse incoming remote tasks and upl | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.82 | 134.56 |
| [7f55afcfd](https://github.com/AFK-surf/monoid/commit/7f55afcfdb090c2a64701ec4c77889cba5c10f01) fix(core,mbui): allow staging and sending files wh | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.91 | 143.38 |
| [3b4c90230](https://github.com/AFK-surf/monoid/commit/3b4c90230484c93c41bdbf61c312626643908453) fix(station): stop flipping an agy chat onto a dea | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.91 | 143.38 |
| [b30f19710](https://github.com/AFK-surf/monoid/commit/b30f197100f5d231b4767e8925f669f0a7885406) feat(pion): STILLFAIL_UI=pion Android APK, link fl | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.91 | 143.38 |
| [6e2520033](https://github.com/AFK-surf/monoid/commit/6e252003351dd9a4c3e7b7002308ba82c816b684) feat(pion/station-host): connects live channels, d | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.91 | 143.38 |
| [514f590f7](https://github.com/AFK-surf/monoid/commit/514f590f715fe492deea1158cd2eb98491dc31a5) fix(ui/android): break Minikin sticky punctuation  | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.91 | 143.38 |
| [d661c74be](https://github.com/AFK-surf/monoid/commit/d661c74bec5d3d879c2aceed9da4548410097743) fix(station): refuse incoming replica copies while | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.91 | 143.38 |
| [9d8d20918](https://github.com/AFK-surf/monoid/commit/9d8d20918a336dff93a0522766358dbee8ef95c4) fix(station): make the free-room floor a reminder  | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.67 | 143.38 |
| [63238546b](https://github.com/AFK-surf/monoid/commit/63238546b9c8fd78ce0208a9a5fac0110d8e1c67) feat(lock): add bounded per-root backoff retry for | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.67 | 143.38 |
| [21a5e89b1](https://github.com/AFK-surf/monoid/commit/21a5e89b1456350bdfdfd58e8d2f9e6520586c75) feat(pion/client-core): shape station reads, add c | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.67 | 143.38 |
| [6d21aa593](https://github.com/AFK-surf/monoid/commit/6d21aa593819347b36fa03d54658d16b5700aeef) feat(pion): opt-in STILLFAIL_UI=pion packaging on  | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.67 | 143.38 |
| [c06f709fb](https://github.com/AFK-surf/monoid/commit/c06f709fbdbe63d6ce45cb8d7132d0af2760114d) feat(pion/client-core): run the core's tests in CI | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.67 | 143.38 |
| [2addd499f](https://github.com/AFK-surf/monoid/commit/2addd499ff137811410a217a17a88cf038de9697) fix(station): bound handover shutdown within launc | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.67 | 143.38 |
| [a03308690](https://github.com/AFK-surf/monoid/commit/a03308690068512248d03ba8a78d06bdee7997af) feat(pion): port Windows/Android host_tell reports | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.67 | 143.38 |
| [4d9743bc7](https://github.com/AFK-surf/monoid/commit/4d9743bc759f66265de002f4debb21a1a6bd1ede) chore(station): delete the MoonBit reader and stat | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.67 | 143.38 |
| [5d1cc38e6](https://github.com/AFK-surf/monoid/commit/5d1cc38e631ef3ded91dcad070c926d77ebde6cb) feat(pion/client-core): read this device's keys th | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.49 | 127.82 |
| [e4b840a73](https://github.com/AFK-surf/monoid/commit/e4b840a738f8a8caae6b255dbb650e1ffa5f4983) feat(pion): pin pion@c7e6f256f9 + invar@284a4f372b | 3.06 | 4.19 | 17.83 | 40.47 | 63.13 | 35.59 | 72.39 | 123.7 | 128.92 |
| [db14f31b9](https://github.com/AFK-surf/monoid/commit/db14f31b9b9e3cbfd684ceb5ea39bce339369500) fix(pion,i18n): match TS for pending role text, ca | 3.06 | 4.19 | 17.82 | 40.47 | 63.13 | 35.57 | 72.37 | 123.72 | 132.18 |
| [6f0275442](https://github.com/AFK-surf/monoid/commit/6f02754429f5cc82bcaf96f14c3cb9546b147f5b) verify(protocol): model signed station reset recei | 3.06 | 4.19 | 17.82 | 40.47 | 63.13 | 35.57 | 72.37 | 123.72 | 132.18 |
| [cb230320b](https://github.com/AFK-surf/monoid/commit/cb230320b22e14878d907cebd9f7cca6a1e8b8d7) fix(core,mbui): name the sign-in provider and step | 3.06 | 4.19 | 17.82 | 40.47 | 63.13 | 35.57 | 72.37 | 123.72 | 132.18 |
| [79ac0f3c6](https://github.com/AFK-surf/monoid/commit/79ac0f3c6617422e1a2ec3c561c17e30f7a7b271) feat(pion/client-core): send cloud ops and station | 3.06 | 4.19 | 17.82 | 40.47 | 63.13 | 35.57 | 72.37 | 123.72 | 132.18 |
| [c9053bb00](https://github.com/AFK-surf/monoid/commit/c9053bb000ae73528b583f5403d05ccbfd607b91) feat(station-host): add macOS arm64 link manifests | 3.06 | 4.19 | 17.82 | 40.47 | 63.13 | 35.57 | 72.37 | 123.72 | 132.18 |
| [42936c696](https://github.com/AFK-surf/monoid/commit/42936c6961975175a9ac2086e7f73b26f6ab8216) perf(ui): Perf-88 damage step-skip, exact-range sl | 3.06 | 4.19 | 17.82 | 40.47 | 63.13 | 35.57 | 72.37 | 123.72 | 132.18 |
| [665a40f90](https://github.com/AFK-surf/monoid/commit/665a40f90a87c20ca2873368de6d3c4a66810321) feat(pion/app): pin invar@260281ec65, drop compat  | 3.06 | 4.19 | 17.81 | 40.46 | 63.12 | 35.57 | 72.37 | 123.68 | 132.47 |
| [2513f913e](https://github.com/AFK-surf/monoid/commit/2513f913e4bdbd90c85161eec5aa4916d4a98231) feat(station-host): serve members' event streams a | 3.06 | 4.19 | 17.81 | 40.46 | 63.12 | 35.57 | 72.37 | 123.68 | 132.47 |
| [bf7eb72b6](https://github.com/AFK-surf/monoid/commit/bf7eb72b625df787d7168f6322544d5219867812) refactor(pion/client-core): split ClientCore by do | 3.06 | 4.19 | 17.81 | 40.46 | 63.12 | 35.57 | 72.37 | 123.68 | 132.47 |
| [46e3f3c05](https://github.com/AFK-surf/monoid/commit/46e3f3c0527e20c5799c8e6e019a5d77aa1d1269) refactor(pion/client-core): split core_runtime int | 3.06 | 4.19 | 17.81 | 40.46 | 63.12 | 35.57 | 72.37 | 123.68 | 132.47 |
| [bc88eb7e9](https://github.com/AFK-surf/monoid/commit/bc88eb7e96de73fd61eb95a277e44497f4cc83c0) fix(ci): guard Windows preview Post Run cache save | 3.06 | 4.19 | 17.81 | 40.46 | 63.12 | 35.57 | 72.37 | 123.68 | 132.47 |
| [3b36e2af8](https://github.com/AFK-surf/monoid/commit/3b36e2af876caa6b66c427d901b2d1aaf0c6642d) feat(station-host): add local admin/upkeep/jobs/pa | 3.06 | 4.19 | 17.81 | 40.46 | 63.12 | 35.57 | 72.37 | 123.68 | 132.47 |
| [c5f5c55f4](https://github.com/AFK-surf/monoid/commit/c5f5c55f4760a483c9f1574d544fe8129231f707) feat(pion/client-core): answer secure.* with the K | 3.06 | 4.19 | 17.81 | 40.46 | 63.12 | 35.57 | 72.37 | 123.68 | 132.47 |
| [f1a93e1ff](https://github.com/AFK-surf/monoid/commit/f1a93e1fff87a33af08cdcf473b27b543c6daf7a) feat(i18n,station,core,pion): add card option IDs  | 3.06 | 4.19 | 17.81 | 40.46 | 63.12 | 35.57 | 72.37 | 123.68 | 132.47 |
| [a5f34d8e5](https://github.com/AFK-surf/monoid/commit/a5f34d8e56929409f58110f8cb3f4719d058e49e) feat(station): sync personal locks over cloud pres | 3.06 | 4.19 | 17.81 | 40.46 | 63.12 | 35.57 | 72.37 | 123.59 | 139.07 |
| [17f646401](https://github.com/AFK-surf/monoid/commit/17f64640191f2158d2f6c1e0e8eadf9d7e342eda) test(station): eliminate startup sweep_hourly race | 3.06 | 4.19 | 17.81 | 40.46 | 63.12 | 35.57 | 72.37 | 123.59 | 139.07 |
| [57def8ffe](https://github.com/AFK-surf/monoid/commit/57def8ffe361e337dcf82cc4ffda2286fffd36b8) feat(pion): pin invar@a0e686d4ef and pion@865e6352 | 3.06 | 4.19 | 17.81 | 40.46 | 63.12 | 35.57 | 72.37 | 123.59 | 139.07 |
| [267be9c80](https://github.com/AFK-surf/monoid/commit/267be9c80ef836713cad00bf9d05ac37a8325ece) feat(pion/app): build, symbol-check and link still | 3.06 | 4.19 | 17.81 | 40.46 | 63.12 | 35.57 | 72.37 | 123.59 | 139.07 |

## Minimal framework baseline (`libs/ui` `demo`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [65c00f8e1](https://github.com/AFK-surf/monoid/commit/65c00f8e194d29f09747986995402de90b69543d) feat(pion): pin pion@1cc3770752 + invar@22dd1d0310 | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.11 |
| [bf726c40d](https://github.com/AFK-surf/monoid/commit/bf726c40d6f0a64220d54b2aefb8e7259e838b3d) fix(core-ts): preserve live QUIC across freeze idl | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59 |
| [47658df7f](https://github.com/AFK-surf/monoid/commit/47658df7fa08f51216435038ce8c4d0ee71de422) perf(ui): optimize ride scanning, clip reads, rest | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.18 |
| [a7d9fffbd](https://github.com/AFK-surf/monoid/commit/a7d9fffbd203064f80dab3f2bf80a90f6ec1b278) fix(mbui): pass -W to adb am start in Android idle | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 58.97 |
| [4a6f98cc0](https://github.com/AFK-surf/monoid/commit/4a6f98cc01316cad62f6ead2db8b438cb57a63f0) feat(mbui): add Update all button to station updat | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.18 |
| [4ec93674e](https://github.com/AFK-surf/monoid/commit/4ec93674e3e096e3ad8aff2c3bdd59113838fdfe) fix(station): refuse incoming remote tasks and upl | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.34 |
| [7f55afcfd](https://github.com/AFK-surf/monoid/commit/7f55afcfdb090c2a64701ec4c77889cba5c10f01) fix(core,mbui): allow staging and sending files wh | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 58.98 |
| [3b4c90230](https://github.com/AFK-surf/monoid/commit/3b4c90230484c93c41bdbf61c312626643908453) fix(station): stop flipping an agy chat onto a dea | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.84 |
| [b30f19710](https://github.com/AFK-surf/monoid/commit/b30f197100f5d231b4767e8925f669f0a7885406) feat(pion): STILLFAIL_UI=pion Android APK, link fl | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.84 |
| [6e2520033](https://github.com/AFK-surf/monoid/commit/6e252003351dd9a4c3e7b7002308ba82c816b684) feat(pion/station-host): connects live channels, d | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.11 |
| [514f590f7](https://github.com/AFK-surf/monoid/commit/514f590f715fe492deea1158cd2eb98491dc31a5) fix(ui/android): break Minikin sticky punctuation  | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 58.93 |
| [d661c74be](https://github.com/AFK-surf/monoid/commit/d661c74bec5d3d879c2aceed9da4548410097743) fix(station): refuse incoming replica copies while | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.18 |
| [9d8d20918](https://github.com/AFK-surf/monoid/commit/9d8d20918a336dff93a0522766358dbee8ef95c4) fix(station): make the free-room floor a reminder  | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.1 |
| [63238546b](https://github.com/AFK-surf/monoid/commit/63238546b9c8fd78ce0208a9a5fac0110d8e1c67) feat(lock): add bounded per-root backoff retry for | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.11 |
| [21a5e89b1](https://github.com/AFK-surf/monoid/commit/21a5e89b1456350bdfdfd58e8d2f9e6520586c75) feat(pion/client-core): shape station reads, add c | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.03 |
| [6d21aa593](https://github.com/AFK-surf/monoid/commit/6d21aa593819347b36fa03d54658d16b5700aeef) feat(pion): opt-in STILLFAIL_UI=pion packaging on  | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.03 |
| [c06f709fb](https://github.com/AFK-surf/monoid/commit/c06f709fbdbe63d6ce45cb8d7132d0af2760114d) feat(pion/client-core): run the core's tests in CI | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 58.93 |
| [2addd499f](https://github.com/AFK-surf/monoid/commit/2addd499ff137811410a217a17a88cf038de9697) fix(station): bound handover shutdown within launc | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 58.84 |
| [a03308690](https://github.com/AFK-surf/monoid/commit/a03308690068512248d03ba8a78d06bdee7997af) feat(pion): port Windows/Android host_tell reports | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 58.89 |
| [4d9743bc7](https://github.com/AFK-surf/monoid/commit/4d9743bc759f66265de002f4debb21a1a6bd1ede) chore(station): delete the MoonBit reader and stat | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 58.95 |
| [5d1cc38e6](https://github.com/AFK-surf/monoid/commit/5d1cc38e631ef3ded91dcad070c926d77ebde6cb) feat(pion/client-core): read this device's keys th | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 58.93 |
| [e4b840a73](https://github.com/AFK-surf/monoid/commit/e4b840a738f8a8caae6b255dbb650e1ffa5f4983) feat(pion): pin pion@c7e6f256f9 + invar@284a4f372b | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.13 |
| [db14f31b9](https://github.com/AFK-surf/monoid/commit/db14f31b9b9e3cbfd684ceb5ea39bce339369500) fix(pion,i18n): match TS for pending role text, ca | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.64 |
| [6f0275442](https://github.com/AFK-surf/monoid/commit/6f02754429f5cc82bcaf96f14c3cb9546b147f5b) verify(protocol): model signed station reset recei | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.15 |
| [cb230320b](https://github.com/AFK-surf/monoid/commit/cb230320b22e14878d907cebd9f7cca6a1e8b8d7) fix(core,mbui): name the sign-in provider and step | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 58.92 |
| [79ac0f3c6](https://github.com/AFK-surf/monoid/commit/79ac0f3c6617422e1a2ec3c561c17e30f7a7b271) feat(pion/client-core): send cloud ops and station | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.03 |
| [c9053bb00](https://github.com/AFK-surf/monoid/commit/c9053bb000ae73528b583f5403d05ccbfd607b91) feat(station-host): add macOS arm64 link manifests | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.15 |
| [42936c696](https://github.com/AFK-surf/monoid/commit/42936c6961975175a9ac2086e7f73b26f6ab8216) perf(ui): Perf-88 damage step-skip, exact-range sl | 0.62 | 0.81 | 3.13 | 4.15 | 7.73 | 2.32 | 6.49 | 59.11 |
| [665a40f90](https://github.com/AFK-surf/monoid/commit/665a40f90a87c20ca2873368de6d3c4a66810321) feat(pion/app): pin invar@260281ec65, drop compat  | 0.62 | 0.81 | 3.12 | 4.15 | 7.72 | 2.31 | 6.49 | 59.1 |
| [2513f913e](https://github.com/AFK-surf/monoid/commit/2513f913e4bdbd90c85161eec5aa4916d4a98231) feat(station-host): serve members' event streams a | 0.62 | 0.81 | 3.12 | 4.15 | 7.72 | 2.31 | 6.49 | 59.02 |
| [bf7eb72b6](https://github.com/AFK-surf/monoid/commit/bf7eb72b625df787d7168f6322544d5219867812) refactor(pion/client-core): split ClientCore by do | 0.62 | 0.81 | 3.12 | 4.15 | 7.72 | 2.31 | 6.49 | 59.13 |
| [46e3f3c05](https://github.com/AFK-surf/monoid/commit/46e3f3c0527e20c5799c8e6e019a5d77aa1d1269) refactor(pion/client-core): split core_runtime int | 0.62 | 0.81 | 3.12 | 4.15 | 7.72 | 2.31 | 6.49 | 59.16 |
| [bc88eb7e9](https://github.com/AFK-surf/monoid/commit/bc88eb7e96de73fd61eb95a277e44497f4cc83c0) fix(ci): guard Windows preview Post Run cache save | 0.62 | 0.81 | 3.12 | 4.15 | 7.72 | 2.31 | 6.49 | 59.84 |
| [3b36e2af8](https://github.com/AFK-surf/monoid/commit/3b36e2af876caa6b66c427d901b2d1aaf0c6642d) feat(station-host): add local admin/upkeep/jobs/pa | 0.62 | 0.81 | 3.12 | 4.15 | 7.72 | 2.31 | 6.49 | 59.13 |
| [c5f5c55f4](https://github.com/AFK-surf/monoid/commit/c5f5c55f4760a483c9f1574d544fe8129231f707) feat(pion/client-core): answer secure.* with the K | 0.62 | 0.81 | 3.12 | 4.15 | 7.72 | 2.31 | 6.49 | 59.33 |
| [f1a93e1ff](https://github.com/AFK-surf/monoid/commit/f1a93e1fff87a33af08cdcf473b27b543c6daf7a) feat(i18n,station,core,pion): add card option IDs  | 0.62 | 0.81 | 3.12 | 4.15 | 7.72 | 2.31 | 6.49 | 59.13 |
| [a5f34d8e5](https://github.com/AFK-surf/monoid/commit/a5f34d8e56929409f58110f8cb3f4719d058e49e) feat(station): sync personal locks over cloud pres | 0.62 | 0.81 | 3.12 | 4.15 | 7.72 | 2.31 | 6.49 | 59.15 |
| [17f646401](https://github.com/AFK-surf/monoid/commit/17f64640191f2158d2f6c1e0e8eadf9d7e342eda) test(station): eliminate startup sweep_hourly race | 0.62 | 0.81 | 3.12 | 4.15 | 7.72 | 2.31 | 6.49 | 59.15 |
| [57def8ffe](https://github.com/AFK-surf/monoid/commit/57def8ffe361e337dcf82cc4ffda2286fffd36b8) feat(pion): pin invar@a0e686d4ef and pion@865e6352 | 0.62 | 0.81 | 3.12 | 4.15 | 7.72 | 2.31 | 6.49 | 59.13 |
| [267be9c80](https://github.com/AFK-surf/monoid/commit/267be9c80ef836713cad00bf9d05ac37a8325ece) feat(pion/app): build, symbol-check and link still | 0.62 | 0.81 | 3.12 | 4.15 | 7.72 | 2.31 | 6.49 | 59.29 |
