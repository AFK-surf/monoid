# mbui's sizes and idle memory (MB), each main commit that built them

Written by .github/workflows/mbui-size.yml; every line in mbui-size.jsonl (bytes).

## Full app (`apps/mbui`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle | Android idle PSS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [320a225e0](https://github.com/AFK-surf/monoid/commit/320a225e09a6f7aa4573dcd2f2fdc9b80dddd8ef) feat(accounts): allow disabling owned non-machine  | 3.03 | 4.15 | 17.66 | 40.12 | 62.76 | 35.24 | 71.99 | 121.54 | 138.93 |
| [654018979](https://github.com/AFK-surf/monoid/commit/6540189796e4d08ea2a476a6be1d4ec4af7863df) refactor(station-pion): slim station_whole (-12.4k | 3.03 | 4.15 | 17.66 | 40.12 | 62.76 | 35.24 | 71.99 | 121.54 | 138.93 |
| [2de48934a](https://github.com/AFK-surf/monoid/commit/2de48934a05369b46e81b0ec9296b2159c9b1070) refactor(pion/station): slim core packages (-8.5k  | 3.03 | 4.15 | 17.66 | 40.12 | 62.76 | 35.24 | 71.99 | 121.54 | 138.93 |
| [cebda566b](https://github.com/AFK-surf/monoid/commit/cebda566b8cd15cc4786352c03f325fa41f65476) fix(launcher): use unbiased uptime clock on Window | 3.03 | 4.15 | 17.66 | 40.12 | 62.76 | 35.24 | 71.99 | 121.54 | 138.93 |
| [ef70a1a96](https://github.com/AFK-surf/monoid/commit/ef70a1a9653605284f90b743eeead2ab0cb60b4d) refactor(pion-station): Stage 1 collapse --session | 3.03 | 4.15 | 17.66 | 40.12 | 62.76 | 35.24 | 71.99 | 121.54 | 138.93 |
| [cefd2a7d6](https://github.com/AFK-surf/monoid/commit/cefd2a7d6d8a1fc0233b3758f30f9e857fd9a553) ci: split shared Pion git cache, deduplicate Zig c | 3.03 | 4.15 | 17.66 | 40.12 | 62.76 | 35.24 | 71.99 | 121.54 | 138.93 |
| [d34c45a2a](https://github.com/AFK-surf/monoid/commit/d34c45a2ac3f61924f79ae8f4725025151a88ece) refactor(station-pion): prune dead code and adopt  | 3.03 | 4.15 | 17.66 | 40.12 | 62.76 | 35.24 | 71.99 | 121.54 | 138.93 |
| [cb22bfb9b](https://github.com/AFK-surf/monoid/commit/cb22bfb9bbd0f298efda9eab41d266c4314ef190) fix(station): discover detached workspace orphans  | 3.03 | 4.15 | 17.66 | 40.12 | 62.76 | 35.24 | 71.99 | 121.54 | 138.93 |
| [def4269f1](https://github.com/AFK-surf/monoid/commit/def4269f116600ad43070958fe3a2b4cbd80c0b0) feat(comma): layer Comma memory over read-only hos | 3.03 | 4.15 | 17.66 | 40.12 | 62.76 | 35.24 | 71.99 | 121.54 | 138.93 |
| [1d3a974df](https://github.com/AFK-surf/monoid/commit/1d3a974dfe1bcc2438003ad4018c4a9cd3f413ba) perf(ui): optimize view_paint stack closing, ride/ | 3.03 | 4.15 | 17.66 | 40.12 | 62.76 | 35.24 | 71.99 | 121.54 | 138.93 |
| [16ce9e435](https://github.com/AFK-surf/monoid/commit/16ce9e4353600f1c31f3c03c92d72c60f4c51a6a) refactor(station-pion): prune dead code and adopt  | 3.03 | 4.15 | 17.65 | 40.12 | 62.75 | 35.24 | 71.99 | 121.54 | 130.08 |
| [aa3bc81e4](https://github.com/AFK-surf/monoid/commit/aa3bc81e4b4ba65f2af3fff93dcbbf3650630373) refactor(pion): trim dead code in station_sessions | 3.03 | 4.15 | 17.65 | 40.12 | 62.75 | 35.24 | 71.99 | 121.54 | 130.08 |
| [2c7c1c4d0](https://github.com/AFK-surf/monoid/commit/2c7c1c4d0b220acf06dcb721a0b51b350620d950) refactor(pion-station): drop prod selftests, in-me | 3.03 | 4.15 | 17.65 | 40.12 | 62.75 | 35.24 | 71.99 | 121.54 | 130.08 |
| [b289ed131](https://github.com/AFK-surf/monoid/commit/b289ed1313eadf616df2d77f5caf561ac7e5c33f) chore(station-pion): add the size ratchet and stat | 3.03 | 4.15 | 17.65 | 40.12 | 62.75 | 35.24 | 71.99 | 121.54 | 130.08 |
| [2153b35c3](https://github.com/AFK-surf/monoid/commit/2153b35c3147f0f80012d5b752245cba5af0bec7) feat(pion-app): Wave 4B upgrade invar@ba17b288 + p | 3.03 | 4.15 | 17.65 | 40.12 | 62.75 | 35.24 | 71.99 | 121.54 | 130.08 |
| [dc383588d](https://github.com/AFK-surf/monoid/commit/dc383588d28e955c47124d90f863f41db353436c) fix(station-pion): close Wave A-1 rig auth, sessio | 3.03 | 4.15 | 17.65 | 40.12 | 62.75 | 35.24 | 71.99 | 121.85 | 132.92 |
| [8b6164c02](https://github.com/AFK-surf/monoid/commit/8b6164c02aa1f13356e4d59cfcdf05ef1fe074cb) perf(ci): speed up desktop-build and desktop-win c | 3.03 | 4.15 | 17.65 | 40.12 | 62.75 | 35.24 | 71.99 | 121.85 | 132.92 |
| [df37bc133](https://github.com/AFK-surf/monoid/commit/df37bc1338f90acbb4a94931397dee58806df4f7) perf(ui): reuse flex nodes, hoist immutable defaul | 3.03 | 4.15 | 17.65 | 40.12 | 62.75 | 35.24 | 71.99 | 121.49 | 135.86 |
| [ee0437228](https://github.com/AFK-surf/monoid/commit/ee043722818f4459559e1117c5ca1073da524e1b) feat(station,pion,core,mbui): support local Antigr | 3.03 | 4.15 | 17.65 | 40.12 | 62.75 | 35.24 | 71.99 | 121.49 | 142.61 |
| [af1e8190b](https://github.com/AFK-surf/monoid/commit/af1e8190b56b8626a5a01f4d0896ee47a0efcbe7) fix(move): show chat migration failures with toast | 3.03 | 4.15 | 17.65 | 40.11 | 62.75 | 35.23 | 71.96 | 121.65 | 139.34 |
| [9fbf5248b](https://github.com/AFK-surf/monoid/commit/9fbf5248b6cccc02cf3fb099d65c036ecde8a728) fix(station,launcher,rescue,cloud): harden Windows | 3.03 | 4.14 | 17.64 | 40.1 | 62.71 | 35.23 | 71.96 | 121.65 | 142.95 |
| [334d5cd75](https://github.com/AFK-surf/monoid/commit/334d5cd75b5107d2981f8e04f098cd5897436c27) fix(station): never let a person's lock kept go fo | 3.03 | 4.14 | 17.64 | 40.1 | 62.71 | 35.23 | 71.96 | 121.65 | 142.95 |
| [2f0027356](https://github.com/AFK-surf/monoid/commit/2f0027356734b21f6ba7885b7b299ec83131269b) fix(station): wire all 11 runtimes hosting, handsh | 3.03 | 4.14 | 17.64 | 40.09 | 62.71 | 35.22 | 71.96 | 121.85 | 141.66 |
| [a45168c21](https://github.com/AFK-surf/monoid/commit/a45168c2187d52c8438e763d50cac4b61ae9136e) fix(core): never take a station that was not asked | 3.03 | 4.14 | 17.64 | 40.09 | 62.71 | 35.22 | 71.96 | 121.85 | 141.66 |
| [cae76438e](https://github.com/AFK-surf/monoid/commit/cae76438efe36e5b6454e6048f81e02ec5b9a94c) fix(station): let a Kiro sign-in choose Google, Gi | 3.03 | 4.14 | 17.64 | 40.09 | 62.71 | 35.22 | 71.96 | 121.83 | 136.2 |
| [9000453b4](https://github.com/AFK-surf/monoid/commit/9000453b420eb860dc13b2b9c6268eab97ddabb0) fix(pion-station): enforce fail-closed RigAdds vou | 3.03 | 4.14 | 17.64 | 40.09 | 62.7 | 35.21 | 71.96 | 121.64 | 126.47 |
| [2bfa81686](https://github.com/AFK-surf/monoid/commit/2bfa8168671c1e48da4d0c9856bc7a9dff87afec) ci(mbui): speed up mbui-ci macos job below 5-minut | 3.03 | 4.14 | 17.64 | 40.09 | 62.7 | 35.21 | 71.96 | 121.64 | 126.47 |
| [3dce3926e](https://github.com/AFK-surf/monoid/commit/3dce3926e57b6f61cf3c25f3e0ec4d640ef2ab01) fix(station): isolate tailRead line and coalesce i | 3.03 | 4.14 | 17.64 | 40.09 | 62.7 | 35.21 | 71.96 | 121.54 | 126.47 |
| [ac9c27073](https://github.com/AFK-surf/monoid/commit/ac9c27073e8795cb4425565514f9cdbb2df9a5cd) feat(station,core,mbui,cloud): add switch-to-monoi | 3.03 | 4.14 | 17.64 | 40.09 | 62.7 | 35.21 | 71.96 | 121.54 | 126.47 |
| [3da180dca](https://github.com/AFK-surf/monoid/commit/3da180dca733155b7e11c5a57a60bc830cce58ac) fix(client): derive Bitwarden PBKDF2 keys natively | 3.02 | 4.14 | 17.62 | 40.07 | 62.67 | 35.2 | 71.92 | 121.69 | 133.42 |
| [384fbed2d](https://github.com/AFK-surf/monoid/commit/384fbed2dca3cbdea4ee3f6eb91198b20940ff32) docs(releases): renumber tonight's stable notes to | 3.02 | 4.14 | 17.62 | 40.07 | 62.67 | 35.2 | 71.92 | 121.31 | 138.7 |
| [6c6672cfa](https://github.com/AFK-surf/monoid/commit/6c6672cfa23c5a592d2433ada5c972768dfba9c6) ci(mbui): keep ui_view/ui_motion/ui_headless at -O | 3.02 | 4.14 | 17.62 | 40.07 | 62.67 | 35.2 | 71.92 | 121.31 | 138.7 |
| [83703252f](https://github.com/AFK-surf/monoid/commit/83703252ff109e6f7f3470359333d6551e8d197c) feat(station,pion,core): add per-member Git commit | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.49 | 141.21 |
| [daaeef5e8](https://github.com/AFK-surf/monoid/commit/daaeef5e8952d6f9d3df6050d83ba5deb600b261) ci: eliminate 5m timeouts in branch natives-mac-st | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.23 | 136.34 |
| [f8daa156e](https://github.com/AFK-surf/monoid/commit/f8daa156ebc4ebc7029bf23670ec1a1d9f1085a0) fix(core): keep a pinned personal lock against one | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.23 | 136.34 |
| [bdbda8499](https://github.com/AFK-surf/monoid/commit/bdbda8499cad1fcc3a8f0235378f1f58a455f399) docs(releases): renumber tonight's stable notes to | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.23 | 136.34 |
| [f21f847cb](https://github.com/AFK-surf/monoid/commit/f21f847cb8bc715afa488235ec81134d4119a74c) fix(station): handle peer head-read timeouts, add  | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.39 | 132.23 |
| [debb7b757](https://github.com/AFK-surf/monoid/commit/debb7b757a75037f60f6fbfb67974840e535d096) fix(ui): follow the selected range in marked text  | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.57 | 131.87 |
| [d92177725](https://github.com/AFK-surf/monoid/commit/d92177725ae7b9b18386a1d74a85827c4ab25e02) perf(ui): add verified mono-ASCII fast paths and p | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.57 | 131.87 |
| [79e32ac52](https://github.com/AFK-surf/monoid/commit/79e32ac52f517f7eec0328b75acb991693392f5e) fix(station-pion): enforce single #jobs ownership  | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.57 | 131.87 |

## Minimal framework baseline (`libs/ui` `demo`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [320a225e0](https://github.com/AFK-surf/monoid/commit/320a225e09a6f7aa4573dcd2f2fdc9b80dddd8ef) feat(accounts): allow disabling owned non-machine  | 0.61 | 0.8 | 3.1 | 4.13 | 7.68 | 2.28 | 6.44 | 59.21 |
| [654018979](https://github.com/AFK-surf/monoid/commit/6540189796e4d08ea2a476a6be1d4ec4af7863df) refactor(station-pion): slim station_whole (-12.4k | 0.61 | 0.8 | 3.1 | 4.13 | 7.68 | 2.28 | 6.44 | 59.21 |
| [2de48934a](https://github.com/AFK-surf/monoid/commit/2de48934a05369b46e81b0ec9296b2159c9b1070) refactor(pion/station): slim core packages (-8.5k  | 0.61 | 0.8 | 3.1 | 4.13 | 7.68 | 2.28 | 6.44 | 59.21 |
| [cebda566b](https://github.com/AFK-surf/monoid/commit/cebda566b8cd15cc4786352c03f325fa41f65476) fix(launcher): use unbiased uptime clock on Window | 0.61 | 0.8 | 3.1 | 4.13 | 7.68 | 2.28 | 6.44 | 59.13 |
| [ef70a1a96](https://github.com/AFK-surf/monoid/commit/ef70a1a9653605284f90b743eeead2ab0cb60b4d) refactor(pion-station): Stage 1 collapse --session | 0.61 | 0.8 | 3.1 | 4.13 | 7.68 | 2.28 | 6.44 | 58.98 |
| [cefd2a7d6](https://github.com/AFK-surf/monoid/commit/cefd2a7d6d8a1fc0233b3758f30f9e857fd9a553) ci: split shared Pion git cache, deduplicate Zig c | 0.61 | 0.8 | 3.1 | 4.13 | 7.68 | 2.28 | 6.44 | 59.15 |
| [d34c45a2a](https://github.com/AFK-surf/monoid/commit/d34c45a2ac3f61924f79ae8f4725025151a88ece) refactor(station-pion): prune dead code and adopt  | 0.61 | 0.8 | 3.1 | 4.13 | 7.68 | 2.28 | 6.44 | 59.02 |
| [cb22bfb9b](https://github.com/AFK-surf/monoid/commit/cb22bfb9bbd0f298efda9eab41d266c4314ef190) fix(station): discover detached workspace orphans  | 0.61 | 0.8 | 3.1 | 4.13 | 7.68 | 2.28 | 6.44 | 58.79 |
| [def4269f1](https://github.com/AFK-surf/monoid/commit/def4269f116600ad43070958fe3a2b4cbd80c0b0) feat(comma): layer Comma memory over read-only hos | 0.61 | 0.8 | 3.1 | 4.13 | 7.68 | 2.28 | 6.44 | 58.97 |
| [1d3a974df](https://github.com/AFK-surf/monoid/commit/1d3a974dfe1bcc2438003ad4018c4a9cd3f413ba) perf(ui): optimize view_paint stack closing, ride/ | 0.61 | 0.8 | 3.1 | 4.13 | 7.68 | 2.28 | 6.44 | 59.07 |
| [16ce9e435](https://github.com/AFK-surf/monoid/commit/16ce9e4353600f1c31f3c03c92d72c60f4c51a6a) refactor(station-pion): prune dead code and adopt  | 0.61 | 0.8 | 3.09 | 4.13 | 7.67 | 2.28 | 6.44 | 58.89 |
| [aa3bc81e4](https://github.com/AFK-surf/monoid/commit/aa3bc81e4b4ba65f2af3fff93dcbbf3650630373) refactor(pion): trim dead code in station_sessions | 0.61 | 0.8 | 3.09 | 4.13 | 7.67 | 2.28 | 6.44 | 59.02 |
| [2c7c1c4d0](https://github.com/AFK-surf/monoid/commit/2c7c1c4d0b220acf06dcb721a0b51b350620d950) refactor(pion-station): drop prod selftests, in-me | 0.61 | 0.8 | 3.09 | 4.13 | 7.67 | 2.28 | 6.44 | 58.98 |
| [b289ed131](https://github.com/AFK-surf/monoid/commit/b289ed1313eadf616df2d77f5caf561ac7e5c33f) chore(station-pion): add the size ratchet and stat | 0.61 | 0.8 | 3.09 | 4.13 | 7.67 | 2.28 | 6.44 | 59.74 |
| [2153b35c3](https://github.com/AFK-surf/monoid/commit/2153b35c3147f0f80012d5b752245cba5af0bec7) feat(pion-app): Wave 4B upgrade invar@ba17b288 + p | 0.61 | 0.8 | 3.09 | 4.13 | 7.67 | 2.28 | 6.44 | 58.77 |
| [dc383588d](https://github.com/AFK-surf/monoid/commit/dc383588d28e955c47124d90f863f41db353436c) fix(station-pion): close Wave A-1 rig auth, sessio | 0.61 | 0.8 | 3.09 | 4.13 | 7.67 | 2.28 | 6.44 | 58.98 |
| [8b6164c02](https://github.com/AFK-surf/monoid/commit/8b6164c02aa1f13356e4d59cfcdf05ef1fe074cb) perf(ci): speed up desktop-build and desktop-win c | 0.61 | 0.8 | 3.09 | 4.13 | 7.67 | 2.28 | 6.44 | 58.85 |
| [df37bc133](https://github.com/AFK-surf/monoid/commit/df37bc1338f90acbb4a94931397dee58806df4f7) perf(ui): reuse flex nodes, hoist immutable defaul | 0.61 | 0.8 | 3.09 | 4.13 | 7.67 | 2.28 | 6.44 | 59.34 |
| [ee0437228](https://github.com/AFK-surf/monoid/commit/ee043722818f4459559e1117c5ca1073da524e1b) feat(station,pion,core,mbui): support local Antigr | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 59.21 |
| [af1e8190b](https://github.com/AFK-surf/monoid/commit/af1e8190b56b8626a5a01f4d0896ee47a0efcbe7) fix(move): show chat migration failures with toast | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 58.89 |
| [9fbf5248b](https://github.com/AFK-surf/monoid/commit/9fbf5248b6cccc02cf3fb099d65c036ecde8a728) fix(station,launcher,rescue,cloud): harden Windows | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 59.36 |
| [334d5cd75](https://github.com/AFK-surf/monoid/commit/334d5cd75b5107d2981f8e04f098cd5897436c27) fix(station): never let a person's lock kept go fo | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 59.21 |
| [2f0027356](https://github.com/AFK-surf/monoid/commit/2f0027356734b21f6ba7885b7b299ec83131269b) fix(station): wire all 11 runtimes hosting, handsh | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 59.07 |
| [a45168c21](https://github.com/AFK-surf/monoid/commit/a45168c2187d52c8438e763d50cac4b61ae9136e) fix(core): never take a station that was not asked | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 59.08 |
| [cae76438e](https://github.com/AFK-surf/monoid/commit/cae76438efe36e5b6454e6048f81e02ec5b9a94c) fix(station): let a Kiro sign-in choose Google, Gi | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 59 |
| [9000453b4](https://github.com/AFK-surf/monoid/commit/9000453b420eb860dc13b2b9c6268eab97ddabb0) fix(pion-station): enforce fail-closed RigAdds vou | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 59.07 |
| [2bfa81686](https://github.com/AFK-surf/monoid/commit/2bfa8168671c1e48da4d0c9856bc7a9dff87afec) ci(mbui): speed up mbui-ci macos job below 5-minut | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 58.89 |
| [3dce3926e](https://github.com/AFK-surf/monoid/commit/3dce3926e57b6f61cf3c25f3e0ec4d640ef2ab01) fix(station): isolate tailRead line and coalesce i | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 59.13 |
| [ac9c27073](https://github.com/AFK-surf/monoid/commit/ac9c27073e8795cb4425565514f9cdbb2df9a5cd) feat(station,core,mbui,cloud): add switch-to-monoi | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 58.97 |
| [3da180dca](https://github.com/AFK-surf/monoid/commit/3da180dca733155b7e11c5a57a60bc830cce58ac) fix(client): derive Bitwarden PBKDF2 keys natively | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 59.1 |
| [384fbed2d](https://github.com/AFK-surf/monoid/commit/384fbed2dca3cbdea4ee3f6eb91198b20940ff32) docs(releases): renumber tonight's stable notes to | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 58.95 |
| [6c6672cfa](https://github.com/AFK-surf/monoid/commit/6c6672cfa23c5a592d2433ada5c972768dfba9c6) ci(mbui): keep ui_view/ui_motion/ui_headless at -O | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 58.87 |
| [83703252f](https://github.com/AFK-surf/monoid/commit/83703252ff109e6f7f3470359333d6551e8d197c) feat(station,pion,core): add per-member Git commit | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 58.97 |
| [daaeef5e8](https://github.com/AFK-surf/monoid/commit/daaeef5e8952d6f9d3df6050d83ba5deb600b261) ci: eliminate 5m timeouts in branch natives-mac-st | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 59.21 |
| [f8daa156e](https://github.com/AFK-surf/monoid/commit/f8daa156ebc4ebc7029bf23670ec1a1d9f1085a0) fix(core): keep a pinned personal lock against one | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 59 |
| [bdbda8499](https://github.com/AFK-surf/monoid/commit/bdbda8499cad1fcc3a8f0235378f1f58a455f399) docs(releases): renumber tonight's stable notes to | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 58.98 |
| [f21f847cb](https://github.com/AFK-surf/monoid/commit/f21f847cb8bc715afa488235ec81134d4119a74c) fix(station): handle peer head-read timeouts, add  | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 59.07 |
| [debb7b757](https://github.com/AFK-surf/monoid/commit/debb7b757a75037f60f6fbfb67974840e535d096) fix(ui): follow the selected range in marked text  | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 58.85 |
| [d92177725](https://github.com/AFK-surf/monoid/commit/d92177725ae7b9b18386a1d74a85827c4ab25e02) perf(ui): add verified mono-ASCII fast paths and p | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 59.74 |
| [79e32ac52](https://github.com/AFK-surf/monoid/commit/79e32ac52f517f7eec0328b75acb991693392f5e) fix(station-pion): enforce single #jobs ownership  | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 59 |
