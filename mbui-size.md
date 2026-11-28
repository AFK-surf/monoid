# mbui's sizes and idle memory (MB), each main commit that built them

Written by .github/workflows/mbui-size.yml; every line in mbui-size.jsonl (bytes).

## Full app (`apps/mbui`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle | Android idle PSS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [c25fb8f62](https://github.com/AFK-surf/monoid/commit/c25fb8f625665f185a53c4f6544e50f1e417f462) fix(cloud): say why a socket's opening was refused | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 104.37 | 136.25 |
| [b8704c062](https://github.com/AFK-surf/monoid/commit/b8704c062d4a5600dcc1ad774d397c5769f304e3) feat(pion-station): add W17E-3A retry & compact st | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 104.37 | 136.25 |
| [e357675d5](https://github.com/AFK-surf/monoid/commit/e357675d5a2278d43eecb760c508aaa8dba8788e) feat(station): cache borrowed Copilot credentials  | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 104.37 | 136.25 |
| [3d72bcbb6](https://github.com/AFK-surf/monoid/commit/3d72bcbb607929cda3972ee381d05825b53dc988) feat(station-main): Wave 17E-1 wire all 8 Vault MC | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 104.37 | 136.25 |
| [0dc67fc40](https://github.com/AFK-surf/monoid/commit/0dc67fc4064bf45c6ce1aa60be98184c4f8e80ef) fix(station): post vault approval cards to home ch | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.84 | 137.56 |
| [179d55ea3](https://github.com/AFK-surf/monoid/commit/179d55ea3f7356611c486ed2dab7c9c57823cd91) fix(ci): cap macOS TCP connect timeout (keepinit=1 | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.84 | 137.56 |
| [5794ed056](https://github.com/AFK-surf/monoid/commit/5794ed0569afa34e98e04e57ef42f7670ebd8f60) fix(mbui): prevent negative left-drag coordinates  | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.56 | 131.04 |
| [efa29e31b](https://github.com/AFK-surf/monoid/commit/efa29e31b07456323e8e4e8a9f1771499b2e2f6e) fix(station): ask a rig's reads again once when it | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.56 | 131.04 |
| [0d504789e](https://github.com/AFK-surf/monoid/commit/0d504789e311bab731bfe956136296bd7980d2dd) refactor(mbui): annotate board_rail_default closur | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.56 | 131.04 |
| [1a791d516](https://github.com/AFK-surf/monoid/commit/1a791d51619dbc30ebff68c78cd08978abf94ae2) refactor(mbui): simplify iterators and hoist invar | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.56 | 131.04 |
| [9368eec17](https://github.com/AFK-surf/monoid/commit/9368eec174e3e7a53231e0aba467e354630ad070) chore(scripts): give scripts/side.sh move suite de | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.61 | 112.34 |
| [3ff199971](https://github.com/AFK-surf/monoid/commit/3ff19997143a331df663142bccbc2546744c5327) refactor(mbui): hoist invariant reads and simplify | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.74 | 118.11 |
| [94a5b9728](https://github.com/AFK-surf/monoid/commit/94a5b97280aa7ec730e3db48e0df1841d3c73767) perf(core): replace byte flatMap spreads with Uint | 2.74 | 3.72 | 15.43 | 38.52 | 59.57 | 33.77 | 69.06 | 103.6 | 135.11 |
| [92be89c03](https://github.com/AFK-surf/monoid/commit/92be89c034ea1bc12b4464c3a5fd084c2aab43d0) feat(station-main): wire device/screen/browser MCP | 2.74 | 3.72 | 15.43 | 38.52 | 59.57 | 33.77 | 69.06 | 103.6 | 135.11 |
| [cd9bea710](https://github.com/AFK-surf/monoid/commit/cd9bea710ec3962cc8e130f086d62c290593dad6) fix(cli): guard trailing argument slices in bin/st | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.7 | 130.13 |
| [a394ec41d](https://github.com/AFK-surf/monoid/commit/a394ec41db47ed51d1a5269f6d977c6d6e44728b) perf(core): combine said passes and index mine seq | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.7 | 130.13 |
| [e6de3d544](https://github.com/AFK-surf/monoid/commit/e6de3d544978c607e183a6447b40f60adad578b1) ci(scripts): include bin TypeScript files in ts_ro | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.7 | 130.13 |
| [546256e51](https://github.com/AFK-surf/monoid/commit/546256e51f492d8fd08fd4a8d3778407924acb7f) perf(cloud): batch feedbackOf queries and prefilte | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.7 | 130.13 |
| [f15c1b48b](https://github.com/AFK-surf/monoid/commit/f15c1b48b489d114894328d54adf3c6ca340e1a6) perf(cloud): reuse alike view across changed and v | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.7 | 130.13 |
| [b36540849](https://github.com/AFK-surf/monoid/commit/b36540849e22ddfc78085d85b6f90f63d3b22beb) perf(cloud): skip no-op storage writes and Directo | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.7 | 130.13 |
| [61f498278](https://github.com/AFK-surf/monoid/commit/61f498278d600851896ab5354143636d4d1e7a7b) perf(cloud): add SQLite indexes for hot Directory  | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.7 | 130.13 |
| [90c65ef4a](https://github.com/AFK-surf/monoid/commit/90c65ef4a7bf6a97695a910e98f370d1458d03e2) feat(pion-core): add PendingAuthConfirm, admitted_ | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.7 | 130.13 |
| [c09350c0b](https://github.com/AFK-surf/monoid/commit/c09350c0bc20bc276d00dd73d913c9319c8fb6b1) fix(cloud): match weak If-None-Match headers and c | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.7 | 130.13 |
| [02544a117](https://github.com/AFK-surf/monoid/commit/02544a11796d97f393e109172f7fd1d7a00a8d25) fix(install): stage unpacked release on data files | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.7 | 130.13 |
| [c4362f5f7](https://github.com/AFK-surf/monoid/commit/c4362f5f7427daa525820fb0d22fd5819a23c5b0) fix(station): preserve Slack ordered list numberin | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.7 | 130.13 |
| [e196a2778](https://github.com/AFK-surf/monoid/commit/e196a27789a9bbe5a84d0a6138ac178716863e7e) feat(station-main): wire 17 live updates, accounts | 2.74 | 3.72 | 15.43 | 38.52 | 59.56 | 33.77 | 69.06 | 103.68 | 120.63 |
| [258434e6d](https://github.com/AFK-surf/monoid/commit/258434e6dce28924e77455fce7222cb52a75add2) perf(core): open a leading chat without reading it | 2.74 | 3.71 | 15.4 | 38.51 | 59.55 | 33.76 | 69.05 | 103.94 | 133.96 |
| [063dabbb3](https://github.com/AFK-surf/monoid/commit/063dabbb3797b9316cac9754f27c8f27070ec32b) feat(station-pion): wire Wave 17D-1 all 11 Vault a | 2.74 | 3.71 | 15.4 | 38.51 | 59.55 | 33.76 | 69.05 | 103.94 | 133.96 |
| [27a53d081](https://github.com/AFK-surf/monoid/commit/27a53d08133b7af8b17d41ba87a702438f31b6e0) perf(ui): optimize bit-exact skia/svg rasterizatio | 2.74 | 3.71 | 15.4 | 38.51 | 59.55 | 33.76 | 69.05 | 103.94 | 133.96 |
| [32342a0a7](https://github.com/AFK-surf/monoid/commit/32342a0a73a0ed5cc0f278893c38ea669f96d735) fix(station): requeue unread steered inputs on tra | 2.74 | 3.71 | 15.4 | 38.51 | 59.55 | 33.76 | 69.05 | 103.94 | 133.96 |
| [6d17e28e2](https://github.com/AFK-surf/monoid/commit/6d17e28e27b1b2955d09c57cf9e05da77997c3d1) feat(station-main): wire 10 interactive call_ops a | 2.74 | 3.71 | 15.39 | 38.51 | 59.55 | 33.75 | 69.05 | 103.61 | 127.18 |
| [256a6e6f1](https://github.com/AFK-surf/monoid/commit/256a6e6f1a314819c4bec7734251b4fb3c483c93) fix(ui,mbui): soften scroll-edge .soft fade curve  | 2.74 | 3.71 | 15.39 | 38.51 | 59.55 | 33.75 | 69.05 | 103.61 | 127.18 |
| [2cc9a6279](https://github.com/AFK-surf/monoid/commit/2cc9a627904b345c85a1191d94d48af05f20cf35) fix(ui,mbui): align iOS 27 sheet grabber, modal ti | 2.74 | 3.71 | 15.39 | 38.51 | 59.55 | 33.75 | 69.05 | 103.61 | 127.18 |
| [cba4de5f0](https://github.com/AFK-surf/monoid/commit/cba4de5f05ca9a62bf03454d1637dd6f03937070) refactor(mbui): hoist invariant reads out of iter  | 2.74 | 3.71 | 15.39 | 38.51 | 59.55 | 33.75 | 69.05 | 103.61 | 127.18 |
| [f92fad1dc](https://github.com/AFK-surf/monoid/commit/f92fad1dc2a9440d7fa5fcd025153adba15080ec) feat(station-main): wire live stillfail-runner tur | 2.74 | 3.71 | 15.39 | 38.51 | 59.55 | 33.75 | 69.05 | 103.81 | 116.86 |
| [06568399d](https://github.com/AFK-surf/monoid/commit/06568399dea9bf9ddb45fc4ea64f1b7520be2459) fix(ci): keep staged handovers for put reruns and  | 2.74 | 3.71 | 15.39 | 38.51 | 59.55 | 33.75 | 69.05 | 103.81 | 116.86 |
| [b87c497ea](https://github.com/AFK-surf/monoid/commit/b87c497ea9240be77e404ac03ec66fe6457d8365) refactor(mbui): use named key structs for the last | 2.74 | 3.71 | 15.39 | 38.51 | 59.55 | 33.75 | 69.05 | 103.68 | 128.17 |
| [b87c497ea](https://github.com/AFK-surf/monoid/commit/b87c497ea9240be77e404ac03ec66fe6457d8365) refactor(mbui): use named key structs for the last | 2.74 | 3.71 | 15.39 | 38.51 | 59.55 | 33.75 | 69.03 | 103.65 | 122.94 |
| [2ad497b3a](https://github.com/AFK-surf/monoid/commit/2ad497b3a3ed3000712abba3bb4293702f546b8b) feat(pion-core): add account DB lifecycle, non-ree | 2.74 | 3.71 | 15.39 | 38.51 | 59.53 | 33.75 | 69.03 | 103.65 | 122.94 |
| [a6465c140](https://github.com/AFK-surf/monoid/commit/a6465c140f77b23adc174d21dcb75c3ffa02e42c) perf(ui): skip look-only withins passes and time t | 2.74 | 3.71 | 15.39 | 38.51 | 59.53 | 33.75 | 69.03 | 103.65 | 122.94 |

## Minimal framework baseline (`libs/ui` `demo`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [c25fb8f62](https://github.com/AFK-surf/monoid/commit/c25fb8f625665f185a53c4f6544e50f1e417f462) fix(cloud): say why a socket's opening was refused | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.64 |
| [b8704c062](https://github.com/AFK-surf/monoid/commit/b8704c062d4a5600dcc1ad774d397c5769f304e3) feat(pion-station): add W17E-3A retry & compact st | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.85 |
| [e357675d5](https://github.com/AFK-surf/monoid/commit/e357675d5a2278d43eecb760c508aaa8dba8788e) feat(station): cache borrowed Copilot credentials  | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.64 |
| [3d72bcbb6](https://github.com/AFK-surf/monoid/commit/3d72bcbb607929cda3972ee381d05825b53dc988) feat(station-main): Wave 17E-1 wire all 8 Vault MC | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 58.13 |
| [0dc67fc40](https://github.com/AFK-surf/monoid/commit/0dc67fc4064bf45c6ce1aa60be98184c4f8e80ef) fix(station): post vault approval cards to home ch | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.56 |
| [179d55ea3](https://github.com/AFK-surf/monoid/commit/179d55ea3f7356611c486ed2dab7c9c57823cd91) fix(ci): cap macOS TCP connect timeout (keepinit=1 | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.56 |
| [5794ed056](https://github.com/AFK-surf/monoid/commit/5794ed0569afa34e98e04e57ef42f7670ebd8f60) fix(mbui): prevent negative left-drag coordinates  | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.77 |
| [efa29e31b](https://github.com/AFK-surf/monoid/commit/efa29e31b07456323e8e4e8a9f1771499b2e2f6e) fix(station): ask a rig's reads again once when it | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.72 |
| [0d504789e](https://github.com/AFK-surf/monoid/commit/0d504789e311bab731bfe956136296bd7980d2dd) refactor(mbui): annotate board_rail_default closur | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.51 |
| [1a791d516](https://github.com/AFK-surf/monoid/commit/1a791d51619dbc30ebff68c78cd08978abf94ae2) refactor(mbui): simplify iterators and hoist invar | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.46 |
| [9368eec17](https://github.com/AFK-surf/monoid/commit/9368eec174e3e7a53231e0aba467e354630ad070) chore(scripts): give scripts/side.sh move suite de | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.75 |
| [3ff199971](https://github.com/AFK-surf/monoid/commit/3ff19997143a331df663142bccbc2546744c5327) refactor(mbui): hoist invariant reads and simplify | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.74 |
| [94a5b9728](https://github.com/AFK-surf/monoid/commit/94a5b97280aa7ec730e3db48e0df1841d3c73767) perf(core): replace byte flatMap spreads with Uint | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.89 |
| [92be89c03](https://github.com/AFK-surf/monoid/commit/92be89c034ea1bc12b4464c3a5fd084c2aab43d0) feat(station-main): wire device/screen/browser MCP | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.72 |
| [cd9bea710](https://github.com/AFK-surf/monoid/commit/cd9bea710ec3962cc8e130f086d62c290593dad6) fix(cli): guard trailing argument slices in bin/st | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.87 |
| [a394ec41d](https://github.com/AFK-surf/monoid/commit/a394ec41db47ed51d1a5269f6d977c6d6e44728b) perf(core): combine said passes and index mine seq | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.72 |
| [e6de3d544](https://github.com/AFK-surf/monoid/commit/e6de3d544978c607e183a6447b40f60adad578b1) ci(scripts): include bin TypeScript files in ts_ro | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.66 |
| [546256e51](https://github.com/AFK-surf/monoid/commit/546256e51f492d8fd08fd4a8d3778407924acb7f) perf(cloud): batch feedbackOf queries and prefilte | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.59 |
| [f15c1b48b](https://github.com/AFK-surf/monoid/commit/f15c1b48b489d114894328d54adf3c6ca340e1a6) perf(cloud): reuse alike view across changed and v | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.8 |
| [b36540849](https://github.com/AFK-surf/monoid/commit/b36540849e22ddfc78085d85b6f90f63d3b22beb) perf(cloud): skip no-op storage writes and Directo | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 65.03 |
| [61f498278](https://github.com/AFK-surf/monoid/commit/61f498278d600851896ab5354143636d4d1e7a7b) perf(cloud): add SQLite indexes for hot Directory  | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.87 |
| [90c65ef4a](https://github.com/AFK-surf/monoid/commit/90c65ef4a7bf6a97695a910e98f370d1458d03e2) feat(pion-core): add PendingAuthConfirm, admitted_ | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.56 |
| [c09350c0b](https://github.com/AFK-surf/monoid/commit/c09350c0bc20bc276d00dd73d913c9319c8fb6b1) fix(cloud): match weak If-None-Match headers and c | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.95 |
| [02544a117](https://github.com/AFK-surf/monoid/commit/02544a11796d97f393e109172f7fd1d7a00a8d25) fix(install): stage unpacked release on data files | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.82 |
| [c4362f5f7](https://github.com/AFK-surf/monoid/commit/c4362f5f7427daa525820fb0d22fd5819a23c5b0) fix(station): preserve Slack ordered list numberin | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.43 |
| [e196a2778](https://github.com/AFK-surf/monoid/commit/e196a27789a9bbe5a84d0a6138ac178716863e7e) feat(station-main): wire 17 live updates, accounts | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.72 |
| [258434e6d](https://github.com/AFK-surf/monoid/commit/258434e6dce28924e77455fce7222cb52a75add2) perf(core): open a leading chat without reading it | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.49 |
| [063dabbb3](https://github.com/AFK-surf/monoid/commit/063dabbb3797b9316cac9754f27c8f27070ec32b) feat(station-pion): wire Wave 17D-1 all 11 Vault a | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.8 |
| [27a53d081](https://github.com/AFK-surf/monoid/commit/27a53d08133b7af8b17d41ba87a702438f31b6e0) perf(ui): optimize bit-exact skia/svg rasterizatio | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.8 |
| [32342a0a7](https://github.com/AFK-surf/monoid/commit/32342a0a73a0ed5cc0f278893c38ea669f96d735) fix(station): requeue unread steered inputs on tra | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.67 |
| [6d17e28e2](https://github.com/AFK-surf/monoid/commit/6d17e28e27b1b2955d09c57cf9e05da77997c3d1) feat(station-main): wire 10 interactive call_ops a | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.77 |
| [256a6e6f1](https://github.com/AFK-surf/monoid/commit/256a6e6f1a314819c4bec7734251b4fb3c483c93) fix(ui,mbui): soften scroll-edge .soft fade curve  | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.75 |
| [2cc9a6279](https://github.com/AFK-surf/monoid/commit/2cc9a627904b345c85a1191d94d48af05f20cf35) fix(ui,mbui): align iOS 27 sheet grabber, modal ti | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.79 |
| [cba4de5f0](https://github.com/AFK-surf/monoid/commit/cba4de5f05ca9a62bf03454d1637dd6f03937070) refactor(mbui): hoist invariant reads out of iter  | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.95 |
| [f92fad1dc](https://github.com/AFK-surf/monoid/commit/f92fad1dc2a9440d7fa5fcd025153adba15080ec) feat(station-main): wire live stillfail-runner tur | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.75 |
| [06568399d](https://github.com/AFK-surf/monoid/commit/06568399dea9bf9ddb45fc4ea64f1b7520be2459) fix(ci): keep staged handovers for put reruns and  | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.87 |
| [b87c497ea](https://github.com/AFK-surf/monoid/commit/b87c497ea9240be77e404ac03ec66fe6457d8365) refactor(mbui): use named key structs for the last | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.72 |
| [b87c497ea](https://github.com/AFK-surf/monoid/commit/b87c497ea9240be77e404ac03ec66fe6457d8365) refactor(mbui): use named key structs for the last | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.82 |
| [2ad497b3a](https://github.com/AFK-surf/monoid/commit/2ad497b3a3ed3000712abba3bb4293702f546b8b) feat(pion-core): add account DB lifecycle, non-ree | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.82 |
| [a6465c140](https://github.com/AFK-surf/monoid/commit/a6465c140f77b23adc174d21dcb75c3ffa02e42c) perf(ui): skip look-only withins passes and time t | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.82 |
