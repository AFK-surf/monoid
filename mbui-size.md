# mbui's sizes and idle memory (MB), each main commit that built them

Written by .github/workflows/mbui-size.yml; every line in mbui-size.jsonl (bytes).

## Full app (`apps/mbui`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle | Android idle PSS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [83703252f](https://github.com/AFK-surf/monoid/commit/83703252ff109e6f7f3470359333d6551e8d197c) feat(station,pion,core): add per-member Git commit | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.49 | 141.21 |
| [daaeef5e8](https://github.com/AFK-surf/monoid/commit/daaeef5e8952d6f9d3df6050d83ba5deb600b261) ci: eliminate 5m timeouts in branch natives-mac-st | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.23 | 136.34 |
| [f8daa156e](https://github.com/AFK-surf/monoid/commit/f8daa156ebc4ebc7029bf23670ec1a1d9f1085a0) fix(core): keep a pinned personal lock against one | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.23 | 136.34 |
| [bdbda8499](https://github.com/AFK-surf/monoid/commit/bdbda8499cad1fcc3a8f0235378f1f58a455f399) docs(releases): renumber tonight's stable notes to | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.23 | 136.34 |
| [f21f847cb](https://github.com/AFK-surf/monoid/commit/f21f847cb8bc715afa488235ec81134d4119a74c) fix(station): handle peer head-read timeouts, add  | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.39 | 132.23 |
| [debb7b757](https://github.com/AFK-surf/monoid/commit/debb7b757a75037f60f6fbfb67974840e535d096) fix(ui): follow the selected range in marked text  | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.57 | 131.87 |
| [d92177725](https://github.com/AFK-surf/monoid/commit/d92177725ae7b9b18386a1d74a85827c4ab25e02) perf(ui): add verified mono-ASCII fast paths and p | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.57 | 131.87 |
| [79e32ac52](https://github.com/AFK-surf/monoid/commit/79e32ac52f517f7eec0328b75acb991693392f5e) fix(station-pion): enforce single #jobs ownership  | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.57 | 131.87 |
| [b47b57dae](https://github.com/AFK-surf/monoid/commit/b47b57daecd23b8779f398e07366ef55fcf774d1) docs(releases): 0.1.12189 stable notes (#9504) | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.57 | 131.87 |
| [a38630df0](https://github.com/AFK-surf/monoid/commit/a38630df00e03c62ae529002d85176367091ae4a) fix(station): let a Kiro session's effort be chose | 3.02 | 4.14 | 17.62 | 40.06 | 62.67 | 35.19 | 71.92 | 121.57 | 131.87 |
| [c49ea2a01](https://github.com/AFK-surf/monoid/commit/c49ea2a01be02f57de97006645c5b462afa46603) perf(cloud): warm feedback fixes/releases on relea | 3.02 | 4.14 | 17.62 | 40.05 | 62.66 | 35.19 | 71.92 | 121.39 | 151.78 |
| [f49382545](https://github.com/AFK-surf/monoid/commit/f49382545239e8c5c2b4855360497916efd1e57b) fix(ui): start an atlas frame on every drawn frame | 3.02 | 4.14 | 17.62 | 40.05 | 62.66 | 35.19 | 71.91 | 116 | 151.78 |
| [dd10868e0](https://github.com/AFK-surf/monoid/commit/dd10868e0e8ebe436cb0c620c5d97e3028d51ced) fix(mbui,ui): draw dashed edges over held nodes an | 3.02 | 4.14 | 17.62 | 40.05 | 62.66 | 35.19 | 71.91 | 116 | 151.78 |
| [67067008f](https://github.com/AFK-surf/monoid/commit/67067008f1904e5cedea6e4edbc97366ede19f98) fix(mbui): keep beta desktop URL schemes separate  | 3.02 | 4.14 | 17.62 | 40.05 | 62.66 | 35.19 | 71.91 | 116 | 151.78 |
| [879db62a5](https://github.com/AFK-surf/monoid/commit/879db62a59e6c1c715d14fda8b09386d60fcca0f) fix(core,cloud,extension): fix moved-lock pairing  | 3.02 | 4.14 | 17.62 | 40.05 | 62.66 | 35.19 | 71.91 | 116 | 151.78 |
| [82f7ec57c](https://github.com/AFK-surf/monoid/commit/82f7ec57c5367dcd966435c473a8fd4a83b9bd81) fix(station): suppress export failure warnings and | 3.02 | 4.14 | 17.62 | 40.05 | 62.66 | 35.18 | 71.91 | 116 | 151.78 |
| [ea3767d6f](https://github.com/AFK-surf/monoid/commit/ea3767d6fd8897e514f707af8e9cc25a6795c47f) fix(station-pion): keep remote task output that co | 3.02 | 4.14 | 17.62 | 40.05 | 62.66 | 35.18 | 71.91 | 116 | 151.78 |
| [30d863cf4](https://github.com/AFK-surf/monoid/commit/30d863cf4549e1e3950cb8f77441799389aba164) fix(cloud): report own-relay metrics scrape errors | 3.02 | 4.14 | 17.62 | 40.05 | 62.66 | 35.18 | 71.91 | 116 | 151.78 |
| [873abe6c9](https://github.com/AFK-surf/monoid/commit/873abe6c94739164937f71fb6b79324a8760f358) fix(station): probe a profile's decision models on | 3.02 | 4.14 | 17.62 | 40.05 | 62.66 | 35.18 | 71.91 | 116 | 151.78 |
| [7eec3cb2a](https://github.com/AFK-surf/monoid/commit/7eec3cb2a4a97ce1e38e26170998454f1f5ecf70) test(station): wait for target peer C in memory-sy | 3.02 | 4.14 | 17.62 | 40.05 | 62.66 | 35.18 | 71.91 | 116 | 151.78 |
| [ad32595d6](https://github.com/AFK-surf/monoid/commit/ad32595d63f6df5979fd6a0a7ade3858a60fb1c3) fix(station): detect agy third-party quota reached | 3.02 | 4.14 | 17.61 | 40.04 | 62.65 | 35.18 | 71.91 | 116 | 151.78 |
| [5652a0db5](https://github.com/AFK-surf/monoid/commit/5652a0db5a4a7287b30dc19b5a3bfc7baeb8f74c) perf(ui): promote visible Windows paint glyphs and | 3.02 | 4.14 | 17.61 | 40.03 | 62.65 | 35.18 | 71.91 | 116 | 151.78 |
| [8443cc53a](https://github.com/AFK-surf/monoid/commit/8443cc53af236f230cb1bc12b1b081ac67e93330) fix(core-ts): release retiring leaf ingress and re | 3.02 | 4.14 | 17.61 | 40.03 | 62.65 | 35.18 | 71.91 | 116 | 151.78 |
| [f4186c461](https://github.com/AFK-surf/monoid/commit/f4186c4612be4bce0fb266b7eeae3d58f86e5dd6) fix(station): ignore stale agy 1.5.14 redraws duri | 3.02 | 4.14 | 17.61 | 40.03 | 62.65 | 35.17 | 71.91 | 116 | 151.78 |
| [e4d4b386c](https://github.com/AFK-surf/monoid/commit/e4d4b386cd6749402966a7077b3617bcd9817b88) feat(comma): distinguish Comma for Teams and Perso | 3.02 | 4.14 | 17.61 | 40.03 | 62.65 | 35.17 | 71.91 | 116 | 151.78 |
| [c4706ef57](https://github.com/AFK-surf/monoid/commit/c4706ef5703a72e24a1ec55fbdde94e1e178003a) fix(core,station): honor moved lock off state in r | 3.02 | 4.14 | 17.61 | 40.03 | 62.65 | 35.17 | 71.91 | 116 | 151.78 |
| [ad234f691](https://github.com/AFK-surf/monoid/commit/ad234f6915f733f888be5f9844d0386a35273568) fix(station-main): return profile on node.open and | 3.02 | 4.14 | 17.61 | 40.03 | 62.65 | 35.16 | 71.91 | 116 | 151.78 |
| [273252f01](https://github.com/AFK-surf/monoid/commit/273252f01e998c7e71ebc4021add738b725f36bf) perf(cloud): cap the changelog answer and keep it  | 3.02 | 4.14 | 17.61 | 40.03 | 62.65 | 35.16 | 71.91 | 116 | 151.78 |
| [a2befaeea](https://github.com/AFK-surf/monoid/commit/a2befaeeab71466aebfe8cf68e453db1e62c4de3) fix(core): scope non-safe-mode workspace vault mem | 3.02 | 4.14 | 17.61 | 40.03 | 62.65 | 35.16 | 71.91 | 116 | 151.78 |
| [05e6d05d7](https://github.com/AFK-surf/monoid/commit/05e6d05d7e23b034f51389d8ff0b39af91218adf) perf(station): decouple memory.blobs from workspac | 3.02 | 4.14 | 17.61 | 40.03 | 62.65 | 35.16 | 71.91 | 116 | 151.78 |
| [7be201047](https://github.com/AFK-surf/monoid/commit/7be20104752e233efc791ca1f37a6bba88053d3c) feat(ui): replace Windows WebView2 media player wi | 3.02 | 4.14 | 17.61 | 40.03 | 62.65 | 35.16 | 71.91 | 116 | 151.78 |
| [4b3ff0d41](https://github.com/AFK-surf/monoid/commit/4b3ff0d41ad23c354f64cc574fdc167988175042) feat(ui,mbui): draw the viewer's chat bubble as an | 3.02 | 4.14 | 17.61 | 40.03 | 62.65 | 35.16 | 71.91 | 116 | 151.78 |
| [e5bb98729](https://github.com/AFK-surf/monoid/commit/e5bb9872980c45e93441e5aa3921dbb4e68730a6) fix(mbui,station): answer password_use cards with  | 3.02 | 4.14 | 17.61 | 40.03 | 62.65 | 35.16 | 71.91 | 115.71 | 151.78 |
| [275dbd228](https://github.com/AFK-surf/monoid/commit/275dbd22885a66769108246da50af89694e340ad) fix(station-main): send Host on Pion S3 PUTs and s | 3.02 | 4.13 | 17.57 | 40 | 62.51 | 35.13 | 71.81 | 115.71 | 150.22 |
| [6ad426c66](https://github.com/AFK-surf/monoid/commit/6ad426c66311f26871a8ef5ea1f088d42089c0af) feat(cloud,mesh,core,station): optimize relay quar | 3.02 | 4.13 | 17.57 | 40 | 62.51 | 35.13 | 71.81 | 115.71 | 150.22 |
| [9c3d212db](https://github.com/AFK-surf/monoid/commit/9c3d212db8aec52a8eda4f3aa8956bb4441d982f) refactor(station-main): split daemon_core and whol | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.11 | 71.81 | 115.71 | 150.22 |
| [5eae74ca8](https://github.com/AFK-surf/monoid/commit/5eae74ca8e70c51bc3363186863693dc8dafa864) ci(pion): keep pionc's CAS per job and gate on the | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.11 | 71.81 | 115.71 | 150.22 |
| [fa5ed354a](https://github.com/AFK-surf/monoid/commit/fa5ed354aafa3289334835375511ceb83de272ef) refactor(station): make station_sessions_host defa | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.11 | 71.81 | 115.71 | 150.22 |
| [c7e450d64](https://github.com/AFK-surf/monoid/commit/c7e450d64f82b277ec6a148fdba9a13a54ebeed7) fix(core): degrade malformed optional fields and l | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.11 | 71.81 | 115.71 | 150.22 |
| [bd970facb](https://github.com/AFK-surf/monoid/commit/bd970facbf0750a81b98b9274bf2ea6c41949498) fix(ui): persist Windows view logs and add player  | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.11 | 71.81 | 115.67 | 150.09 |

## Minimal framework baseline (`libs/ui` `demo`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [83703252f](https://github.com/AFK-surf/monoid/commit/83703252ff109e6f7f3470359333d6551e8d197c) feat(station,pion,core): add per-member Git commit | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 58.97 |
| [daaeef5e8](https://github.com/AFK-surf/monoid/commit/daaeef5e8952d6f9d3df6050d83ba5deb600b261) ci: eliminate 5m timeouts in branch natives-mac-st | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 59.21 |
| [f8daa156e](https://github.com/AFK-surf/monoid/commit/f8daa156ebc4ebc7029bf23670ec1a1d9f1085a0) fix(core): keep a pinned personal lock against one | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 59 |
| [bdbda8499](https://github.com/AFK-surf/monoid/commit/bdbda8499cad1fcc3a8f0235378f1f58a455f399) docs(releases): renumber tonight's stable notes to | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 58.98 |
| [f21f847cb](https://github.com/AFK-surf/monoid/commit/f21f847cb8bc715afa488235ec81134d4119a74c) fix(station): handle peer head-read timeouts, add  | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 59.07 |
| [debb7b757](https://github.com/AFK-surf/monoid/commit/debb7b757a75037f60f6fbfb67974840e535d096) fix(ui): follow the selected range in marked text  | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 58.85 |
| [d92177725](https://github.com/AFK-surf/monoid/commit/d92177725ae7b9b18386a1d74a85827c4ab25e02) perf(ui): add verified mono-ASCII fast paths and p | 0.61 | 0.79 | 3.09 | 4.13 | 7.66 | 2.28 | 6.42 | 59.74 |
| [79e32ac52](https://github.com/AFK-surf/monoid/commit/79e32ac52f517f7eec0328b75acb991693392f5e) fix(station-pion): enforce single #jobs ownership  | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 59 |
| [b47b57dae](https://github.com/AFK-surf/monoid/commit/b47b57daecd23b8779f398e07366ef55fcf774d1) docs(releases): 0.1.12189 stable notes (#9504) | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 59 |
| [a38630df0](https://github.com/AFK-surf/monoid/commit/a38630df00e03c62ae529002d85176367091ae4a) fix(station): let a Kiro session's effort be chose | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 59.07 |
| [c49ea2a01](https://github.com/AFK-surf/monoid/commit/c49ea2a01be02f57de97006645c5b462afa46603) perf(cloud): warm feedback fixes/releases on relea | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 58.95 |
| [f49382545](https://github.com/AFK-surf/monoid/commit/f49382545239e8c5c2b4855360497916efd1e57b) fix(ui): start an atlas frame on every drawn frame | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 58.56 |
| [dd10868e0](https://github.com/AFK-surf/monoid/commit/dd10868e0e8ebe436cb0c620c5d97e3028d51ced) fix(mbui,ui): draw dashed edges over held nodes an | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 58.56 |
| [67067008f](https://github.com/AFK-surf/monoid/commit/67067008f1904e5cedea6e4edbc97366ede19f98) fix(mbui): keep beta desktop URL schemes separate  | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 59.15 |
| [879db62a5](https://github.com/AFK-surf/monoid/commit/879db62a59e6c1c715d14fda8b09386d60fcca0f) fix(core,cloud,extension): fix moved-lock pairing  | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 59.23 |
| [82f7ec57c](https://github.com/AFK-surf/monoid/commit/82f7ec57c5367dcd966435c473a8fd4a83b9bd81) fix(station): suppress export failure warnings and | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 59.23 |
| [ea3767d6f](https://github.com/AFK-surf/monoid/commit/ea3767d6fd8897e514f707af8e9cc25a6795c47f) fix(station-pion): keep remote task output that co | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 58.93 |
| [30d863cf4](https://github.com/AFK-surf/monoid/commit/30d863cf4549e1e3950cb8f77441799389aba164) fix(cloud): report own-relay metrics scrape errors | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 59.1 |
| [873abe6c9](https://github.com/AFK-surf/monoid/commit/873abe6c94739164937f71fb6b79324a8760f358) fix(station): probe a profile's decision models on | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 59.08 |
| [7eec3cb2a](https://github.com/AFK-surf/monoid/commit/7eec3cb2a4a97ce1e38e26170998454f1f5ecf70) test(station): wait for target peer C in memory-sy | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 59.15 |
| [ad32595d6](https://github.com/AFK-surf/monoid/commit/ad32595d63f6df5979fd6a0a7ade3858a60fb1c3) fix(station): detect agy third-party quota reached | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.15 |
| [5652a0db5](https://github.com/AFK-surf/monoid/commit/5652a0db5a4a7287b30dc19b5a3bfc7baeb8f74c) perf(ui): promote visible Windows paint glyphs and | 0.61 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.42 | 59.15 |
| [8443cc53a](https://github.com/AFK-surf/monoid/commit/8443cc53af236f230cb1bc12b1b081ac67e93330) fix(core-ts): release retiring leaf ingress and re | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.05 |
| [f4186c461](https://github.com/AFK-surf/monoid/commit/f4186c4612be4bce0fb266b7eeae3d58f86e5dd6) fix(station): ignore stale agy 1.5.14 redraws duri | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.05 |
| [e4d4b386c](https://github.com/AFK-surf/monoid/commit/e4d4b386cd6749402966a7077b3617bcd9817b88) feat(comma): distinguish Comma for Teams and Perso | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.1 |
| [c4706ef57](https://github.com/AFK-surf/monoid/commit/c4706ef5703a72e24a1ec55fbdde94e1e178003a) fix(core,station): honor moved lock off state in r | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.1 |
| [ad234f691](https://github.com/AFK-surf/monoid/commit/ad234f6915f733f888be5f9844d0386a35273568) fix(station-main): return profile on node.open and | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.1 |
| [273252f01](https://github.com/AFK-surf/monoid/commit/273252f01e998c7e71ebc4021add738b725f36bf) perf(cloud): cap the changelog answer and keep it  | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.1 |
| [a2befaeea](https://github.com/AFK-surf/monoid/commit/a2befaeeab71466aebfe8cf68e453db1e62c4de3) fix(core): scope non-safe-mode workspace vault mem | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.1 |
| [05e6d05d7](https://github.com/AFK-surf/monoid/commit/05e6d05d7e23b034f51389d8ff0b39af91218adf) perf(station): decouple memory.blobs from workspac | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.62 |
| [7be201047](https://github.com/AFK-surf/monoid/commit/7be20104752e233efc791ca1f37a6bba88053d3c) feat(ui): replace Windows WebView2 media player wi | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 58.8 |
| [4b3ff0d41](https://github.com/AFK-surf/monoid/commit/4b3ff0d41ad23c354f64cc574fdc167988175042) feat(ui,mbui): draw the viewer's chat bubble as an | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 58.8 |
| [e5bb98729](https://github.com/AFK-surf/monoid/commit/e5bb9872980c45e93441e5aa3921dbb4e68730a6) fix(mbui,station): answer password_use cards with  | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 58.95 |
| [275dbd228](https://github.com/AFK-surf/monoid/commit/275dbd22885a66769108246da50af89694e340ad) fix(station-main): send Host on Pion S3 PUTs and s | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.05 |
| [6ad426c66](https://github.com/AFK-surf/monoid/commit/6ad426c66311f26871a8ef5ea1f088d42089c0af) feat(cloud,mesh,core,station): optimize relay quar | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.02 |
| [9c3d212db](https://github.com/AFK-surf/monoid/commit/9c3d212db8aec52a8eda4f3aa8956bb4441d982f) refactor(station-main): split daemon_core and whol | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.02 |
| [5eae74ca8](https://github.com/AFK-surf/monoid/commit/5eae74ca8e70c51bc3363186863693dc8dafa864) ci(pion): keep pionc's CAS per job and gate on the | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 58.92 |
| [fa5ed354a](https://github.com/AFK-surf/monoid/commit/fa5ed354aafa3289334835375511ceb83de272ef) refactor(station): make station_sessions_host defa | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 58.93 |
| [c7e450d64](https://github.com/AFK-surf/monoid/commit/c7e450d64f82b277ec6a148fdba9a13a54ebeed7) fix(core): degrade malformed optional fields and l | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.26 |
| [bd970facb](https://github.com/AFK-surf/monoid/commit/bd970facbf0750a81b98b9274bf2ea6c41949498) fix(ui): persist Windows view logs and add player  | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.25 |
