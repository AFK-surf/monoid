# mbui's sizes and idle memory (MB), each main commit that built them

Written by .github/workflows/mbui-size.yml; every line in mbui-size.jsonl (bytes).

## Full app (`apps/mbui`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle | Android idle PSS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [ac6ef1ac4](https://github.com/AFK-surf/monoid/commit/ac6ef1ac47d82d981d96ce818d5dd166a35c31a7) fix(mbui): show device approval in the receiving a | 3.05 | 4.18 | 17.75 | 40.37 | 62.98 | 35.49 | 72.24 | 119.57 | 139.46 |
| [5c0727cd9](https://github.com/AFK-surf/monoid/commit/5c0727cd97cd6f076bdfe7547a0346f841bb758c) refactor(station-host): use native Pion wakeups an | 3.05 | 4.18 | 17.75 | 40.36 | 62.97 | 35.48 | 72.22 | 123.21 | 129.99 |
| [e8a420819](https://github.com/AFK-surf/monoid/commit/e8a420819ac363648f945ba6dd0b58d591ad44c5) test(station): eliminate background use-reader SQL | 3.05 | 4.18 | 17.75 | 40.36 | 62.97 | 35.48 | 72.22 | 123.21 | 129.99 |
| [41c0b23ae](https://github.com/AFK-surf/monoid/commit/41c0b23aecf7deed4a0954f2d44ad923d2f4dc15) fix(station): project overview-patch in runtime-co | 3.05 | 4.18 | 17.75 | 40.36 | 62.97 | 35.48 | 72.22 | 123.21 | 133.64 |
| [beb724be4](https://github.com/AFK-surf/monoid/commit/beb724be48cf26e7188edf9aadce006a264c3e22) fix(station): resolve Windows commands that alread | 3.05 | 4.18 | 17.75 | 40.36 | 62.97 | 35.48 | 72.22 | 123.21 | 133.64 |
| [a46cf7ee3](https://github.com/AFK-surf/monoid/commit/a46cf7ee308c8a81824836296a17500b85f9f6b0) feat(station): add the Pion host upkeep actor (#96 | 3.04 | 4.17 | 17.74 | 40.27 | 62.94 | 35.39 | 72.21 | 122.24 | 172.46 |
| [f32816222](https://github.com/AFK-surf/monoid/commit/f328162221ece27789a77e2514756eadd6f56479) fix(pion,ci): add fail-closed --warn-upstream-drif | 3.04 | 4.17 | 17.74 | 40.27 | 62.94 | 35.39 | 72.21 | 122.24 | 172.46 |
| [253298f0c](https://github.com/AFK-surf/monoid/commit/253298f0c68906e39309eaf5723e2d2090a118c1) fix(screens): use canonical viewer lockId when mat | 3.04 | 4.17 | 17.74 | 40.27 | 62.94 | 35.39 | 72.21 | 122.24 | 172.46 |
| [e78a2a367](https://github.com/AFK-surf/monoid/commit/e78a2a367905a10c6694aea722351983082be79a) feat(client,mbui): sign in to a site from Bitwarde | 3.04 | 4.17 | 17.74 | 40.27 | 62.94 | 35.39 | 72.21 | 122.24 | 172.46 |
| [440a3a060](https://github.com/AFK-surf/monoid/commit/440a3a0608f07732931a2884526bd474fda3e162) perf(station): stream usageWorkload rows and push  | 3.04 | 4.17 | 17.74 | 40.27 | 62.94 | 35.39 | 72.21 | 122.24 | 172.46 |
| [206d6b884](https://github.com/AFK-surf/monoid/commit/206d6b8849a8f54d73202c04ed0a5ab4367269a9) docs(releases): 0.1.12319 stable notes (#9675) | 3.04 | 4.17 | 17.74 | 40.27 | 62.94 | 35.36 | 72.16 | 122.01 | 123.19 |
| [54cfe60b0](https://github.com/AFK-surf/monoid/commit/54cfe60b038ebb54b3e728824910830d8de7cbe3) ci(pion-station): decouple station-host job from M | 3.04 | 4.17 | 17.74 | 40.27 | 62.94 | 35.36 | 72.16 | 122.01 | 123.19 |
| [cfbe5f476](https://github.com/AFK-surf/monoid/commit/cfbe5f4768be2e49ef649e8ec602b8ed599a7e4f) fix(mbui): offer Edit and Clear for a set Git comm | 3.04 | 4.17 | 17.74 | 40.27 | 62.94 | 35.36 | 72.16 | 122.01 | 123.19 |
| [a9300af9e](https://github.com/AFK-surf/monoid/commit/a9300af9e169e6dd324b0fa27b0531e054653c43) fix(station): keep sessions on account when quota  | 3.04 | 4.16 | 17.72 | 40.23 | 62.88 | 35.36 | 72.16 | 122.01 | 137.84 |
| [ea74391a3](https://github.com/AFK-surf/monoid/commit/ea74391a30ff0c24b03a021b5f029f6ed8e8100a) feat(station): add a standalone Pion vault actor ( | 3.04 | 4.16 | 17.72 | 40.23 | 62.88 | 35.36 | 72.16 | 122.01 | 137.84 |
| [7ed594703](https://github.com/AFK-surf/monoid/commit/7ed594703c2de7ce8f82d847489e281b26459840) fix(core): show a leader's moved sub-chats on the  | 3.04 | 4.16 | 17.72 | 40.23 | 62.88 | 35.36 | 72.16 | 122.01 | 137.84 |
| [7c4271542](https://github.com/AFK-surf/monoid/commit/7c4271542ed1dd4470e6a1abc92c23577a6655f3) feat(pion): Wave 4C — migrate 100% of native upstr | 3.04 | 4.16 | 17.72 | 40.23 | 62.88 | 35.36 | 72.16 | 122.01 | 137.84 |
| [423c6ce9e](https://github.com/AFK-surf/monoid/commit/423c6ce9e33a99c4a4e21204d414cf7ae134aa39) fix(station): rewrite cross-OS path separators in  | 3.04 | 4.16 | 17.72 | 40.23 | 62.88 | 35.36 | 72.16 | 122.01 | 137.84 |
| [4af4db6aa](https://github.com/AFK-surf/monoid/commit/4af4db6aa3a7004aed20d785438b42deed68874b) feat(station): stream host requests and drain the  | 3.04 | 4.16 | 17.72 | 40.23 | 62.88 | 35.36 | 72.16 | 122.01 | 137.84 |
| [00039bc57](https://github.com/AFK-surf/monoid/commit/00039bc573263bcf4abf704b5c736a47565168f3) fix(mbui): render Poke replies with chat Markdown  | 3.04 | 4.16 | 17.72 | 40.23 | 62.88 | 35.36 | 72.16 | 122.01 | 137.84 |
| [0c5d33f53](https://github.com/AFK-surf/monoid/commit/0c5d33f5301f2ffb505c2d5817c7f61a7ea6474b) fix(station): restore Codex title regeneration (#9 | 3.04 | 4.16 | 17.72 | 40.23 | 62.88 | 35.36 | 72.16 | 122.01 | 137.84 |
| [1d19370ae](https://github.com/AFK-surf/monoid/commit/1d19370ae8ea2f4dbbb0f20ab864881f75f4c8b9) fix(ui): decode non-PNG images when copying to Win | 3.04 | 4.16 | 17.72 | 40.23 | 62.88 | 35.36 | 72.16 | 122.01 | 137.84 |
| [7f56b44b2](https://github.com/AFK-surf/monoid/commit/7f56b44b2af2fdd14e19cc2d202b32aed3676e19) fix(station): evict idle remote mirrors and rooms  | 3.04 | 4.16 | 17.72 | 40.23 | 62.88 | 35.36 | 72.16 | 122.26 | 140.55 |
| [2360f495d](https://github.com/AFK-surf/monoid/commit/2360f495db0e2adfc085462ed52185331f03c7fb) fix(mbui): show Fast and Ultrafast beside the chat | 3.04 | 4.16 | 17.72 | 40.23 | 62.88 | 35.36 | 72.16 | 122.36 | 136.47 |
| [379539ba3](https://github.com/AFK-surf/monoid/commit/379539ba30aec6baad476b6dbf0554306cbd92b8) feat(station): add a threaded Pion host for local  | 3.04 | 4.16 | 17.72 | 40.23 | 62.87 | 35.36 | 72.16 | 122.28 | 136.68 |
| [c28fb42a9](https://github.com/AFK-surf/monoid/commit/c28fb42a9c6efc5d232c3e27c705fc36eb17f31c) fix(web): preserve SqlError across WasmSql reset a | 3.04 | 4.16 | 17.72 | 40.23 | 62.87 | 35.36 | 72.16 | 122.28 | 136.68 |
| [d91a97470](https://github.com/AFK-surf/monoid/commit/d91a9747034807f5a26f3f26249f09810d7c376a) fix(station,i18n): replace hardcoded Chinese stati | 3.04 | 4.16 | 17.72 | 40.23 | 62.87 | 35.36 | 72.16 | 122.03 | 119.93 |
| [f7749af4c](https://github.com/AFK-surf/monoid/commit/f7749af4cd64c681e181013dda7783b80b45a153) fix(cloud): retry Cloudflare authorization server  | 3.04 | 4.16 | 17.72 | 40.21 | 62.87 | 35.34 | 72.16 | 121.91 | 133.91 |
| [0814bf002](https://github.com/AFK-surf/monoid/commit/0814bf0029c057dcb670a5328ee6f8e83560672d) fix(mbui): show APK install button only on Android | 3.04 | 4.16 | 17.72 | 40.21 | 62.87 | 35.34 | 72.16 | 121.75 | 135.03 |
| [8c61818dc](https://github.com/AFK-surf/monoid/commit/8c61818dc0df6dfc40bf929bc53d75d8a6ab32be) fix(cloud,ci): bind all dev.ts listeners before RE | 3.04 | 4.16 | 17.71 | 40.21 | 62.87 | 35.34 | 72.16 | 122.18 | 133.44 |
| [c1b5ee041](https://github.com/AFK-surf/monoid/commit/c1b5ee04158d31ab780c4a8891d2a1ed8733ba8a) perf(ui,mbui): eliminate exp/bar/ByNode allocation | 3.04 | 4.16 | 17.71 | 40.21 | 62.87 | 35.33 | 72.14 | 117.7 | 118.41 |
| [246190508](https://github.com/AFK-surf/monoid/commit/2461905084f315ab1330e11fc0865a110287f2b0) fix(mbui): release popped-out remote screens from  | 3.04 | 4.16 | 17.71 | 40.21 | 62.87 | 35.33 | 72.14 | 117.7 | 118.41 |
| [77b1e86a0](https://github.com/AFK-surf/monoid/commit/77b1e86a0db1596b5acce5c0407434c294ee1f00) fix(mbui): keep wide new-chat composer footer cont | 3.04 | 4.16 | 17.71 | 40.21 | 62.86 | 35.33 | 72.14 | 121.69 | 135.09 |
| [dab4cd606](https://github.com/AFK-surf/monoid/commit/dab4cd60600131bb06356f668503d33b4e7bfb28) fix(mbui): show the quota period on agent cards (# | 3.04 | 4.16 | 17.71 | 40.21 | 62.86 | 35.33 | 72.14 | 121.69 | 135.09 |
| [a25512226](https://github.com/AFK-surf/monoid/commit/a255122261f439ad392f78402a124f3abba43d3a) refactor(pion-station): share sweep traversal and  | 3.04 | 4.16 | 17.71 | 40.21 | 62.86 | 35.33 | 72.14 | 122.24 | 129.18 |
| [4ab05d069](https://github.com/AFK-surf/monoid/commit/4ab05d069b3d641b3a3f28771a02e1b8ae9d5ef6) fix(mbui): keep Duo sub-chats on the composer caps | 3.04 | 4.16 | 17.71 | 40.21 | 62.86 | 35.33 | 72.14 | 122.24 | 129.18 |
| [62b6f597b](https://github.com/AFK-surf/monoid/commit/62b6f597bc9b46fe87e72124a5f3584d68ab4d01) ci(pion-station): gate real-binary Linux E2E and p | 3.04 | 4.16 | 17.71 | 40.21 | 62.86 | 35.33 | 72.14 | 122.24 | 129.18 |
| [531aa7199](https://github.com/AFK-surf/monoid/commit/531aa71996ec7a5bebf25bc58a4dc4d0f7d276d0) fix(station): stream local admin events and restor | 3.04 | 4.16 | 17.71 | 40.21 | 62.86 | 35.33 | 72.14 | 122.24 | 129.18 |
| [02f7b9c25](https://github.com/AFK-surf/monoid/commit/02f7b9c25c5aa255dead5057cc28b83edb401dff) ci: replace actions/download-artifact in natives a | 3.04 | 4.16 | 17.71 | 40.21 | 62.86 | 35.33 | 72.14 | 122.24 | 129.18 |
| [1855a4a3b](https://github.com/AFK-surf/monoid/commit/1855a4a3b1e507cd9a0910e3424413a83a49cf3b) perf(station): back off idle page-letter-gc period | 3.04 | 4.16 | 17.71 | 40.21 | 62.86 | 35.33 | 72.14 | 122.24 | 129.18 |

## Minimal framework baseline (`libs/ui` `demo`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [ac6ef1ac4](https://github.com/AFK-surf/monoid/commit/ac6ef1ac47d82d981d96ce818d5dd166a35c31a7) fix(mbui): show device approval in the receiving a | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.16 |
| [5c0727cd9](https://github.com/AFK-surf/monoid/commit/5c0727cd97cd6f076bdfe7547a0346f841bb758c) refactor(station-host): use native Pion wakeups an | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.05 |
| [e8a420819](https://github.com/AFK-surf/monoid/commit/e8a420819ac363648f945ba6dd0b58d591ad44c5) test(station): eliminate background use-reader SQL | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.07 |
| [41c0b23ae](https://github.com/AFK-surf/monoid/commit/41c0b23aecf7deed4a0954f2d44ad923d2f4dc15) fix(station): project overview-patch in runtime-co | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.07 |
| [beb724be4](https://github.com/AFK-surf/monoid/commit/beb724be48cf26e7188edf9aadce006a264c3e22) fix(station): resolve Windows commands that alread | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.38 |
| [a46cf7ee3](https://github.com/AFK-surf/monoid/commit/a46cf7ee308c8a81824836296a17500b85f9f6b0) feat(station): add the Pion host upkeep actor (#96 | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.02 |
| [f32816222](https://github.com/AFK-surf/monoid/commit/f328162221ece27789a77e2514756eadd6f56479) fix(pion,ci): add fail-closed --warn-upstream-drif | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 58.49 |
| [253298f0c](https://github.com/AFK-surf/monoid/commit/253298f0c68906e39309eaf5723e2d2090a118c1) fix(screens): use canonical viewer lockId when mat | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.21 |
| [e78a2a367](https://github.com/AFK-surf/monoid/commit/e78a2a367905a10c6694aea722351983082be79a) feat(client,mbui): sign in to a site from Bitwarde | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.29 |
| [440a3a060](https://github.com/AFK-surf/monoid/commit/440a3a0608f07732931a2884526bd474fda3e162) perf(station): stream usageWorkload rows and push  | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 58.9 |
| [206d6b884](https://github.com/AFK-surf/monoid/commit/206d6b8849a8f54d73202c04ed0a5ab4367269a9) docs(releases): 0.1.12319 stable notes (#9675) | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.18 |
| [54cfe60b0](https://github.com/AFK-surf/monoid/commit/54cfe60b038ebb54b3e728824910830d8de7cbe3) ci(pion-station): decouple station-host job from M | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.02 |
| [cfbe5f476](https://github.com/AFK-surf/monoid/commit/cfbe5f4768be2e49ef649e8ec602b8ed599a7e4f) fix(mbui): offer Edit and Clear for a set Git comm | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.51 |
| [a9300af9e](https://github.com/AFK-surf/monoid/commit/a9300af9e169e6dd324b0fa27b0531e054653c43) fix(station): keep sessions on account when quota  | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 58.84 |
| [ea74391a3](https://github.com/AFK-surf/monoid/commit/ea74391a30ff0c24b03a021b5f029f6ed8e8100a) feat(station): add a standalone Pion vault actor ( | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 58.89 |
| [7ed594703](https://github.com/AFK-surf/monoid/commit/7ed594703c2de7ce8f82d847489e281b26459840) fix(core): show a leader's moved sub-chats on the  | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 58.97 |
| [7c4271542](https://github.com/AFK-surf/monoid/commit/7c4271542ed1dd4470e6a1abc92c23577a6655f3) feat(pion): Wave 4C — migrate 100% of native upstr | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.1 |
| [423c6ce9e](https://github.com/AFK-surf/monoid/commit/423c6ce9e33a99c4a4e21204d414cf7ae134aa39) fix(station): rewrite cross-OS path separators in  | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.46 |
| [4af4db6aa](https://github.com/AFK-surf/monoid/commit/4af4db6aa3a7004aed20d785438b42deed68874b) feat(station): stream host requests and drain the  | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 58.93 |
| [00039bc57](https://github.com/AFK-surf/monoid/commit/00039bc573263bcf4abf704b5c736a47565168f3) fix(mbui): render Poke replies with chat Markdown  | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.05 |
| [0c5d33f53](https://github.com/AFK-surf/monoid/commit/0c5d33f5301f2ffb505c2d5817c7f61a7ea6474b) fix(station): restore Codex title regeneration (#9 | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.08 |
| [1d19370ae](https://github.com/AFK-surf/monoid/commit/1d19370ae8ea2f4dbbb0f20ab864881f75f4c8b9) fix(ui): decode non-PNG images when copying to Win | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.03 |
| [7f56b44b2](https://github.com/AFK-surf/monoid/commit/7f56b44b2af2fdd14e19cc2d202b32aed3676e19) fix(station): evict idle remote mirrors and rooms  | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 58.97 |
| [2360f495d](https://github.com/AFK-surf/monoid/commit/2360f495db0e2adfc085462ed52185331f03c7fb) fix(mbui): show Fast and Ultrafast beside the chat | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 58.87 |
| [379539ba3](https://github.com/AFK-surf/monoid/commit/379539ba30aec6baad476b6dbf0554306cbd92b8) feat(station): add a threaded Pion host for local  | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.13 |
| [c28fb42a9](https://github.com/AFK-surf/monoid/commit/c28fb42a9c6efc5d232c3e27c705fc36eb17f31c) fix(web): preserve SqlError across WasmSql reset a | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.1 |
| [d91a97470](https://github.com/AFK-surf/monoid/commit/d91a9747034807f5a26f3f26249f09810d7c376a) fix(station,i18n): replace hardcoded Chinese stati | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.11 |
| [f7749af4c](https://github.com/AFK-surf/monoid/commit/f7749af4cd64c681e181013dda7783b80b45a153) fix(cloud): retry Cloudflare authorization server  | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.26 |
| [0814bf002](https://github.com/AFK-surf/monoid/commit/0814bf0029c057dcb670a5328ee6f8e83560672d) fix(mbui): show APK install button only on Android | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.21 |
| [8c61818dc](https://github.com/AFK-surf/monoid/commit/8c61818dc0df6dfc40bf929bc53d75d8a6ab32be) fix(cloud,ci): bind all dev.ts listeners before RE | 0.61 | 0.8 | 3.1 | 4.13 | 7.69 | 2.3 | 6.46 | 59.13 |
| [c1b5ee041](https://github.com/AFK-surf/monoid/commit/c1b5ee04158d31ab780c4a8891d2a1ed8733ba8a) perf(ui,mbui): eliminate exp/bar/ByNode allocation | 0.61 | 0.8 | 3.11 | 4.13 | 7.69 | 2.3 | 6.46 | 59.15 |
| [246190508](https://github.com/AFK-surf/monoid/commit/2461905084f315ab1330e11fc0865a110287f2b0) fix(mbui): release popped-out remote screens from  | 0.61 | 0.8 | 3.1 | 4.13 | 7.69 | 2.3 | 6.46 | 59.41 |
| [77b1e86a0](https://github.com/AFK-surf/monoid/commit/77b1e86a0db1596b5acce5c0407434c294ee1f00) fix(mbui): keep wide new-chat composer footer cont | 0.61 | 0.8 | 3.1 | 4.13 | 7.69 | 2.3 | 6.46 | 59.13 |
| [dab4cd606](https://github.com/AFK-surf/monoid/commit/dab4cd60600131bb06356f668503d33b4e7bfb28) fix(mbui): show the quota period on agent cards (# | 0.61 | 0.8 | 3.1 | 4.13 | 7.69 | 2.3 | 6.46 | 59.25 |
| [a25512226](https://github.com/AFK-surf/monoid/commit/a255122261f439ad392f78402a124f3abba43d3a) refactor(pion-station): share sweep traversal and  | 0.61 | 0.8 | 3.1 | 4.13 | 7.69 | 2.3 | 6.46 | 58.95 |
| [4ab05d069](https://github.com/AFK-surf/monoid/commit/4ab05d069b3d641b3a3f28771a02e1b8ae9d5ef6) fix(mbui): keep Duo sub-chats on the composer caps | 0.61 | 0.8 | 3.1 | 4.13 | 7.69 | 2.3 | 6.46 | 59.48 |
| [62b6f597b](https://github.com/AFK-surf/monoid/commit/62b6f597bc9b46fe87e72124a5f3584d68ab4d01) ci(pion-station): gate real-binary Linux E2E and p | 0.61 | 0.8 | 3.1 | 4.13 | 7.69 | 2.3 | 6.46 | 59.38 |
| [531aa7199](https://github.com/AFK-surf/monoid/commit/531aa71996ec7a5bebf25bc58a4dc4d0f7d276d0) fix(station): stream local admin events and restor | 0.61 | 0.8 | 3.1 | 4.13 | 7.69 | 2.3 | 6.46 | 59.11 |
| [02f7b9c25](https://github.com/AFK-surf/monoid/commit/02f7b9c25c5aa255dead5057cc28b83edb401dff) ci: replace actions/download-artifact in natives a | 0.61 | 0.8 | 3.1 | 4.13 | 7.69 | 2.3 | 6.46 | 59.31 |
| [1855a4a3b](https://github.com/AFK-surf/monoid/commit/1855a4a3b1e507cd9a0910e3424413a83a49cf3b) perf(station): back off idle page-letter-gc period | 0.61 | 0.8 | 3.1 | 4.13 | 7.69 | 2.3 | 6.46 | 59.05 |
