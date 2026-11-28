# mbui's sizes and idle memory (MB), each main commit that built them

Written by .github/workflows/mbui-size.yml; every line in mbui-size.jsonl (bytes).

## Full app (`apps/mbui`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle | Android idle PSS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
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
| [fe3eb8bd3](https://github.com/AFK-surf/monoid/commit/fe3eb8bd393f0c5b1b63dfc5889419585157fe9c) feat(mbui,core): add personal and workspace scope  | 2.76 | 3.74 | 15.52 | 38.64 | 59.9 | 33.88 | 69.36 | 105.37 | 124.14 |
| [845143c1b](https://github.com/AFK-surf/monoid/commit/845143c1b693cfb91f62c6734bfeb17a90500bd4) feat(usage): add synchronized concurrency and mach | 2.76 | 3.74 | 15.52 | 38.64 | 59.89 | 33.82 | 69.24 | 104.78 | 106.7 |
| [77b735672](https://github.com/AFK-surf/monoid/commit/77b73567245d4554b6100035fc9b31e0c2700cb3) [Wave 17H] Implement share.lend and eliminate defa | 2.75 | 3.73 | 15.48 | 38.59 | 59.74 | 33.82 | 69.24 | 104.78 | 131.49 |
| [df641787c](https://github.com/AFK-surf/monoid/commit/df641787cef5213b627b09cce6a26535e7589ad4) feat(ui,mbui): add liquid glass chat bubble with c | 2.75 | 3.73 | 15.48 | 38.59 | 59.74 | 33.82 | 69.24 | 104.78 | 131.49 |
| [ee517d01d](https://github.com/AFK-surf/monoid/commit/ee517d01d5c267046e898c2b7ef86f0a1be1491b) feat(pion/station-main): implement Accounts quota, | 2.75 | 3.73 | 15.47 | 38.56 | 59.67 | 33.8 | 69.16 | 103.86 | 132.28 |
| [2961ca8fb](https://github.com/AFK-surf/monoid/commit/2961ca8fb81ec357c67736f9d590b9696b3c66d9) feat(station): add Pion inbound peer RPCs for sess | 2.75 | 3.73 | 15.47 | 38.56 | 59.67 | 33.8 | 69.16 | 103.86 | 132.28 |
| [fc39f6f94](https://github.com/AFK-surf/monoid/commit/fc39f6f94d95a86acb3779b82920e5a736b261b1) fix(station): let go of left subagent transcripts  | 2.75 | 3.73 | 15.47 | 38.56 | 59.67 | 33.8 | 69.16 | 103.86 | 132.28 |
| [7b3833a15](https://github.com/AFK-surf/monoid/commit/7b3833a156d770b972886f3ebb3331b317b554e0) fix(ui,mbui): intersect section-slot and horizonta | 2.75 | 3.73 | 15.47 | 38.56 | 59.67 | 33.8 | 69.16 | 103.76 | 130.64 |
| [ec4d6dc71](https://github.com/AFK-surf/monoid/commit/ec4d6dc71514d3a6f63e5496e96d8eb94b628a72) fix(vault): guide untrusted devices on secret card | 2.75 | 3.72 | 15.46 | 38.55 | 59.65 | 33.8 | 69.13 | 103.86 | 135.39 |
| [b88664a92](https://github.com/AFK-surf/monoid/commit/b88664a92832a540fb9674d808c024ab89afc996) fix(pion-station): pool outbound peer connections, | 2.75 | 3.72 | 15.46 | 38.55 | 59.65 | 33.8 | 69.13 | 103.86 | 135.39 |
| [dbcfd4d30](https://github.com/AFK-surf/monoid/commit/dbcfd4d304257f487743e999f28895c8eb7d4b6c) fix(pion-station): buffer 0-RTT stillfail/admin/1  | 2.75 | 3.72 | 15.46 | 38.55 | 59.65 | 33.77 | 69.08 | 103.74 | 133.7 |
| [44e7dbe88](https://github.com/AFK-surf/monoid/commit/44e7dbe88c780011d420c672861f59bbb6708871) feat(mbui): add vault setup confirmations and reco | 2.75 | 3.72 | 15.46 | 38.55 | 59.65 | 33.77 | 69.08 | 103.74 | 133.7 |
| [363fc8432](https://github.com/AFK-surf/monoid/commit/363fc84324e0f25d0bc1af2da1aed149db96563f) feat(profiles): add API key priority ordering and  | 2.75 | 3.72 | 15.46 | 38.55 | 59.65 | 33.77 | 69.08 | 103.74 | 133.7 |
| [a1f7b1835](https://github.com/AFK-surf/monoid/commit/a1f7b1835186e5e990e93f783afa8935bd3aad53) feat(station): wire Managed MCP runtime and reload | 2.74 | 3.72 | 15.44 | 38.53 | 59.57 | 33.77 | 69.08 | 103.74 | 130.96 |
| [acada4f9e](https://github.com/AFK-surf/monoid/commit/acada4f9ede633c81d437acf733dc7ba12e43f1c) fix(pion-station): normalize failed turn details a | 2.74 | 3.72 | 15.44 | 38.53 | 59.57 | 33.77 | 69.08 | 103.74 | 130.96 |
| [beb4014d4](https://github.com/AFK-surf/monoid/commit/beb4014d4fc4f11b437c6bae74842cc5a52f1250) fix(mesh): skip old-lane peers in browser leaf con | 2.74 | 3.72 | 15.44 | 38.53 | 59.57 | 33.77 | 69.08 | 103.74 | 130.96 |
| [287b99ed1](https://github.com/AFK-surf/monoid/commit/287b99ed1daf4fbbf0ec33358624d3c1947995bd) fix(station): scope non-safe-mode personalVaultLoc | 2.74 | 3.72 | 15.44 | 38.53 | 59.57 | 33.77 | 69.08 | 103.73 | 136.04 |
| [450401119](https://github.com/AFK-surf/monoid/commit/450401119148ae34a6dbb31db860ceda696607eb) refactor(mbui): use injective string key for share | 2.74 | 3.72 | 15.44 | 38.53 | 59.57 | 33.77 | 69.08 | 103.73 | 136.04 |
| [beae66c55](https://github.com/AFK-surf/monoid/commit/beae66c551a77b39687fa1f306293a794680a3e0) fix(ui,mbui): unify dark liquid glass across video | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.08 | 103.73 | 133.68 |
| [952a38e20](https://github.com/AFK-surf/monoid/commit/952a38e20adf2bea350324f39ab69bc3f414483d) fix(station): record synced snapshot in follow_way | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.78 | 133.03 |
| [1509d11ba](https://github.com/AFK-surf/monoid/commit/1509d11ba29961d1232a0f25e9747560481c6e14) fix(station): keep the readings of transcripts put | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.78 | 133.03 |
| [3f702b0f0](https://github.com/AFK-surf/monoid/commit/3f702b0f0cfe225781860d0eb7949ed810afb9c6) feat(station): host machine role cache upkeep, nes | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.78 | 133.03 |
| [e9a361166](https://github.com/AFK-surf/monoid/commit/e9a361166cd20df039ba0b9c80bfa7f4ca2ba38a) feat(station): keep Claude Code's temporary files  | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.78 | 133.03 |

## Minimal framework baseline (`libs/ui` `demo`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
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
| [fe3eb8bd3](https://github.com/AFK-surf/monoid/commit/fe3eb8bd393f0c5b1b63dfc5889419585157fe9c) feat(mbui,core): add personal and workspace scope  | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.84 |
| [845143c1b](https://github.com/AFK-surf/monoid/commit/845143c1b693cfb91f62c6734bfeb17a90500bd4) feat(usage): add synchronized concurrency and mach | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 59.36 |
| [77b735672](https://github.com/AFK-surf/monoid/commit/77b73567245d4554b6100035fc9b31e0c2700cb3) [Wave 17H] Implement share.lend and eliminate defa | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.66 |
| [df641787c](https://github.com/AFK-surf/monoid/commit/df641787cef5213b627b09cce6a26535e7589ad4) feat(ui,mbui): add liquid glass chat bubble with c | 0.6 | 0.78 | 3.04 | 4.07 | 7.57 | 2.24 | 6.34 | 58.84 |
| [ee517d01d](https://github.com/AFK-surf/monoid/commit/ee517d01d5c267046e898c2b7ef86f0a1be1491b) feat(pion/station-main): implement Accounts quota, | 0.6 | 0.78 | 3.04 | 4.07 | 7.56 | 2.24 | 6.33 | 57.61 |
| [2961ca8fb](https://github.com/AFK-surf/monoid/commit/2961ca8fb81ec357c67736f9d590b9696b3c66d9) feat(station): add Pion inbound peer RPCs for sess | 0.6 | 0.78 | 3.04 | 4.07 | 7.56 | 2.24 | 6.33 | 57.95 |
| [fc39f6f94](https://github.com/AFK-surf/monoid/commit/fc39f6f94d95a86acb3779b82920e5a736b261b1) fix(station): let go of left subagent transcripts  | 0.6 | 0.78 | 3.04 | 4.07 | 7.56 | 2.24 | 6.33 | 57.89 |
| [7b3833a15](https://github.com/AFK-surf/monoid/commit/7b3833a156d770b972886f3ebb3331b317b554e0) fix(ui,mbui): intersect section-slot and horizonta | 0.6 | 0.78 | 3.04 | 4.07 | 7.56 | 2.24 | 6.33 | 57.66 |
| [ec4d6dc71](https://github.com/AFK-surf/monoid/commit/ec4d6dc71514d3a6f63e5496e96d8eb94b628a72) fix(vault): guide untrusted devices on secret card | 0.6 | 0.78 | 3.04 | 4.07 | 7.56 | 2.24 | 6.33 | 57.75 |
| [b88664a92](https://github.com/AFK-surf/monoid/commit/b88664a92832a540fb9674d808c024ab89afc996) fix(pion-station): pool outbound peer connections, | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.89 |
| [dbcfd4d30](https://github.com/AFK-surf/monoid/commit/dbcfd4d304257f487743e999f28895c8eb7d4b6c) fix(pion-station): buffer 0-RTT stillfail/admin/1  | 0.59 | 0.78 | 3.04 | 4.07 | 7.56 | 2.24 | 6.33 | 57.8 |
| [44e7dbe88](https://github.com/AFK-surf/monoid/commit/44e7dbe88c780011d420c672861f59bbb6708871) feat(mbui): add vault setup confirmations and reco | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.54 |
| [363fc8432](https://github.com/AFK-surf/monoid/commit/363fc84324e0f25d0bc1af2da1aed149db96563f) feat(profiles): add API key priority ordering and  | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.67 |
| [a1f7b1835](https://github.com/AFK-surf/monoid/commit/a1f7b1835186e5e990e93f783afa8935bd3aad53) feat(station): wire Managed MCP runtime and reload | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.72 |
| [acada4f9e](https://github.com/AFK-surf/monoid/commit/acada4f9ede633c81d437acf733dc7ba12e43f1c) fix(pion-station): normalize failed turn details a | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.69 |
| [beb4014d4](https://github.com/AFK-surf/monoid/commit/beb4014d4fc4f11b437c6bae74842cc5a52f1250) fix(mesh): skip old-lane peers in browser leaf con | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.75 |
| [287b99ed1](https://github.com/AFK-surf/monoid/commit/287b99ed1daf4fbbf0ec33358624d3c1947995bd) fix(station): scope non-safe-mode personalVaultLoc | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.89 |
| [450401119](https://github.com/AFK-surf/monoid/commit/450401119148ae34a6dbb31db860ceda696607eb) refactor(mbui): use injective string key for share | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.61 |
| [beae66c55](https://github.com/AFK-surf/monoid/commit/beae66c551a77b39687fa1f306293a794680a3e0) fix(ui,mbui): unify dark liquid glass across video | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.59 |
| [952a38e20](https://github.com/AFK-surf/monoid/commit/952a38e20adf2bea350324f39ab69bc3f414483d) fix(station): record synced snapshot in follow_way | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.72 |
| [1509d11ba](https://github.com/AFK-surf/monoid/commit/1509d11ba29961d1232a0f25e9747560481c6e14) fix(station): keep the readings of transcripts put | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.77 |
| [3f702b0f0](https://github.com/AFK-surf/monoid/commit/3f702b0f0cfe225781860d0eb7949ed810afb9c6) feat(station): host machine role cache upkeep, nes | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 58.08 |
| [e9a361166](https://github.com/AFK-surf/monoid/commit/e9a361166cd20df039ba0b9c80bfa7f4ca2ba38a) feat(station): keep Claude Code's temporary files  | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 58.49 |
