# mbui's sizes and idle memory (MB), each main commit that built them

Written by .github/workflows/mbui-size.yml; every line in mbui-size.jsonl (bytes).

## Full app (`apps/mbui`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle | Android idle PSS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [ecdc87659](https://github.com/AFK-surf/monoid/commit/ecdc87659db225105a8800eae6897fdae8e243ed) fix(station-host,runner): handle long Unix socket  | 0 | 0 | 0 | 31.93 |  | 30.75 | 58.53 | 125.63 | 125.06 |
| [e771f4d63](https://github.com/AFK-surf/monoid/commit/e771f4d632c13a255c2190f4054f541357b4a6d8) feat(hub): add user client gateway wire, station b | 0 | 0 | 0 | 31.93 |  | 30.75 | 58.53 | 122.73 | 122.09 |
| [c741ea606](https://github.com/AFK-surf/monoid/commit/c741ea606530c34889b77c738379fe95fbc0ede3) feat(usage): count automated turns apart and say c | 0 | 0 | 0 | 31.88 |  | 30.7 | 58.53 | 106.45 | 134.44 |
| [2f1da605d](https://github.com/AFK-surf/monoid/commit/2f1da605d47e3be4978b7be3295094763962efbd) fix(ios,pion,core): filter utun churn, honor still | 0 | 0 | 0 | 31.87 |  | 30.69 | 58.53 | 126.21 | 134.44 |
| [5af8c649c](https://github.com/AFK-surf/monoid/commit/5af8c649cab32ccc2106cde3c6c2a2e92e38e4c5) feat(mesh): minimal-invasion Monoid Hub station cl | 0 | 0 | 0 | 31.87 |  | 30.69 | 58.53 | 125.98 | 126.26 |
| [8f69869fe](https://github.com/AFK-surf/monoid/commit/8f69869fe0edb9b95a34272b48f1b06650303513) fix(station,core,pion): preserve handover names, s | 0 | 0 | 0 | 31.87 |  | 30.68 | 58.51 | 122.03 | 139.86 |
| [c046234c4](https://github.com/AFK-surf/monoid/commit/c046234c43b22b6ba373b3125c62cea8660503a0) feat(station-host): give the relay token to the en | 0 | 0 | 0 | 31.87 |  | 30.68 | 58.51 | 126.22 | 128.58 |
| [597341b43](https://github.com/AFK-surf/monoid/commit/597341b4318da12c23e355f53bf959df40d57f14) test(station-host): reap detached runners in rig_t | 0 | 0 | 0 | 31.87 |  | 30.68 | 58.51 | 125.91 | 120.02 |
| [97467116c](https://github.com/AFK-surf/monoid/commit/97467116c3598c7969d22d65a3295795cf681fda) fix(rigs): omit --lock for rig enrollments in move | 0 | 0 | 0 | 31.87 |  | 30.68 | 58.51 | 106.58 | 125.5 |
| [a2f2f2bd5](https://github.com/AFK-surf/monoid/commit/a2f2f2bd511935cb01c21e1366cefedfc438dcfb) feat(station,core,pion): send station notices as c | 0 | 0 | 0 | 31.87 |  | 30.68 | 58.51 | 125.42 | 128.48 |
| [fecbe459d](https://github.com/AFK-surf/monoid/commit/fecbe459d58381982b43b74b039c0afe82e5f899) feat(stable): ship the pure-Pion UI on stable, har | 0 | 0 | 0 | 31.86 |  | 30.67 | 58.48 | 125.42 | 128.48 |
| [079e8a7de](https://github.com/AFK-surf/monoid/commit/079e8a7de90d7df2652a1b85101d30c216944d16) feat(pion-core): carry a preview page's WebSocket  | 0 | 0 | 0 | 32.11 |  | 30.92 | 59.4 | 125.42 | 128.48 |
| [9ef0457b8](https://github.com/AFK-surf/monoid/commit/9ef0457b80450bb7f3ca16422a80523d1e49024d) feat(relay): official relays admit only endpoints  | 0 | 0 | 0 | 32.11 |  | 30.92 | 59.4 | 110.13 | 155.41 |
| [15051b8ee](https://github.com/AFK-surf/monoid/commit/15051b8ee7240f4589d0692dd0edc599456b0bf2) fix(ui): smooth menu secondary-confirm height resi | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.38 | 124.29 | 132.88 |
| [8290a3bcf](https://github.com/AFK-surf/monoid/commit/8290a3bcff1acc22b5cb40304f44202b709d7cac) feat(pion-core): open a message's file, read link  | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.38 | 125.14 | 122.28 |
| [b05e0c864](https://github.com/AFK-surf/monoid/commit/b05e0c8644301f18a2ba2e501a164804c91b6ce7) feat(station-host): answer outsiders' sync.put, sp | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.38 | 125.14 | 122.28 |
| [1d0f217e7](https://github.com/AFK-surf/monoid/commit/1d0f217e7dd780618730b26e9324fff1e710ac80) fix(ui,mbui): tint the viewer's chat bubble with t | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.38 | 114.98 | 133.97 |
| [e0b53fe3c](https://github.com/AFK-surf/monoid/commit/e0b53fe3c74f74e443d28c887f8ed19982aa1246) fix(ui): smooth live panel header transitions in p | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.38 | 114.98 | 133.97 |
| [c18cde6e3](https://github.com/AFK-surf/monoid/commit/c18cde6e344f6d3b88af6819ce72650ee1bb7bd0) feat(pion-core): tell a chat list its window, tick | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 125.52 | 126.63 |
| [fe5676e89](https://github.com/AFK-surf/monoid/commit/fe5676e8945733da6b410cd4e9aa5f73f273590a) feat(pion-core): filter and group the chats list a | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 125.19 | 123.86 |
| [5f0582d7f](https://github.com/AFK-surf/monoid/commit/5f0582d7f5200ba77f2c512074c56bb593e8f08b) feat(station-host): serve member session attachmen | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 125.19 | 123.86 |
| [09d980f57](https://github.com/AFK-surf/monoid/commit/09d980f57be016ac32f81e401c05cc8f0014a9ad) feat(pion-core): carry a station's link words and  | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 125.19 | 123.86 |
| [24ac8ee58](https://github.com/AFK-surf/monoid/commit/24ac8ee588b29a822edaeb1c505c7301f3bae79a) feat(station-host): close the last four cutover ga | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 125.19 | 123.86 |
| [013289560](https://github.com/AFK-surf/monoid/commit/013289560ae14c25f8b2681a1c51d6e95dbc842e) fix(pion-core): subscription conn/authGen/vaultGen | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 125.19 | 123.86 |
| [37f3ce9cc](https://github.com/AFK-surf/monoid/commit/37f3ce9cc5f9c79e63962ceb9678255b9291173b) feat(station-host): wire dsh, cursor, copilot, and | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 125.19 | 123.86 |
| [e25cd371d](https://github.com/AFK-surf/monoid/commit/e25cd371d8ad38051f95ce1c4833be6cfd11a988) fix(pion-core): drop the rest of the self-capturin | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 125.19 | 123.86 |
| [81b5a7719](https://github.com/AFK-surf/monoid/commit/81b5a77194d469910577e08b9e9fe607e90a2905) test(pion): check pion/rules tests with release-ke | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 125.19 | 123.86 |
| [49eaa5a7a](https://github.com/AFK-surf/monoid/commit/49eaa5a7a326a233dbfb3571584ecfd8cf7611ba) fix(station-host): serve member reads, status and  | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 125.19 | 123.86 |
| [989b587da](https://github.com/AFK-surf/monoid/commit/989b587da4cee07ced45bea62f456dcecf99d181) feat(pion/client-core): send the device's claim, t | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 125.19 | 123.86 |
| [b21d383a2](https://github.com/AFK-surf/monoid/commit/b21d383a24d07fd8103243959c2386d064b8dea8) feat(station-host): wire production CLI ports, hoo | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 125.19 | 123.86 |
| [430e2f3b8](https://github.com/AFK-surf/monoid/commit/430e2f3b85a96af49d46696e283945e27cb1daaa) feat: graduate projects and terminal from beta to  | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 125.19 | 123.86 |
| [60b4a711e](https://github.com/AFK-surf/monoid/commit/60b4a711e459caa736f21b7f8c19c00b9f4986dc) fix(pion-core): drop self-capturing closure loops  | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 124.9 | 120.19 |
| [017b7bb23](https://github.com/AFK-surf/monoid/commit/017b7bb23f98acc8ed2003a3c8974eca2d372bee) feat(pion-core): re-anchor a replaced personal loc | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 124.9 | 120.19 |
| [13a4bf435](https://github.com/AFK-surf/monoid/commit/13a4bf435f5bfa53661593a6e09263a661531ef7) fix(pion/client-core): sign in as still.fail cloud | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 124.9 | 120.19 |
| [4756d1242](https://github.com/AFK-surf/monoid/commit/4756d1242543c94c7e40f2ff9e4d57af7ddf40bd) test(station): use a dedicated FIFO per call in re | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 124.9 | 120.19 |
| [b81bdd4bd](https://github.com/AFK-surf/monoid/commit/b81bdd4bdca59034e641e01882cbc8f9e044efc5) chore(pion-ui): bump invar to ab2b3eb197 (monoid#9 | 0 | 0 | 0 | 32.1 |  | 30.92 | 59.37 | 124.9 | 120.19 |
| [6e77c1dd5](https://github.com/AFK-surf/monoid/commit/6e77c1dd51c0698c30c572abb6c3fd9c8f55b33a) fix(ios,win): move mb_core_pushed to apple_core.mm | 0 | 0 | 0 | 32.1 |  | 30.91 | 59.37 | 125.45 | 151.51 |
| [95103fe67](https://github.com/AFK-surf/monoid/commit/95103fe67a3e5f28b561b5986f74cf4fe62d2eff) feat(pion/client-core): hold a cloud write's answe | 0 | 0 | 0 | 32.1 |  | 30.91 | 59.37 | 124.95 | 130.88 |
| [823e56aed](https://github.com/AFK-surf/monoid/commit/823e56aed04b056319871efba6d5f292dac9ca2b) fix(pion-ui,win): bump invar to 88db86685d and emb | 0 | 0 | 0 | 32.1 |  | 30.91 | 59.37 | 125.21 | 121.08 |
| [0b5a5486c](https://github.com/AFK-surf/monoid/commit/0b5a5486c5c5e84ca987042bb16ca8f97dc8494e) fix(pion/app): allow weak Apple fallback mb_core_p | 0 | 0 | 0 | 32.1 |  | 30.91 | 59.37 | 124.9 | 130.85 |

## Minimal framework baseline (`libs/ui` `demo`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [ecdc87659](https://github.com/AFK-surf/monoid/commit/ecdc87659db225105a8800eae6897fdae8e243ed) fix(station-host,runner): handle long Unix socket  | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.82 |
| [e771f4d63](https://github.com/AFK-surf/monoid/commit/e771f4d632c13a255c2190f4054f541357b4a6d8) feat(hub): add user client gateway wire, station b | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.82 |
| [c741ea606](https://github.com/AFK-surf/monoid/commit/c741ea606530c34889b77c738379fe95fbc0ede3) feat(usage): count automated turns apart and say c | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.82 |
| [2f1da605d](https://github.com/AFK-surf/monoid/commit/2f1da605d47e3be4978b7be3295094763962efbd) fix(ios,pion,core): filter utun churn, honor still | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.82 |
| [5af8c649c](https://github.com/AFK-surf/monoid/commit/5af8c649cab32ccc2106cde3c6c2a2e92e38e4c5) feat(mesh): minimal-invasion Monoid Hub station cl | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.05 |
| [8f69869fe](https://github.com/AFK-surf/monoid/commit/8f69869fe0edb9b95a34272b48f1b06650303513) fix(station,core,pion): preserve handover names, s | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.05 |
| [c046234c4](https://github.com/AFK-surf/monoid/commit/c046234c43b22b6ba373b3125c62cea8660503a0) feat(station-host): give the relay token to the en | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.05 |
| [597341b43](https://github.com/AFK-surf/monoid/commit/597341b4318da12c23e355f53bf959df40d57f14) test(station-host): reap detached runners in rig_t | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.05 |
| [97467116c](https://github.com/AFK-surf/monoid/commit/97467116c3598c7969d22d65a3295795cf681fda) fix(rigs): omit --lock for rig enrollments in move | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.05 |
| [a2f2f2bd5](https://github.com/AFK-surf/monoid/commit/a2f2f2bd511935cb01c21e1366cefedfc438dcfb) feat(station,core,pion): send station notices as c | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.05 |
| [fecbe459d](https://github.com/AFK-surf/monoid/commit/fecbe459d58381982b43b74b039c0afe82e5f899) feat(stable): ship the pure-Pion UI on stable, har | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.05 |
| [079e8a7de](https://github.com/AFK-surf/monoid/commit/079e8a7de90d7df2652a1b85101d30c216944d16) feat(pion-core): carry a preview page's WebSocket  | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.05 |
| [9ef0457b8](https://github.com/AFK-surf/monoid/commit/9ef0457b80450bb7f3ca16422a80523d1e49024d) feat(relay): official relays admit only endpoints  | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.05 |
| [15051b8ee](https://github.com/AFK-surf/monoid/commit/15051b8ee7240f4589d0692dd0edc599456b0bf2) fix(ui): smooth menu secondary-confirm height resi | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.05 |
| [8290a3bcf](https://github.com/AFK-surf/monoid/commit/8290a3bcff1acc22b5cb40304f44202b709d7cac) feat(pion-core): open a message's file, read link  | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.05 |
| [b05e0c864](https://github.com/AFK-surf/monoid/commit/b05e0c8644301f18a2ba2e501a164804c91b6ce7) feat(station-host): answer outsiders' sync.put, sp | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.61 |
| [1d0f217e7](https://github.com/AFK-surf/monoid/commit/1d0f217e7dd780618730b26e9324fff1e710ac80) fix(ui,mbui): tint the viewer's chat bubble with t | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.61 |
| [e0b53fe3c](https://github.com/AFK-surf/monoid/commit/e0b53fe3c74f74e443d28c887f8ed19982aa1246) fix(ui): smooth live panel header transitions in p | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.98 |
| [c18cde6e3](https://github.com/AFK-surf/monoid/commit/c18cde6e344f6d3b88af6819ce72650ee1bb7bd0) feat(pion-core): tell a chat list its window, tick | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.92 |
| [fe5676e89](https://github.com/AFK-surf/monoid/commit/fe5676e8945733da6b410cd4e9aa5f73f273590a) feat(pion-core): filter and group the chats list a | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.92 |
| [5f0582d7f](https://github.com/AFK-surf/monoid/commit/5f0582d7f5200ba77f2c512074c56bb593e8f08b) feat(station-host): serve member session attachmen | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 66.45 |
| [09d980f57](https://github.com/AFK-surf/monoid/commit/09d980f57be016ac32f81e401c05cc8f0014a9ad) feat(pion-core): carry a station's link words and  | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 66.45 |
| [24ac8ee58](https://github.com/AFK-surf/monoid/commit/24ac8ee588b29a822edaeb1c505c7301f3bae79a) feat(station-host): close the last four cutover ga | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.03 |
| [013289560](https://github.com/AFK-surf/monoid/commit/013289560ae14c25f8b2681a1c51d6e95dbc842e) fix(pion-core): subscription conn/authGen/vaultGen | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.98 |
| [37f3ce9cc](https://github.com/AFK-surf/monoid/commit/37f3ce9cc5f9c79e63962ceb9678255b9291173b) feat(station-host): wire dsh, cursor, copilot, and | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.84 |
| [e25cd371d](https://github.com/AFK-surf/monoid/commit/e25cd371d8ad38051f95ce1c4833be6cfd11a988) fix(pion-core): drop the rest of the self-capturin | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.79 |
| [81b5a7719](https://github.com/AFK-surf/monoid/commit/81b5a77194d469910577e08b9e9fe607e90a2905) test(pion): check pion/rules tests with release-ke | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.67 |
| [49eaa5a7a](https://github.com/AFK-surf/monoid/commit/49eaa5a7a326a233dbfb3571584ecfd8cf7611ba) fix(station-host): serve member reads, status and  | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.12 |
| [989b587da](https://github.com/AFK-surf/monoid/commit/989b587da4cee07ced45bea62f456dcecf99d181) feat(pion/client-core): send the device's claim, t | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.79 |
| [b21d383a2](https://github.com/AFK-surf/monoid/commit/b21d383a24d07fd8103243959c2386d064b8dea8) feat(station-host): wire production CLI ports, hoo | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.08 |
| [430e2f3b8](https://github.com/AFK-surf/monoid/commit/430e2f3b85a96af49d46696e283945e27cb1daaa) feat: graduate projects and terminal from beta to  | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.79 |
| [60b4a711e](https://github.com/AFK-surf/monoid/commit/60b4a711e459caa736f21b7f8c19c00b9f4986dc) fix(pion-core): drop self-capturing closure loops  | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.87 |
| [017b7bb23](https://github.com/AFK-surf/monoid/commit/017b7bb23f98acc8ed2003a3c8974eca2d372bee) feat(pion-core): re-anchor a replaced personal loc | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.92 |
| [13a4bf435](https://github.com/AFK-surf/monoid/commit/13a4bf435f5bfa53661593a6e09263a661531ef7) fix(pion/client-core): sign in as still.fail cloud | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.8 |
| [4756d1242](https://github.com/AFK-surf/monoid/commit/4756d1242543c94c7e40f2ff9e4d57af7ddf40bd) test(station): use a dedicated FIFO per call in re | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.97 |
| [b81bdd4bd](https://github.com/AFK-surf/monoid/commit/b81bdd4bdca59034e641e01882cbc8f9e044efc5) chore(pion-ui): bump invar to ab2b3eb197 (monoid#9 | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 57.97 |
| [6e77c1dd5](https://github.com/AFK-surf/monoid/commit/6e77c1dd51c0698c30c572abb6c3fd9c8f55b33a) fix(ios,win): move mb_core_pushed to apple_core.mm | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.33 |
| [95103fe67](https://github.com/AFK-surf/monoid/commit/95103fe67a3e5f28b561b5986f74cf4fe62d2eff) feat(pion/client-core): hold a cloud write's answe | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.03 |
| [823e56aed](https://github.com/AFK-surf/monoid/commit/823e56aed04b056319871efba6d5f292dac9ca2b) fix(pion-ui,win): bump invar to 88db86685d and emb | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 58.1 |
| [0b5a5486c](https://github.com/AFK-surf/monoid/commit/0b5a5486c5c5e84ca987042bb16ca8f97dc8494e) fix(pion/app): allow weak Apple fallback mb_core_p | 0.63 | 0.82 | 3.18 | 4.18 | 7.79 | 2.36 | 6.58 | 68.9 |
