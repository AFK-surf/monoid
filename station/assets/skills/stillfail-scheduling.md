---
name: stillfail-scheduling
description: "Read or change a workspace's scheduling policy (调度策略) with scheduling_policy: which station new chats, tasks and turns' accounts go to. Read it when someone asks where work runs or wants it changed (编译都放 Linux 那台, 这台别再接新对话, 恢复默认分配, 把刚才的策略撤回), before you propose anything."
---

# The scheduling policy

One policy a workspace, kept by all its stations. You propose; an owner or admin confirms on a card in the app. You
cannot confirm for them, and there is no other way in: never ask for a token or write the station's files instead.

## The way

1. `scheduling_policy {action: "read"}`: the policy with its `hash`, the stations with what a rule can tell them by
   (labels, os, arch, egress group), and `defaultPolicy` where the workspace keeps none in force. With `canPropose` false nobody here can confirm a change:
   say `whyNot` and stop.
2. Copy the whole policy and change only what was asked. With none kept (`policy` null) start from `defaultPolicy`. With
   one turned off, start from the policy itself with `mode` "enforce" and say in the chat that its other rules come back
   too.
3. `scheduling_policy {action: "propose", policy, hash, note}`. The station compares now and after on the live stations
   and writes the card itself; `note` is your one sentence, shown as yours. Say in the chat what will change, and end
   with need_human. You are told what they chose.

Ask first only where the words leave a real choice (which station "那台" is, what happens when it is full). Say the
consequence nobody asked about: a station that is alone in its pool takes no work while it is offline.

## A policy

`{version: 1, mode, pools, rules, ...}`. An unknown field is refused, so copy names from what you read.

- **mode**: `enforce`. `shadow` (only compared, places nothing) only when they ask for a trial (先试运行). `off`: back to
  the default.
- **pools**: `{name, labels}`, `{name, expr}` or `{name, members}`. Prefer what stays true as stations come and go:
  labels, then `expr` (`"target.os == 'linux'"`; os is `linux`, `darwin` or `win32`), and `members` (station ids) only when they mean that
  very machine.
- **rules**: the first whose `match` fits decides. `match` narrows by lists: `kind` (`chat_placement` a new chat,
  `compute_task` a station_task naming no station, `turn_account_route` the account a turn runs on, `session_handoff` a chat going on at another station once its
  account runs out; closing it is allowed, and the card says so),
  `source` (`chat`, `connect`), `connectId`, `runtime`, `model`, `project`, `requester`. Put a narrow rule before the wide
  one, and keep a wide last rule for each kind.
- **tiers** of a rule: tried in order, each with a `pool` ("" for any) or a `split` by weight, `allowSleeping`,
  `constraints`. `spilloverOn` says what moves on to the next tier: `any`, `offline`, `capacity`, `circuit_open`,
  `no_candidate`. "满了再用 Mac" is a second tier with `spilloverOn: ["capacity"]`; add `offline` unless they want work to
  wait for the first.
- **accountPolicies**, **fairShare**, **accountResilience**, **scorers**: leave as read unless asked.

## Often asked

- "编译都放 Linux 那台，满了再用 Mac": a rule for `compute_task` with a Linux tier, then a Mac tier.
- "这台别再接新对话": its pool leaves that station out in `chat_placement` rules, not in `turn_account_route` (chats
  already there go on running there).
- "恢复默认" / "停用策略": the policy as it is with `mode` "off". "撤回刚才的改动": `{action: "revert"}`: the policy this station kept
  before. Each station remembers its own, so one that was offline may know an older one: say what the card says will change.

## When it is refused or void

- Refused for leaving something with nowhere to run: no card was posted. Read which work it names, add a tier or widen
  a pool, and propose again; do not propose the same thing in `shadow` to get around it.
- "changed since you read it": read again and make the change on what stands now, never on your old copy.
- A card is void after a day, when the policy is changed another way, or when you propose again. `cancel` withdraws it.
- Declined: ask what they would rather have; do not propose the same again.
