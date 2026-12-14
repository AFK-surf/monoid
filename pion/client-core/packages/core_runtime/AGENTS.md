# Working in `pion/client-core/packages/core_runtime` (for agents)

- A speech-to-text provider run on this device (`plugin_stt_host.pion`, driven by `plugin_stt_device.pion` for
  `sync`'s `plugin.stt.device.*`) is checked as an app's plugin view is (its module hashed, its manifest cut to its
  grants, `provider.stt` held to what this core speaks, its alpha only with `plugins` on, the module audited) before it
  compiles, and reaches the network only through `SttNet` on this runtime's shell, every effect through
  `plugin_proto`'s `check_effect_with` with the person's own `NetOpts::local` ports (the prefs' `speechPorts`): never a
  loopback or private address they did not name, never a secret in the clear, nothing of the core's own blocking on an
  answer, and its timers fired on the runtime's clock, never a loop of its own. Its keys are this person's on this
  device: kept in the secure store (never asking the person) under names hashed of account, workspace, plugin and key,
  read into the session alone as it begins and never answered back but as whether one is kept.
