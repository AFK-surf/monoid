# mbui's sizes and idle memory (MB), each main commit that built them

Written by .github/workflows/mbui-size.yml; every line in mbui-size.jsonl (bytes).

## Full app (`apps/mbui`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle | Android idle PSS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [287b99ed1](https://github.com/AFK-surf/monoid/commit/287b99ed1daf4fbbf0ec33358624d3c1947995bd) fix(station): scope non-safe-mode personalVaultLoc | 2.74 | 3.72 | 15.44 | 38.53 | 59.57 | 33.77 | 69.08 | 103.73 | 136.04 |
| [450401119](https://github.com/AFK-surf/monoid/commit/450401119148ae34a6dbb31db860ceda696607eb) refactor(mbui): use injective string key for share | 2.74 | 3.72 | 15.44 | 38.53 | 59.57 | 33.77 | 69.08 | 103.73 | 136.04 |
| [beae66c55](https://github.com/AFK-surf/monoid/commit/beae66c551a77b39687fa1f306293a794680a3e0) fix(ui,mbui): unify dark liquid glass across video | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.08 | 103.73 | 133.68 |
| [952a38e20](https://github.com/AFK-surf/monoid/commit/952a38e20adf2bea350324f39ab69bc3f414483d) fix(station): record synced snapshot in follow_way | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.78 | 133.03 |
| [1509d11ba](https://github.com/AFK-surf/monoid/commit/1509d11ba29961d1232a0f25e9747560481c6e14) fix(station): keep the readings of transcripts put | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.78 | 133.03 |
| [3f702b0f0](https://github.com/AFK-surf/monoid/commit/3f702b0f0cfe225781860d0eb7949ed810afb9c6) feat(station): host machine role cache upkeep, nes | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.78 | 133.03 |
| [e9a361166](https://github.com/AFK-surf/monoid/commit/e9a361166cd20df039ba0b9c80bfa7f4ca2ba38a) feat(station): keep Claude Code's temporary files  | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.78 | 133.03 |
| [a07360687](https://github.com/AFK-surf/monoid/commit/a073606872b037161a4a79377854f02d5127cfc6) docs(releases): 0.1.11925 stable notes (#9248) | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.78 | 133.03 |
| [ccf241265](https://github.com/AFK-surf/monoid/commit/ccf2412654bb5419e3278000ff75894f5a7449f5) ci(mbui): speed up replay-build and app pkgs on re | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.78 | 133.03 |
| [30b830f89](https://github.com/AFK-surf/monoid/commit/30b830f89ea18f603d1536241d205dc38e760d3a) fix(cloud): ask a refresh and a session's logout o | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.78 | 133.03 |
| [3f397069d](https://github.com/AFK-surf/monoid/commit/3f397069d32495b4c88172103591344ecedffc61) fix(core): clean up unsettled #pictures entry when | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.78 | 133.03 |
| [fb10c35c5](https://github.com/AFK-surf/monoid/commit/fb10c35c5b4cff47e059b7ac160254c801d6b5e2) fix(web): prevent suspended CoreClient from reconn | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.7 | 136.01 |
| [197dd581f](https://github.com/AFK-surf/monoid/commit/197dd581f1899ffb3558674602084753d91e01bd) feat(station): pack the runtime sessions a live ch | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.68 | 132.25 |
| [44872b80a](https://github.com/AFK-surf/monoid/commit/44872b80a4b3551a19b005d76a5f9734e95ea3b8) fix(cloud): return 4xx instead of 500 on malformed | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.65 | 129.04 |
| [54ca3bb00](https://github.com/AFK-surf/monoid/commit/54ca3bb007aced6a604839ee3af815284115891f) fix(station): keep mesh control reads from waiting | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.65 | 129.04 |
| [4aea5e67e](https://github.com/AFK-surf/monoid/commit/4aea5e67e3a9184e63cd82c656bae08e284f700b) fix(cloud): bound outbox SQL parameters in Directo | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.65 | 129.04 |
| [c97d49e05](https://github.com/AFK-surf/monoid/commit/c97d49e05cf021d3516201d72e72e8eafffd1da7) fix(core): handle Windows drives, case-insensitive | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.65 | 129.04 |
| [269c4cba6](https://github.com/AFK-surf/monoid/commit/269c4cba638fbfdaa84cbe18f129aaccf48c7265) fix(ci): strip blank-line Co-authored-by footer in | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.65 | 129.04 |
| [ea56d045a](https://github.com/AFK-surf/monoid/commit/ea56d045a4bcdd8950b5a445dc17d3d004dd2e24) perf(core): batch existing thread reads in Session | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.65 | 129.04 |
| [4ee46737d](https://github.com/AFK-surf/monoid/commit/4ee46737d0e6135701ee52deb16676ca6d5d7a37) fix(station): clone carried subagent transcripts i | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.65 | 129.04 |
| [96aa3efa5](https://github.com/AFK-surf/monoid/commit/96aa3efa50a270159dde58e467fc564fd3e1ab46) refactor(mbui): annotate closure param in stillfai | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.65 | 129.04 |
| [832d7566c](https://github.com/AFK-surf/monoid/commit/832d7566c4a04c027a40ea2c25afe0514a2f9d08) feat(station-main): durable projects.rename/merge, | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.47 | 115.71 |
| [c57d728ef](https://github.com/AFK-surf/monoid/commit/c57d728ef180815d364170eefb5ad888d92ee2d5) perf(core): restore O(1) zero-parse wire-identity  | 2.75 | 3.72 | 15.44 | 38.53 | 59.59 | 33.77 | 69.06 | 103.78 | 127.75 |
| [06b51f973](https://github.com/AFK-surf/monoid/commit/06b51f9732f0ca4a02f08024378c4d36c4104483) fix(ui): make DampedDrag::progress react to set_bo | 2.75 | 3.72 | 15.44 | 38.52 | 59.58 | 33.77 | 69.06 | 103.86 | 132.08 |
| [f63964755](https://github.com/AFK-surf/monoid/commit/f63964755b57017d891c9d6527821d2243a70c2f) fix(core): guard missing profile name and empty ru | 2.75 | 3.72 | 15.44 | 38.52 | 59.58 | 33.77 | 69.06 | 103.86 | 132.08 |
| [1716f7bf6](https://github.com/AFK-surf/monoid/commit/1716f7bf6814b902915335c2b50a7f2ef0d5f700) feat(station-main): wire updates.install/wait, cop | 2.75 | 3.72 | 15.44 | 38.52 | 59.58 | 33.77 | 69.06 | 103.86 | 132.08 |
| [76a2d2766](https://github.com/AFK-surf/monoid/commit/76a2d27662fc179e5453cfea5da4ebfbd5294013) fix(ui): tighten swipe axis lock and delay touch p | 2.75 | 3.72 | 15.44 | 38.52 | 59.58 | 33.77 | 69.06 | 103.86 | 132.08 |
| [991b129c3](https://github.com/AFK-surf/monoid/commit/991b129c3bffe8991470b2dfe4d2efd50fc393e8) refactor(mbui): use named ShareChatKey, explicit l | 2.74 | 3.72 | 15.43 | 38.52 | 59.57 | 33.77 | 69.06 | 103.91 | 126.11 |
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

## Minimal framework baseline (`libs/ui` `demo`)

| commit | web app.js br | gzip | raw | APK | libmbui.so | Mac zip | Mac program | Mac idle |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [287b99ed1](https://github.com/AFK-surf/monoid/commit/287b99ed1daf4fbbf0ec33358624d3c1947995bd) fix(station): scope non-safe-mode personalVaultLoc | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.89 |
| [450401119](https://github.com/AFK-surf/monoid/commit/450401119148ae34a6dbb31db860ceda696607eb) refactor(mbui): use injective string key for share | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.61 |
| [beae66c55](https://github.com/AFK-surf/monoid/commit/beae66c551a77b39687fa1f306293a794680a3e0) fix(ui,mbui): unify dark liquid glass across video | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.59 |
| [952a38e20](https://github.com/AFK-surf/monoid/commit/952a38e20adf2bea350324f39ab69bc3f414483d) fix(station): record synced snapshot in follow_way | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.72 |
| [1509d11ba](https://github.com/AFK-surf/monoid/commit/1509d11ba29961d1232a0f25e9747560481c6e14) fix(station): keep the readings of transcripts put | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.77 |
| [3f702b0f0](https://github.com/AFK-surf/monoid/commit/3f702b0f0cfe225781860d0eb7949ed810afb9c6) feat(station): host machine role cache upkeep, nes | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 58.08 |
| [e9a361166](https://github.com/AFK-surf/monoid/commit/e9a361166cd20df039ba0b9c80bfa7f4ca2ba38a) feat(station): keep Claude Code's temporary files  | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 58.49 |
| [a07360687](https://github.com/AFK-surf/monoid/commit/a073606872b037161a4a79377854f02d5127cfc6) docs(releases): 0.1.11925 stable notes (#9248) | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.62 |
| [ccf241265](https://github.com/AFK-surf/monoid/commit/ccf2412654bb5419e3278000ff75894f5a7449f5) ci(mbui): speed up replay-build and app pkgs on re | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.59 |
| [30b830f89](https://github.com/AFK-surf/monoid/commit/30b830f89ea18f603d1536241d205dc38e760d3a) fix(cloud): ask a refresh and a session's logout o | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.67 |
| [3f397069d](https://github.com/AFK-surf/monoid/commit/3f397069d32495b4c88172103591344ecedffc61) fix(core): clean up unsettled #pictures entry when | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 58 |
| [fb10c35c5](https://github.com/AFK-surf/monoid/commit/fb10c35c5b4cff47e059b7ac160254c801d6b5e2) fix(web): prevent suspended CoreClient from reconn | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.62 |
| [197dd581f](https://github.com/AFK-surf/monoid/commit/197dd581f1899ffb3558674602084753d91e01bd) feat(station): pack the runtime sessions a live ch | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.82 |
| [44872b80a](https://github.com/AFK-surf/monoid/commit/44872b80a4b3551a19b005d76a5f9734e95ea3b8) fix(cloud): return 4xx instead of 500 on malformed | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.57 |
| [54ca3bb00](https://github.com/AFK-surf/monoid/commit/54ca3bb007aced6a604839ee3af815284115891f) fix(station): keep mesh control reads from waiting | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.66 |
| [4aea5e67e](https://github.com/AFK-surf/monoid/commit/4aea5e67e3a9184e63cd82c656bae08e284f700b) fix(cloud): bound outbox SQL parameters in Directo | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.71 |
| [c97d49e05](https://github.com/AFK-surf/monoid/commit/c97d49e05cf021d3516201d72e72e8eafffd1da7) fix(core): handle Windows drives, case-insensitive | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.8 |
| [269c4cba6](https://github.com/AFK-surf/monoid/commit/269c4cba638fbfdaa84cbe18f129aaccf48c7265) fix(ci): strip blank-line Co-authored-by footer in | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.49 |
| [ea56d045a](https://github.com/AFK-surf/monoid/commit/ea56d045a4bcdd8950b5a445dc17d3d004dd2e24) perf(core): batch existing thread reads in Session | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.49 |
| [4ee46737d](https://github.com/AFK-surf/monoid/commit/4ee46737d0e6135701ee52deb16676ca6d5d7a37) fix(station): clone carried subagent transcripts i | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.62 |
| [96aa3efa5](https://github.com/AFK-surf/monoid/commit/96aa3efa50a270159dde58e467fc564fd3e1ab46) refactor(mbui): annotate closure param in stillfai | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.89 |
| [832d7566c](https://github.com/AFK-surf/monoid/commit/832d7566c4a04c027a40ea2c25afe0514a2f9d08) feat(station-main): durable projects.rename/merge, | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.71 |
| [c57d728ef](https://github.com/AFK-surf/monoid/commit/c57d728ef180815d364170eefb5ad888d92ee2d5) perf(core): restore O(1) zero-parse wire-identity  | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.62 |
| [06b51f973](https://github.com/AFK-surf/monoid/commit/06b51f9732f0ca4a02f08024378c4d36c4104483) fix(ui): make DampedDrag::progress react to set_bo | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.93 |
| [f63964755](https://github.com/AFK-surf/monoid/commit/f63964755b57017d891c9d6527821d2243a70c2f) fix(core): guard missing profile name and empty ru | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.79 |
| [1716f7bf6](https://github.com/AFK-surf/monoid/commit/1716f7bf6814b902915335c2b50a7f2ef0d5f700) feat(station-main): wire updates.install/wait, cop | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.59 |
| [76a2d2766](https://github.com/AFK-surf/monoid/commit/76a2d27662fc179e5453cfea5da4ebfbd5294013) fix(ui): tighten swipe axis lock and delay touch p | 0.59 | 0.78 | 3.04 | 4.06 | 7.55 | 2.23 | 6.33 | 57.74 |
| [991b129c3](https://github.com/AFK-surf/monoid/commit/991b129c3bffe8991470b2dfe4d2efd50fc393e8) refactor(mbui): use named ShareChatKey, explicit l | 0.59 | 0.78 | 3.03 | 4.06 | 7.54 | 2.23 | 6.31 | 57.74 |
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
