# mbui's sizes and idle memory (MB), each main commit that built them

Written by .github/workflows/mbui-size.yml; every line in mbui-size.jsonl (bytes).

## Full app (`apps/mbui`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle | Android idle PSS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [e5bb98729](https://github.com/AFK-surf/monoid/commit/e5bb9872980c45e93441e5aa3921dbb4e68730a6) fix(mbui,station): answer password_use cards with  | 3.02 | 4.14 | 17.61 | 40.03 | 62.65 | 35.16 | 71.91 | 115.71 | 151.78 |
| [275dbd228](https://github.com/AFK-surf/monoid/commit/275dbd22885a66769108246da50af89694e340ad) fix(station-main): send Host on Pion S3 PUTs and s | 3.02 | 4.13 | 17.57 | 40 | 62.51 | 35.13 | 71.81 | 115.71 | 150.22 |
| [6ad426c66](https://github.com/AFK-surf/monoid/commit/6ad426c66311f26871a8ef5ea1f088d42089c0af) feat(cloud,mesh,core,station): optimize relay quar | 3.02 | 4.13 | 17.57 | 40 | 62.51 | 35.13 | 71.81 | 115.71 | 150.22 |
| [9c3d212db](https://github.com/AFK-surf/monoid/commit/9c3d212db8aec52a8eda4f3aa8956bb4441d982f) refactor(station-main): split daemon_core and whol | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.11 | 71.81 | 115.71 | 150.22 |
| [5eae74ca8](https://github.com/AFK-surf/monoid/commit/5eae74ca8e70c51bc3363186863693dc8dafa864) ci(pion): keep pionc's CAS per job and gate on the | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.11 | 71.81 | 115.71 | 150.22 |
| [fa5ed354a](https://github.com/AFK-surf/monoid/commit/fa5ed354aafa3289334835375511ceb83de272ef) refactor(station): make station_sessions_host defa | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.11 | 71.81 | 115.71 | 150.22 |
| [c7e450d64](https://github.com/AFK-surf/monoid/commit/c7e450d64f82b277ec6a148fdba9a13a54ebeed7) fix(core): degrade malformed optional fields and l | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.11 | 71.81 | 115.71 | 150.22 |
| [bd970facb](https://github.com/AFK-surf/monoid/commit/bd970facbf0750a81b98b9274bf2ea6c41949498) fix(ui): persist Windows view logs and add player  | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.11 | 71.81 | 115.67 | 150.09 |
| [66f2d623c](https://github.com/AFK-surf/monoid/commit/66f2d623c304abfba7b4917a25475e2248097d21) fix(station,core): include card type on password_u | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.11 | 71.81 | 115.98 | 137.35 |
| [c6ff7a10b](https://github.com/AFK-surf/monoid/commit/c6ff7a10b199128d1a9034290753eff7f0cc5f8f) fix(mbui): prevent ghost web views when closing fu | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.11 | 71.81 | 115.84 | 141.78 |
| [d9cf76a8e](https://github.com/AFK-surf/monoid/commit/d9cf76a8ede71fb1b99af30e650c71a5626e7407) fix(cloud,station,pion): harden safe-mode multi-wo | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.11 | 71.81 | 115.84 | 134.52 |
| [9a5186c35](https://github.com/AFK-surf/monoid/commit/9a5186c3582f8b9baeb44a602fda257b1d5212fb) fix(ui,mbui): fix Windows WebView2 leaks and backg | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.11 | 71.81 | 115.84 | 134.52 |
| [c698989bb](https://github.com/AFK-surf/monoid/commit/c698989bb484d9a5a18bade4f652214246d8e2d9) feat(cloud,core,web): split full station and rig c | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.11 | 71.81 | 115.77 | 144.26 |
| [0d89768ef](https://github.com/AFK-surf/monoid/commit/0d89768efb6e7e72483f2c87604362c04130ca53) fix(station): pool X11 spare keycodes across text  | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.1 | 71.81 | 115.71 | 147.4 |
| [ad619dd55](https://github.com/AFK-surf/monoid/commit/ad619dd559e7a6fa9b5b0ae8fff2c8e2986b02ab) perf(ui): cull off-clip group instances in hosts a | 3.02 | 4.13 | 17.57 | 39.98 | 62.51 | 35.1 | 71.81 | 115.71 | 147.4 |
| [304267fcb](https://github.com/AFK-surf/monoid/commit/304267fcb89be18b045a1551674bf02c9e1d1129) fix(connects): cache remote name lookups and degra | 3.02 | 4.13 | 17.57 | 39.97 | 62.5 | 35.1 | 71.79 | 115.71 | 147.4 |
| [082179749](https://github.com/AFK-surf/monoid/commit/08217974967a8ede657b1128ec748f9fdd889716) fix(core-ts): drop forceExit in core-ts tests and  | 3.02 | 4.13 | 17.57 | 39.97 | 62.5 | 35.1 | 71.79 | 115.71 | 147.4 |
| [0d39e70b0](https://github.com/AFK-surf/monoid/commit/0d39e70b0427a8cc7e897862c5b3111e93a1073e) feat(client,mbui): add built-in Bitwarden vault pr | 3.02 | 4.13 | 17.57 | 39.98 | 62.5 | 35.1 | 71.79 | 115.84 | 135.69 |
| [4b29f5cfc](https://github.com/AFK-surf/monoid/commit/4b29f5cfc287e898af533aa1e44afe6222e3491f) fix(ui): create Metal inflight semaphore before ba | 3.01 | 4.12 | 17.51 | 39.82 | 62.31 | 34.96 | 71.61 | 113.58 | 139.07 |
| [5ae8d945f](https://github.com/AFK-surf/monoid/commit/5ae8d945f55c7dd138a9098fbc335832e250180c) fix(station): fix Linux/Windows FFmpeg H.264 probe | 3.01 | 4.12 | 17.51 | 39.82 | 62.31 | 34.96 | 71.61 | 113.87 | 126.32 |
| [653f465cb](https://github.com/AFK-surf/monoid/commit/653f465cb6097597700523ff064d1f1538baf69a) perf(station): eliminate temp B-tree sort in profi | 3.01 | 4.12 | 17.51 | 39.82 | 62.31 | 34.96 | 71.61 | 113.87 | 126.32 |
| [fa3b91d48](https://github.com/AFK-surf/monoid/commit/fa3b91d481a7dbfe6e889583243cefe7deed3bc1) fix(usage): aggregate multi-station workload from  | 3.01 | 4.12 | 17.51 | 39.82 | 62.31 | 34.96 | 71.61 | 113.87 | 126.32 |
| [397ea8e5c](https://github.com/AFK-surf/monoid/commit/397ea8e5cb1edf408fc37ca6aeb946766f58befd) feat(mbui): give a message's file link the file's  | 3.01 | 4.11 | 17.5 | 39.82 | 62.3 | 34.96 | 71.61 | 113.71 | 133.2 |
| [93a7ed097](https://github.com/AFK-surf/monoid/commit/93a7ed09737f206c6be8750fa7edd2fc1d46756b) perf(ui): offload Android URL launch IPC and cull  | 3.01 | 4.11 | 17.5 | 39.82 | 62.29 | 34.96 | 71.59 | 113.58 | 135.08 |
| [b74400873](https://github.com/AFK-surf/monoid/commit/b74400873d2a28253df54f6f3f0fc0815d3a5cd7) perf(core): cover named/namedMany chat lookups and | 3.01 | 4.11 | 17.5 | 39.82 | 62.29 | 34.96 | 71.59 | 113.58 | 135.08 |
| [c2d721ad8](https://github.com/AFK-surf/monoid/commit/c2d721ad8d768d5e3a85cea2c75a6534229c4785) ci: schedule mbui-android-sdk before mbui-ci and d | 3.01 | 4.11 | 17.5 | 39.82 | 62.29 | 34.96 | 71.59 | 113.69 | 132.92 |
| [585c3dd85](https://github.com/AFK-surf/monoid/commit/585c3dd8557b44e019ab317e641b1504a0669703) fix(station): stop thrashing between spent 99% sub | 3.01 | 4.11 | 17.5 | 39.82 | 62.29 | 34.96 | 71.59 | 114.03 | 127.24 |
| [744a09261](https://github.com/AFK-surf/monoid/commit/744a09261d71615e3beab3461d3914c41c936a24) fix(station): pace auto-archive backlog passes and | 3.01 | 4.11 | 17.5 | 39.82 | 62.29 | 34.96 | 71.59 | 114.03 | 127.24 |
| [a30a609da](https://github.com/AFK-surf/monoid/commit/a30a609daa1ada21b696991da6296d2004dc5aa1) feat(pion/app): land Wave 4A sfreplay/sfkept/sfapp | 3.01 | 4.11 | 17.5 | 39.82 | 62.29 | 34.96 | 71.59 | 114.03 | 127.24 |
| [a589d1236](https://github.com/AFK-surf/monoid/commit/a589d12360d6c275ba5eee1982353e88159769bb) fix(mesh): skip no-op SQLite writes for cached mes | 3.01 | 4.11 | 17.5 | 39.82 | 62.29 | 34.96 | 71.59 | 114.03 | 127.24 |
| [e73302dd5](https://github.com/AFK-surf/monoid/commit/e73302dd5daecb9e22a18ed10314e81f121a8917) fix(station): let unread stop holding idle chats a | 3.01 | 4.11 | 17.5 | 39.82 | 62.29 | 34.96 | 71.59 | 114.03 | 127.24 |
| [0d8e6bb69](https://github.com/AFK-surf/monoid/commit/0d8e6bb695e267a8b033c430acf721ae5dcf61f9) fix(mbui): keep model picker width stable across p | 3 | 4.11 | 17.5 | 39.82 | 62.29 | 34.96 | 71.59 | 114.18 | 138.83 |
| [ca60da9fb](https://github.com/AFK-surf/monoid/commit/ca60da9fbf0fa724a9196cb1cca35b519a344605) fix(ui): draw a GIF's later frames whole, without  | 3.01 | 4.11 | 17.5 | 39.81 | 62.29 | 34.95 | 71.59 | 113.61 | 134.72 |
| [027182012](https://github.com/AFK-surf/monoid/commit/0271820122a76766af1745d9ae09151f76aa5189) fix(station): ignore rest waits on background slow | 3.01 | 4.11 | 17.5 | 39.81 | 62.29 | 34.95 | 71.59 | 113.61 | 134.72 |
| [975b6faba](https://github.com/AFK-surf/monoid/commit/975b6fabad6cc5777cabd709fba1c75f7c9cd196) fix(station): read jobs' ends for collect and remo | 3.01 | 4.11 | 17.5 | 39.81 | 62.29 | 34.95 | 71.59 | 113.61 | 134.72 |
| [4bec4333a](https://github.com/AFK-surf/monoid/commit/4bec4333aa6e51e9d7ed4f8331bc5b5164f5232a) test(station): eliminate autoarchive startup race  | 3.01 | 4.11 | 17.5 | 39.81 | 62.29 | 34.95 | 71.59 | 113.61 | 134.72 |
| [8d63e9cd8](https://github.com/AFK-surf/monoid/commit/8d63e9cd84b30f6e67544ca0f97996b6ef4588cc) feat(pion/app): land Wave 3A pure-Pion app foundat | 3.01 | 4.11 | 17.5 | 39.81 | 62.29 | 34.95 | 71.59 | 113.61 | 134.72 |
| [0d0586926](https://github.com/AFK-surf/monoid/commit/0d0586926c8ffbbaeceb9bec11e7b80322a1b139) feat(mbui): redesign vault approval cards with sin | 3.01 | 4.11 | 17.5 | 39.81 | 62.29 | 34.95 | 71.59 | 113.61 | 134.72 |
| [d6ba26829](https://github.com/AFK-surf/monoid/commit/d6ba2682902b26bfea415cac47377d54e9bbbece) fix(station): move chats on a machine's own login  | 3.01 | 4.11 | 17.49 | 39.8 | 62.26 | 34.95 | 71.57 | 113.77 | 135.63 |
| [6b7323226](https://github.com/AFK-surf/monoid/commit/6b732322651787ad61ec675e6cda4f71186c71c9) fix(station): do not cache null grant adb servers  | 3.01 | 4.11 | 17.49 | 39.8 | 62.26 | 34.95 | 71.57 | 113.77 | 135.63 |

## Minimal framework baseline (`libs/ui` `demo`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [e5bb98729](https://github.com/AFK-surf/monoid/commit/e5bb9872980c45e93441e5aa3921dbb4e68730a6) fix(mbui,station): answer password_use cards with  | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 58.95 |
| [275dbd228](https://github.com/AFK-surf/monoid/commit/275dbd22885a66769108246da50af89694e340ad) fix(station-main): send Host on Pion S3 PUTs and s | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.05 |
| [6ad426c66](https://github.com/AFK-surf/monoid/commit/6ad426c66311f26871a8ef5ea1f088d42089c0af) feat(cloud,mesh,core,station): optimize relay quar | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.02 |
| [9c3d212db](https://github.com/AFK-surf/monoid/commit/9c3d212db8aec52a8eda4f3aa8956bb4441d982f) refactor(station-main): split daemon_core and whol | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.02 |
| [5eae74ca8](https://github.com/AFK-surf/monoid/commit/5eae74ca8e70c51bc3363186863693dc8dafa864) ci(pion): keep pionc's CAS per job and gate on the | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 58.92 |
| [fa5ed354a](https://github.com/AFK-surf/monoid/commit/fa5ed354aafa3289334835375511ceb83de272ef) refactor(station): make station_sessions_host defa | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 58.93 |
| [c7e450d64](https://github.com/AFK-surf/monoid/commit/c7e450d64f82b277ec6a148fdba9a13a54ebeed7) fix(core): degrade malformed optional fields and l | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.26 |
| [bd970facb](https://github.com/AFK-surf/monoid/commit/bd970facbf0750a81b98b9274bf2ea6c41949498) fix(ui): persist Windows view logs and add player  | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.25 |
| [66f2d623c](https://github.com/AFK-surf/monoid/commit/66f2d623c304abfba7b4917a25475e2248097d21) fix(station,core): include card type on password_u | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.21 |
| [c6ff7a10b](https://github.com/AFK-surf/monoid/commit/c6ff7a10b199128d1a9034290753eff7f0cc5f8f) fix(mbui): prevent ghost web views when closing fu | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 58.92 |
| [d9cf76a8e](https://github.com/AFK-surf/monoid/commit/d9cf76a8ede71fb1b99af30e650c71a5626e7407) fix(cloud,station,pion): harden safe-mode multi-wo | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 58.92 |
| [9a5186c35](https://github.com/AFK-surf/monoid/commit/9a5186c3582f8b9baeb44a602fda257b1d5212fb) fix(ui,mbui): fix Windows WebView2 leaks and backg | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.46 |
| [c698989bb](https://github.com/AFK-surf/monoid/commit/c698989bb484d9a5a18bade4f652214246d8e2d9) feat(cloud,core,web): split full station and rig c | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 58.85 |
| [0d89768ef](https://github.com/AFK-surf/monoid/commit/0d89768efb6e7e72483f2c87604362c04130ca53) fix(station): pool X11 spare keycodes across text  | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 59.02 |
| [ad619dd55](https://github.com/AFK-surf/monoid/commit/ad619dd559e7a6fa9b5b0ae8fff2c8e2986b02ab) perf(ui): cull off-clip group instances in hosts a | 0.6 | 0.79 | 3.08 | 4.12 | 7.65 | 2.27 | 6.41 | 58.95 |
| [304267fcb](https://github.com/AFK-surf/monoid/commit/304267fcb89be18b045a1551674bf02c9e1d1129) fix(connects): cache remote name lookups and degra | 0.6 | 0.79 | 3.08 | 4.11 | 7.64 | 2.27 | 6.41 | 58.95 |
| [082179749](https://github.com/AFK-surf/monoid/commit/08217974967a8ede657b1128ec748f9fdd889716) fix(core-ts): drop forceExit in core-ts tests and  | 0.6 | 0.79 | 3.08 | 4.11 | 7.64 | 2.27 | 6.41 | 59.18 |
| [0d39e70b0](https://github.com/AFK-surf/monoid/commit/0d39e70b0427a8cc7e897862c5b3111e93a1073e) feat(client,mbui): add built-in Bitwarden vault pr | 0.6 | 0.79 | 3.08 | 4.11 | 7.64 | 2.27 | 6.41 | 58.89 |
| [4b29f5cfc](https://github.com/AFK-surf/monoid/commit/4b29f5cfc287e898af533aa1e44afe6222e3491f) fix(ui): create Metal inflight semaphore before ba | 0.6 | 0.79 | 3.08 | 4.11 | 7.64 | 2.27 | 6.41 | 58.92 |
| [5ae8d945f](https://github.com/AFK-surf/monoid/commit/5ae8d945f55c7dd138a9098fbc335832e250180c) fix(station): fix Linux/Windows FFmpeg H.264 probe | 0.6 | 0.79 | 3.08 | 4.11 | 7.64 | 2.27 | 6.41 | 59.07 |
| [653f465cb](https://github.com/AFK-surf/monoid/commit/653f465cb6097597700523ff064d1f1538baf69a) perf(station): eliminate temp B-tree sort in profi | 0.6 | 0.79 | 3.08 | 4.11 | 7.64 | 2.27 | 6.41 | 59.16 |
| [fa3b91d48](https://github.com/AFK-surf/monoid/commit/fa3b91d481a7dbfe6e889583243cefe7deed3bc1) fix(usage): aggregate multi-station workload from  | 0.6 | 0.79 | 3.08 | 4.11 | 7.64 | 2.27 | 6.41 | 58.9 |
| [397ea8e5c](https://github.com/AFK-surf/monoid/commit/397ea8e5cb1edf408fc37ca6aeb946766f58befd) feat(mbui): give a message's file link the file's  | 0.6 | 0.79 | 3.08 | 4.1 | 7.64 | 2.27 | 6.41 | 58.92 |
| [93a7ed097](https://github.com/AFK-surf/monoid/commit/93a7ed09737f206c6be8750fa7edd2fc1d46756b) perf(ui): offload Android URL launch IPC and cull  | 0.6 | 0.79 | 3.08 | 4.11 | 7.64 | 2.27 | 6.41 | 59.13 |
| [b74400873](https://github.com/AFK-surf/monoid/commit/b74400873d2a28253df54f6f3f0fc0815d3a5cd7) perf(core): cover named/namedMany chat lookups and | 0.6 | 0.79 | 3.08 | 4.1 | 7.64 | 2.27 | 6.41 | 59.1 |
| [c2d721ad8](https://github.com/AFK-surf/monoid/commit/c2d721ad8d768d5e3a85cea2c75a6534229c4785) ci: schedule mbui-android-sdk before mbui-ci and d | 0.6 | 0.79 | 3.08 | 4.1 | 7.64 | 2.27 | 6.41 | 59 |
| [585c3dd85](https://github.com/AFK-surf/monoid/commit/585c3dd8557b44e019ab317e641b1504a0669703) fix(station): stop thrashing between spent 99% sub | 0.6 | 0.79 | 3.08 | 4.1 | 7.64 | 2.27 | 6.41 | 59.43 |
| [744a09261](https://github.com/AFK-surf/monoid/commit/744a09261d71615e3beab3461d3914c41c936a24) fix(station): pace auto-archive backlog passes and | 0.6 | 0.79 | 3.08 | 4.1 | 7.64 | 2.27 | 6.41 | 58.97 |
| [a30a609da](https://github.com/AFK-surf/monoid/commit/a30a609daa1ada21b696991da6296d2004dc5aa1) feat(pion/app): land Wave 4A sfreplay/sfkept/sfapp | 0.6 | 0.79 | 3.08 | 4.1 | 7.64 | 2.27 | 6.41 | 58.85 |
| [a589d1236](https://github.com/AFK-surf/monoid/commit/a589d12360d6c275ba5eee1982353e88159769bb) fix(mesh): skip no-op SQLite writes for cached mes | 0.6 | 0.79 | 3.08 | 4.1 | 7.64 | 2.27 | 6.41 | 58.75 |
| [e73302dd5](https://github.com/AFK-surf/monoid/commit/e73302dd5daecb9e22a18ed10314e81f121a8917) fix(station): let unread stop holding idle chats a | 0.6 | 0.79 | 3.08 | 4.1 | 7.64 | 2.27 | 6.41 | 58.72 |
| [0d8e6bb69](https://github.com/AFK-surf/monoid/commit/0d8e6bb695e267a8b033c430acf721ae5dcf61f9) fix(mbui): keep model picker width stable across p | 0.6 | 0.79 | 3.07 | 4.1 | 7.64 | 2.27 | 6.41 | 59.02 |
| [ca60da9fb](https://github.com/AFK-surf/monoid/commit/ca60da9fbf0fa724a9196cb1cca35b519a344605) fix(ui): draw a GIF's later frames whole, without  | 0.6 | 0.79 | 3.08 | 4.1 | 7.64 | 2.27 | 6.41 | 59.15 |
| [027182012](https://github.com/AFK-surf/monoid/commit/0271820122a76766af1745d9ae09151f76aa5189) fix(station): ignore rest waits on background slow | 0.6 | 0.79 | 3.07 | 4.1 | 7.64 | 2.27 | 6.41 | 58.89 |
| [975b6faba](https://github.com/AFK-surf/monoid/commit/975b6fabad6cc5777cabd709fba1c75f7c9cd196) fix(station): read jobs' ends for collect and remo | 0.6 | 0.79 | 3.07 | 4.1 | 7.64 | 2.27 | 6.41 | 58.77 |
| [4bec4333a](https://github.com/AFK-surf/monoid/commit/4bec4333aa6e51e9d7ed4f8331bc5b5164f5232a) test(station): eliminate autoarchive startup race  | 0.6 | 0.79 | 3.07 | 4.1 | 7.64 | 2.27 | 6.41 | 59.02 |
| [8d63e9cd8](https://github.com/AFK-surf/monoid/commit/8d63e9cd84b30f6e67544ca0f97996b6ef4588cc) feat(pion/app): land Wave 3A pure-Pion app foundat | 0.6 | 0.79 | 3.07 | 4.1 | 7.64 | 2.27 | 6.41 | 59.02 |
| [0d0586926](https://github.com/AFK-surf/monoid/commit/0d0586926c8ffbbaeceb9bec11e7b80322a1b139) feat(mbui): redesign vault approval cards with sin | 0.6 | 0.79 | 3.07 | 4.1 | 7.64 | 2.27 | 6.41 | 58.98 |
| [d6ba26829](https://github.com/AFK-surf/monoid/commit/d6ba2682902b26bfea415cac47377d54e9bbbece) fix(station): move chats on a machine's own login  | 0.6 | 0.79 | 3.07 | 4.1 | 7.64 | 2.27 | 6.41 | 59 |
| [6b7323226](https://github.com/AFK-surf/monoid/commit/6b732322651787ad61ec675e6cda4f71186c71c9) fix(station): do not cache null grant adb servers  | 0.6 | 0.79 | 3.07 | 4.1 | 7.64 | 2.27 | 6.41 | 59.11 |
