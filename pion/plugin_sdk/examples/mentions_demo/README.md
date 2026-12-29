# Composer mention plugin

This example uses the local Wasm view `views.composer_mentions` at `v1alpha1` and a separate agent tool.
It contains five fictional directory entries. It needs no network connection or credentials.
Do not put private directory data in the module. Workspace members can inspect its bytes.

## Build and test

Use the pinned toolchains and Binaryen 125. Run these commands from the repository root.

```sh
bash pion/plugin_sdk/scripts/ci.sh /tmp/monoid-plugins
pionc test --release --filter "composer plugin" pion/app/packages/sfapp
```

The second command uses the app toolchain.
Package this manifest and `/tmp/monoid-plugins/mentions_demo.wasm` together. Name the module `plugin.wasm`.
Use an app and station that support this slot. Enable the experimental Plugins feature for the workspace.
The workspace owner grants the view and the tool separately.

Type `@搜索` to see a document, a group and a person. Type `@zhangsan` to see two people with different IDs.
Select the document to insert a reference. The agent can call `read_company_resource` with
`plugin-resource://monoid.example.directory/search-oncall` after you send the message.

## Contract

The host checks the installed manifest, version, grants and module hash. It sends a local `OP_UI_EVENT` after view initialization.

```json
{"event":{"id":"search","query":"搜索"},"nowMs":0}
```

The guest returns the following data through `sdk::done`. The host discards effects from search results.
The query is empty for the initial list. It can contain up to 256 UTF-8 bytes.

```json
{"items":[{"id":"search-oncall","title":"搜索服务值班手册","detail":"文档"}]}
```

Use a stable ID unique across the plugin. Use 1 to 128 ASCII letters, digits, dots, underscores or hyphens.
The IDs `.` and `..` are reserved. The title must fit both 128 UTF-8 bytes and 120 UTF-16 code units.
Use printable text with at least one non-space character. Avoid square brackets, backticks and backslashes.
The host skips invalid titles and saves valid titles in full. The optional detail can use up to 160 UTF-8 bytes.
The host constructs `plugin-resource://<plugin-id>/<id>`. The guest cannot choose a URL or a notification target.

The host uses up to three views from the first registry page. Each view can supply up to five results.
The host examines at most 20 entries per view and skips duplicate URIs.
Search runs on the device. Live directory queries would require a separate authorized search channel.
The app can drop the Wasm instance when the menu closes. Make each search independent.
A production read tool must check the caller's access for each URI. A reference alone grants no access.
