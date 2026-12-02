# mbui's sizes and idle memory (MB), each main commit that built them

Written by .github/workflows/mbui-size.yml; every line in mbui-size.jsonl (bytes).

## Full app (`apps/mbui`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle | Android idle PSS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [8a37d1e26](https://github.com/AFK-surf/monoid/commit/8a37d1e2638701a6a6b36d692828dec8f75b918b) chore(pion-ui): Wave 8C — pin invar@9af3cd2e52 + p | 3.08 | 4.23 | 17.99 | 31.87 |  | 35.8 | 72.64 | 124.49 | 122.86 |
| [5086983c3](https://github.com/AFK-surf/monoid/commit/5086983c30d238352eb92223561e96dafa9e8799) perf(core): cut cold-start station fan-out and kee | 3.08 | 4.23 | 17.99 | 31.82 |  | 35.8 | 72.64 | 124.03 | 125.21 |
| [d9a11c089](https://github.com/AFK-surf/monoid/commit/d9a11c089e6932ee9333f51cf8d21660fef65cc0) ci(mbui): chunk pkgs_run tests and move rate pkgs  | 3.08 | 4.23 | 17.99 | 31.82 |  | 35.8 | 72.64 | 124.03 | 125.21 |
| [138a93fde](https://github.com/AFK-surf/monoid/commit/138a93fdecb94cf5db0ed644f4a4a2b6ab6f0aa5) fix(ui): lay out a morphing sheet's page at the in | 3.08 | 4.23 | 17.99 | 31.82 |  | 35.8 | 72.64 | 124.03 | 125.21 |
| [df7982ed2](https://github.com/AFK-surf/monoid/commit/df7982ed241d776b675ddeac86bc9a5938f3c1a2) feat(pion/station-host): move a whole station, its | 3.08 | 4.22 | 17.99 | 31.82 |  | 35.8 | 72.64 | 124.26 | 124.81 |
| [0a73b4d1e](https://github.com/AFK-surf/monoid/commit/0a73b4d1eace1fdb2ad154550a8ab77e5055b359) feat(updater): add Pion auto-updater core, native  | 3.08 | 4.22 | 17.99 | 31.82 |  | 35.8 | 72.64 | 124.08 | 115.18 |
| [8b7f77194](https://github.com/AFK-surf/monoid/commit/8b7f77194a6cce88b00efc2bf04ee23d237ee473) fix(mbui): remove fixed 120pt cap on profile stati | 3.08 | 4.22 | 17.99 | 31.81 |  | 35.8 | 72.64 | 124.27 | 114.87 |
| [5dbd2dbf6](https://github.com/AFK-surf/monoid/commit/5dbd2dbf6051ef07da37b03a06c3295790f70b00) feat(pion/client-core): workspace settings, agy fi | 3.08 | 4.22 | 17.99 | 31.81 |  | 35.8 | 72.64 | 124.27 | 114.87 |
| [a4a3dbc92](https://github.com/AFK-surf/monoid/commit/a4a3dbc92171747d5429b8ba649fce78ea7180e4) feat(sync): read transcripts only while shown and  | 3.08 | 4.22 | 17.99 | 31.81 |  | 35.8 | 72.64 | 124.27 | 114.87 |
| [54c6a95dd](https://github.com/AFK-surf/monoid/commit/54c6a95dde20ac0358d861b371812d417ec1ba52) feat(pion/station-host): add Comma real-time WebSo | 3.08 | 4.22 | 17.99 | 31.81 |  | 35.79 | 72.64 | 124.24 | 118.05 |
| [c2d84e722](https://github.com/AFK-surf/monoid/commit/c2d84e72203ec6ffe3e7fb22acf2b8e09a998a42) test(pion): give the readops selftests' chat share | 3.08 | 4.22 | 17.99 | 31.81 |  | 35.79 | 72.64 | 124.24 | 118.05 |
| [7bf5072aa](https://github.com/AFK-surf/monoid/commit/7bf5072aa621de4282ba3286a9ee26ea54d1714c) fix(station): give another workspace only the one  | 3.08 | 4.22 | 17.99 | 31.81 |  | 35.79 | 72.64 | 124.24 | 118.05 |
| [d066d10ac](https://github.com/AFK-surf/monoid/commit/d066d10ac83e40d282f84aa4dea7faf52f65b706) feat(pion/client-core): show still.fail's notices  | 3.08 | 4.23 | 17.99 | 31.81 |  | 35.79 | 72.64 | 124.13 | 127.72 |
| [d406bc2a1](https://github.com/AFK-surf/monoid/commit/d406bc2a1a843ae18b660e369ca976beb2d40954) fix(ci): reuse cached .github/actions/apt in pion- | 3.08 | 4.23 | 17.99 | 31.8 |  | 35.79 | 72.64 | 124.57 | 121.9 |
| [b920fa85b](https://github.com/AFK-surf/monoid/commit/b920fa85b6d4bb3ec1789cd99ac2a67674e7fb5b) fix(vault): recover legacy grant signer on rolling | 3.08 | 4.23 | 17.99 | 31.8 |  | 35.79 | 72.64 | 124.57 | 121.9 |
| [311ebdf90](https://github.com/AFK-surf/monoid/commit/311ebdf902de4547b722bd85bec56d4450cfc4f7) perf(lock): send less lock data at each reconnect  | 3.08 | 4.22 | 17.97 | 31.79 |  | 35.75 | 72.59 | 124.09 | 118.14 |
| [3b4f6483c](https://github.com/AFK-surf/monoid/commit/3b4f6483c75c2419cbb93721ee696c9985e109f9) feat(pion/client-core): one read of a workspace's  | 3.08 | 4.22 | 17.97 | 31.79 |  | 35.75 | 72.59 | 124.09 | 118.14 |
| [6114b2719](https://github.com/AFK-surf/monoid/commit/6114b271984b564c1e334fc591edccba8cb565aa) feat(pion/client-core): answer memberships and sta | 3.08 | 4.22 | 17.97 | 31.79 |  | 35.75 | 72.59 | 124.09 | 118.14 |
| [953c9ccb0](https://github.com/AFK-surf/monoid/commit/953c9ccb0826628270e2b8227a1d0a05f9e79421) feat(workspace): add workspace-scoped Antigravity  | 3.08 | 4.22 | 17.97 | 31.79 |  | 35.75 | 72.59 | 120.73 | 119.48 |
| [5e2fa018e](https://github.com/AFK-surf/monoid/commit/5e2fa018e83cebd29b2eac3df3455c913ff91b06) feat(client,mbui): distinguish inline web service, | 3.08 | 4.22 | 17.97 | 31.79 |  | 35.75 | 72.59 | 120.73 | 119.48 |
| [f35bee683](https://github.com/AFK-surf/monoid/commit/f35bee683e1e2266e887b774756bd3962681540b) perf(ui): memoize pill_morph_eval, bound glass mer | 3.08 | 4.21 | 17.94 | 31.79 |  | 35.73 | 72.54 | 124.21 | 129.46 |
| [712eb87d6](https://github.com/AFK-surf/monoid/commit/712eb87d6ec6de3b8c2e4c81e9ccca75a8e27414) feat(pion/client-core): answer a station's presets | 3.07 | 4.21 | 17.94 | 31.79 |  | 35.71 | 72.54 | 123.96 | 113.26 |
| [851fed047](https://github.com/AFK-surf/monoid/commit/851fed047200c34c730c26a6006866cb93a0900a) fix(ci): catch slow native downloads via rolling r | 3.07 | 4.21 | 17.94 | 31.78 |  | 35.71 | 72.54 | 123.96 | 120.5 |
| [cc2bfec69](https://github.com/AFK-surf/monoid/commit/cc2bfec69435a718dc3b48dbc89c2a546cfc744c) fix(helper): count home folders as granted when AM | 3.07 | 4.21 | 17.94 | 31.78 |  | 35.71 | 72.54 | 124.13 | 120.7 |
| [07eca8a05](https://github.com/AFK-surf/monoid/commit/07eca8a0556f2b6295823cf0af553be43d9c2148) ci(stable): build the MoonBit reader for releases  | 3.07 | 4.21 | 17.94 | 31.78 |  | 35.71 | 72.54 | 124.13 | 120.7 |
| [bf9fef426](https://github.com/AFK-surf/monoid/commit/bf9fef426d6a56f7bdd5ddba8270608bf805e427) feat(pion/client-core): read station parts as they | 3.07 | 4.21 | 17.94 | 31.78 |  | 35.71 | 72.54 | 124.13 | 120.7 |
| [c99c59f72](https://github.com/AFK-surf/monoid/commit/c99c59f725f6be85c9e5b770fe0299dceb474d39) fix(station): allow multi-workspace hosts in cross | 3.07 | 4.21 | 17.94 | 31.78 |  | 35.71 | 72.54 | 124.13 | 120.7 |
| [187446717](https://github.com/AFK-surf/monoid/commit/18744671726d8f17cee5a31114c711d8541903ee) docs(releases): 0.1.12453 stable notes (#9898) | 3.07 | 4.21 | 17.94 | 31.78 |  | 35.71 | 72.54 | 124.13 | 120.7 |
| [658150882](https://github.com/AFK-surf/monoid/commit/6581508820bc00cddcd4d56dafb96fb997d67392) fix(pion/station-host): register all MoveHandle mo | 3.07 | 4.21 | 17.94 | 31.78 |  | 35.71 | 72.54 | 124.13 | 120.7 |
| [0b8825814](https://github.com/AFK-surf/monoid/commit/0b8825814f2b0817bb0eb467622d716dd38d8bb2) feat(pion/client-core): port adb grants, the refre | 3.07 | 4.21 | 17.94 | 31.78 |  | 35.71 | 72.54 | 124.13 | 120.7 |
| [afd99cc9d](https://github.com/AFK-surf/monoid/commit/afd99cc9dedc693e8917c1d979d20610d57f882b) fix(station): list Copilot models via Copilot SDK  | 3.07 | 4.21 | 17.94 | 31.78 |  | 35.71 | 72.54 | 124.13 | 120.7 |
| [83e4fc08f](https://github.com/AFK-surf/monoid/commit/83e4fc08fefcfbc0a6d03ec95284b89ae1d42985) feat(pion/station-host): lend a login with a moved | 3.07 | 4.21 | 17.94 | 31.78 |  | 35.71 | 72.54 | 124.13 | 120.7 |
| [c413d71fe](https://github.com/AFK-surf/monoid/commit/c413d71fe58ca81c8d3546eaea545530d3b66dd5) feat(pion/client-core): read a moved workspace's l | 3.07 | 4.21 | 17.94 | 31.78 |  | 35.71 | 72.54 | 124.13 | 120.7 |
| [d92c28e43](https://github.com/AFK-surf/monoid/commit/d92c28e43da50495340507f8823479ca70c72606) feat(pion): hotfix Android Beta (invar@44baa89c0d  | 3.07 | 4.21 | 17.94 | 31.78 |  | 35.71 | 72.54 | 123.86 | 124.86 |
| [5e5d82cf1](https://github.com/AFK-surf/monoid/commit/5e5d82cf19e9971b7f5f1a9a9bd9e19d2b8bbe59) fix(station): keep auto-update handovers from stop | 3.07 | 4.21 | 17.94 | 31.82 |  | 35.71 | 72.54 | 124.16 | 129.51 |
| [59ef6a918](https://github.com/AFK-surf/monoid/commit/59ef6a9187a72b36a1a4f91d543e82ae0b8b3cda) fix(usage): link legend costs, calls subtitle, and | 3.07 | 4.21 | 17.94 | 31.82 |  | 35.71 | 72.54 | 124.16 | 129.51 |
| [7bfda1963](https://github.com/AFK-surf/monoid/commit/7bfda196325cb6b0fb4956cc283471aca3d4fa87) feat(station-pion): add CMFT v2 full parity and /v | 3.07 | 4.21 | 17.94 | 31.82 |  | 35.71 | 72.52 | 124.14 | 129.41 |
| [7d55b5d07](https://github.com/AFK-surf/monoid/commit/7d55b5d07b01f7b7a22230aa94b3225156a7d497) feat(pion/client-core): port the forms, agent env, | 3.07 | 4.21 | 17.94 | 31.82 |  | 35.71 | 72.52 | 124.14 | 129.41 |
| [400a19e7f](https://github.com/AFK-surf/monoid/commit/400a19e7f1dd2e4d6deafa3879cb0d339cb6bf25) fix(station): hide Copilot models kept out of the  | 3.07 | 4.21 | 17.94 | 31.82 |  | 35.71 | 72.52 | 124.14 | 129.41 |
| [16e9861fb](https://github.com/AFK-surf/monoid/commit/16e9861fb82fea3743bfc690ed3a997100c20dee) fix(station): follow moved chats for agy cwd and l | 3.07 | 4.21 | 17.94 | 31.82 |  | 35.71 | 72.52 | 124.14 | 129.41 |

## Minimal framework baseline (`libs/ui` `demo`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [8a37d1e26](https://github.com/AFK-surf/monoid/commit/8a37d1e2638701a6a6b36d692828dec8f75b918b) chore(pion-ui): Wave 8C — pin invar@9af3cd2e52 + p | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 59.02 |
| [5086983c3](https://github.com/AFK-surf/monoid/commit/5086983c30d238352eb92223561e96dafa9e8799) perf(core): cut cold-start station fan-out and kee | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 59.1 |
| [d9a11c089](https://github.com/AFK-surf/monoid/commit/d9a11c089e6932ee9333f51cf8d21660fef65cc0) ci(mbui): chunk pkgs_run tests and move rate pkgs  | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 59.2 |
| [138a93fde](https://github.com/AFK-surf/monoid/commit/138a93fdecb94cf5db0ed644f4a4a2b6ab6f0aa5) fix(ui): lay out a morphing sheet's page at the in | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 59.28 |
| [df7982ed2](https://github.com/AFK-surf/monoid/commit/df7982ed241d776b675ddeac86bc9a5938f3c1a2) feat(pion/station-host): move a whole station, its | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 59.08 |
| [0a73b4d1e](https://github.com/AFK-surf/monoid/commit/0a73b4d1eace1fdb2ad154550a8ab77e5055b359) feat(updater): add Pion auto-updater core, native  | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 58.87 |
| [8b7f77194](https://github.com/AFK-surf/monoid/commit/8b7f77194a6cce88b00efc2bf04ee23d237ee473) fix(mbui): remove fixed 120pt cap on profile stati | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 58.85 |
| [5dbd2dbf6](https://github.com/AFK-surf/monoid/commit/5dbd2dbf6051ef07da37b03a06c3295790f70b00) feat(pion/client-core): workspace settings, agy fi | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 59.21 |
| [a4a3dbc92](https://github.com/AFK-surf/monoid/commit/a4a3dbc92171747d5429b8ba649fce78ea7180e4) feat(sync): read transcripts only while shown and  | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 59.08 |
| [54c6a95dd](https://github.com/AFK-surf/monoid/commit/54c6a95dde20ac0358d861b371812d417ec1ba52) feat(pion/station-host): add Comma real-time WebSo | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 58.97 |
| [c2d84e722](https://github.com/AFK-surf/monoid/commit/c2d84e72203ec6ffe3e7fb22acf2b8e09a998a42) test(pion): give the readops selftests' chat share | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 59.18 |
| [7bf5072aa](https://github.com/AFK-surf/monoid/commit/7bf5072aa621de4282ba3286a9ee26ea54d1714c) fix(station): give another workspace only the one  | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 59.13 |
| [d066d10ac](https://github.com/AFK-surf/monoid/commit/d066d10ac83e40d282f84aa4dea7faf52f65b706) feat(pion/client-core): show still.fail's notices  | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 59.15 |
| [d406bc2a1](https://github.com/AFK-surf/monoid/commit/d406bc2a1a843ae18b660e369ca976beb2d40954) fix(ci): reuse cached .github/actions/apt in pion- | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 59.1 |
| [b920fa85b](https://github.com/AFK-surf/monoid/commit/b920fa85b6d4bb3ec1789cd99ac2a67674e7fb5b) fix(vault): recover legacy grant signer on rolling | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 59 |
| [311ebdf90](https://github.com/AFK-surf/monoid/commit/311ebdf902de4547b722bd85bec56d4450cfc4f7) perf(lock): send less lock data at each reconnect  | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 59.26 |
| [3b4f6483c](https://github.com/AFK-surf/monoid/commit/3b4f6483c75c2419cbb93721ee696c9985e109f9) feat(pion/client-core): one read of a workspace's  | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 58.98 |
| [6114b2719](https://github.com/AFK-surf/monoid/commit/6114b271984b564c1e334fc591edccba8cb565aa) feat(pion/client-core): answer memberships and sta | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 59.08 |
| [953c9ccb0](https://github.com/AFK-surf/monoid/commit/953c9ccb0826628270e2b8227a1d0a05f9e79421) feat(workspace): add workspace-scoped Antigravity  | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 59.36 |
| [5e2fa018e](https://github.com/AFK-surf/monoid/commit/5e2fa018e83cebd29b2eac3df3455c913ff91b06) feat(client,mbui): distinguish inline web service, | 0.62 | 0.82 | 3.15 | 4.15 | 7.7 | 2.32 | 6.49 | 59.46 |
| [f35bee683](https://github.com/AFK-surf/monoid/commit/f35bee683e1e2266e887b774756bd3962681540b) perf(ui): memoize pill_morph_eval, bound glass mer | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 59.03 |
| [712eb87d6](https://github.com/AFK-surf/monoid/commit/712eb87d6ec6de3b8c2e4c81e9ccca75a8e27414) feat(pion/client-core): answer a station's presets | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 59.31 |
| [851fed047](https://github.com/AFK-surf/monoid/commit/851fed047200c34c730c26a6006866cb93a0900a) fix(ci): catch slow native downloads via rolling r | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 59.1 |
| [cc2bfec69](https://github.com/AFK-surf/monoid/commit/cc2bfec69435a718dc3b48dbc89c2a546cfc744c) fix(helper): count home folders as granted when AM | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 59.34 |
| [07eca8a05](https://github.com/AFK-surf/monoid/commit/07eca8a0556f2b6295823cf0af553be43d9c2148) ci(stable): build the MoonBit reader for releases  | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 58.84 |
| [bf9fef426](https://github.com/AFK-surf/monoid/commit/bf9fef426d6a56f7bdd5ddba8270608bf805e427) feat(pion/client-core): read station parts as they | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 59.05 |
| [c99c59f72](https://github.com/AFK-surf/monoid/commit/c99c59f725f6be85c9e5b770fe0299dceb474d39) fix(station): allow multi-workspace hosts in cross | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 77.55 |
| [187446717](https://github.com/AFK-surf/monoid/commit/18744671726d8f17cee5a31114c711d8541903ee) docs(releases): 0.1.12453 stable notes (#9898) | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 59.13 |
| [658150882](https://github.com/AFK-surf/monoid/commit/6581508820bc00cddcd4d56dafb96fb997d67392) fix(pion/station-host): register all MoveHandle mo | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 58.93 |
| [0b8825814](https://github.com/AFK-surf/monoid/commit/0b8825814f2b0817bb0eb467622d716dd38d8bb2) feat(pion/client-core): port adb grants, the refre | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 59.1 |
| [afd99cc9d](https://github.com/AFK-surf/monoid/commit/afd99cc9dedc693e8917c1d979d20610d57f882b) fix(station): list Copilot models via Copilot SDK  | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 59.28 |
| [83e4fc08f](https://github.com/AFK-surf/monoid/commit/83e4fc08fefcfbc0a6d03ec95284b89ae1d42985) feat(pion/station-host): lend a login with a moved | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 59.03 |
| [c413d71fe](https://github.com/AFK-surf/monoid/commit/c413d71fe58ca81c8d3546eaea545530d3b66dd5) feat(pion/client-core): read a moved workspace's l | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 59.18 |
| [d92c28e43](https://github.com/AFK-surf/monoid/commit/d92c28e43da50495340507f8823479ca70c72606) feat(pion): hotfix Android Beta (invar@44baa89c0d  | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 58.98 |
| [5e5d82cf1](https://github.com/AFK-surf/monoid/commit/5e5d82cf19e9971b7f5f1a9a9bd9e19d2b8bbe59) fix(station): keep auto-update handovers from stop | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 59 |
| [59ef6a918](https://github.com/AFK-surf/monoid/commit/59ef6a9187a72b36a1a4f91d543e82ae0b8b3cda) fix(usage): link legend costs, calls subtitle, and | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 58.9 |
| [7bfda1963](https://github.com/AFK-surf/monoid/commit/7bfda196325cb6b0fb4956cc283471aca3d4fa87) feat(station-pion): add CMFT v2 full parity and /v | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 59.25 |
| [7d55b5d07](https://github.com/AFK-surf/monoid/commit/7d55b5d07b01f7b7a22230aa94b3225156a7d497) feat(pion/client-core): port the forms, agent env, | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 58.89 |
| [400a19e7f](https://github.com/AFK-surf/monoid/commit/400a19e7f1dd2e4d6deafa3879cb0d339cb6bf25) fix(station): hide Copilot models kept out of the  | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 58.98 |
| [16e9861fb](https://github.com/AFK-surf/monoid/commit/16e9861fb82fea3743bfc690ed3a997100c20dee) fix(station): follow moved chats for agy cwd and l | 0.62 | 0.81 | 3.13 | 4.14 | 7.68 | 2.31 | 6.46 | 58.89 |
