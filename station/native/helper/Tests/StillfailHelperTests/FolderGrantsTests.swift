import Testing
@testable import StillfailHelper

@Test
func daemonGrantedSinceDetectsScreenAndFolderGrants() {
  let none: [String: String] = [
    "all": "unknown", "documents": "unknown", "desktop": "unknown",
    "downloads": "unknown", "removable": "unknown", "network": "unknown",
  ]
  #expect(!Daemon.grantedSince(started: (false, false), startedFiles: none, fresh: ["capture": false, "control": false, "files": none]))
  // Screen grants still trigger restart.
  #expect(Daemon.grantedSince(started: (false, false), startedFiles: none, fresh: ["capture": true, "control": false, "files": none]))
  #expect(Daemon.grantedSince(started: (false, false), startedFiles: none, fresh: ["capture": false, "control": true, "files": none]))
  // Every individual folder grant gained after startup triggers restart.
  for grant in FileGrant.allCases {
    var granted = none
    granted[grant.rawValue] = "granted"
    #expect(Daemon.grantedSince(started: (false, false), startedFiles: none, fresh: ["capture": false, "control": false, "files": granted]))
    // Already granted at startup: no restart when nothing new was granted.
    #expect(!Daemon.grantedSince(started: (false, false), startedFiles: granted, fresh: ["capture": false, "control": false, "files": granted]))
  }
  var withDocs = none
  withDocs["documents"] = "granted"
  // Full Disk Access gained after startup triggers restart even if individual folders were granted before.
  var withAll = withDocs
  withAll["all"] = "granted"
  #expect(Daemon.grantedSince(started: (false, false), startedFiles: withDocs, fresh: ["capture": false, "control": false, "files": withAll]))
  // Missing files map does not falsely trigger restart.
  #expect(!Daemon.grantedSince(started: (true, true), startedFiles: none, fresh: ["capture": true, "control": true]))
}

@Test
func filesAccessStatePrefersFreshLookupAndFallsBackToLive() {
  let live: (FileGrant) -> String = { $0 == .downloads ? "granted" : "unknown" }
  #expect(Files.accessState(for: .documents, liveState: live, freshFiles: ["all": "unknown", "documents": "granted"]) == "granted")
  #expect(Files.accessState(for: .desktop, liveState: live, freshFiles: ["all": "unknown", "desktop": "denied"]) == "denied")
  #expect(Files.accessState(for: .documents, liveState: live, freshFiles: ["all": "granted", "documents": "unknown"]) == "granted")
  // Nil or missing entry falls back to the running process's live preflight.
  #expect(Files.accessState(for: .downloads, liveState: live, freshFiles: nil) == "granted")
  #expect(Files.accessState(for: .documents, liveState: live, freshFiles: ["all": "unknown"]) == "unknown")
}

@Test
func filesShouldRestartHandlesStaleGrantAndEpermRefusals() {
  let none: [String: String] = ["all": "unknown", "documents": "unknown", "desktop": "unknown"]
  let hadDocs: [String: String] = ["all": "unknown", "documents": "granted", "desktop": "unknown"]

  // Running process guardGrant refused with `grant`, but a fresh process already sees it granted: restart.
  #expect(Files.shouldRestart(
    refusalCode: "grant",
    refusalGrant: .documents,
    pathGrants: [.documents],
    startedFiles: none,
    liveState: { _ in "unknown" },
    freshFiles: { ["all": "unknown", "documents": "granted"] }
  ))
  // Full Disk Access in fresh process also triggers restart on `grant`.
  #expect(Files.shouldRestart(
    refusalCode: "grant",
    refusalGrant: .documents,
    pathGrants: [.documents],
    startedFiles: none,
    liveState: { _ in "denied" },
    freshFiles: { ["all": "granted", "documents": "unknown"] }
  ))
  // Genuinely not granted in fresh process (or fresh unavailable): do not restart.
  #expect(!Files.shouldRestart(
    refusalCode: "grant",
    refusalGrant: .documents,
    pathGrants: [.documents],
    startedFiles: none,
    liveState: { _ in "unknown" },
    freshFiles: { ["all": "unknown", "documents": "unknown"] }
  ))
  #expect(!Files.shouldRestart(
    refusalCode: "grant",
    refusalGrant: .documents,
    pathGrants: [.documents],
    startedFiles: none,
    liveState: { _ in "unknown" },
    freshFiles: { nil }
  ))

  // EPERM on a folder already granted at startup (e.g. POSIX mode): never spawns fresh, never restarts.
  var freshCalls = 0
  #expect(!Files.shouldRestart(
    refusalCode: "EPERM",
    refusalGrant: nil,
    pathGrants: [.documents],
    startedFiles: hadDocs,
    liveState: { _ in "granted" },
    freshFiles: { freshCalls += 1; return ["all": "unknown", "documents": "granted"] }
  ))
  #expect(freshCalls == 0)

  // EPERM on a folder granted since startup: restarts via liveState without spawning fresh.
  #expect(Files.shouldRestart(
    refusalCode: "EPERM",
    refusalGrant: nil,
    pathGrants: [.documents],
    startedFiles: none,
    liveState: { $0 == .documents ? "granted" : "unknown" },
    freshFiles: { freshCalls += 1; return nil }
  ))
  #expect(freshCalls == 0)

  // EACCES where liveState is still stale but fresh sees granted: restarts via fresh.
  #expect(Files.shouldRestart(
    refusalCode: "EACCES",
    refusalGrant: nil,
    pathGrants: [.documents],
    startedFiles: none,
    liveState: { _ in "unknown" },
    freshFiles: { freshCalls += 1; return ["all": "unknown", "documents": "granted"] }
  ))
  #expect(freshCalls == 1)

  // Cross-folder op (e.g. rename from already-granted Documents into newly-granted Desktop): restarts for Desktop.
  #expect(Files.shouldRestart(
    refusalCode: "EPERM",
    refusalGrant: nil,
    pathGrants: [.documents, .desktop],
    startedFiles: hadDocs,
    liveState: { $0 == .documents ? "granted" : "unknown" },
    freshFiles: { freshCalls += 1; return ["all": "unknown", "documents": "granted", "desktop": "granted"] }
  ))
  #expect(freshCalls == 2)

  // Non-permission refusal never restarts or spawns fresh.
  #expect(!Files.shouldRestart(
    refusalCode: "ENOENT",
    refusalGrant: nil,
    pathGrants: [.documents],
    startedFiles: none,
    liveState: { _ in "granted" },
    freshFiles: { freshCalls += 1; return ["all": "granted"] }
  ))
  #expect(freshCalls == 2)
}

@Test
func appProtectionOffReadsAmfiBootArgAsXnuDoes() {
  #expect(Files.appProtectionOff(bootArgs: "debug=0x8 -v amfi_get_out_of_my_way=1 lp-sip0=2050"))
  #expect(Files.appProtectionOff(bootArgs: "amfi_get_out_of_my_way"))
  #expect(Files.appProtectionOff(bootArgs: "amfi_get_out_of_my_way=0x1"))
  #expect(!Files.appProtectionOff(bootArgs: ""))
  #expect(!Files.appProtectionOff(bootArgs: "-v amfi_get_out_of_my_way=0"))
  #expect(!Files.appProtectionOff(bootArgs: "amfi_get_out_of_my_way=1 amfi_get_out_of_my_way=0"))
  #expect(!Files.appProtectionOff(bootArgs: "amfi_get_out_of_my_way_not=1 xamfi_get_out_of_my_way=1"))
}

@Test
func filesLocationDistinguishesInternalExternalAndNetworkVolumes() {
  let home = "/Users/lin"
  let internalFixed = Files.VolumeFlags(isInternal: true, isRemovable: false, isEjectable: false)
  let internalSdReader = Files.VolumeFlags(isInternal: true, isRemovable: true, isEjectable: true)
  let internalRemovableOnly = Files.VolumeFlags(isInternal: true, isRemovable: true, isEjectable: false)
  let internalEjectableOnly = Files.VolumeFlags(isInternal: true, isRemovable: false, isEjectable: true)
  let externalSsd = Files.VolumeFlags(isInternal: false, isRemovable: false, isEjectable: true)
  let externalUsb = Files.VolumeFlags(isInternal: false, isRemovable: true, isEjectable: true)
  let diskImage = Files.VolumeFlags(isInternal: nil, isRemovable: false, isEjectable: true)
  let incomplete = Files.VolumeFlags(isInternal: true, isRemovable: nil, isEjectable: false)
  #expect(internalFixed.isComplete)
  #expect(!diskImage.isComplete)
  #expect(!incomplete.isComplete)

  // Internal fixed APFS volumes (e.g. /Volumes/DATA, /Volumes/Recovery) are not removable TCC volumes.
  #expect(Files.location("/Volumes/DATA", home: home, volumeInfo: { _ in .local(internalFixed) }) == nil)
  #expect(Files.location("/Volumes/DATA/projects/app", home: home, volumeInfo: { _ in .local(internalFixed) }) == nil)
  #expect(Files.location("/Volumes/Recovery", home: home, volumeInfo: { _ in .local(internalFixed) }) == nil)

  // Symlinked system disk (or missing path) still returns nil.
  #expect(Files.location("/Volumes/Macintosh HD", home: home, volumeInfo: { _ in nil }) == nil)
  #expect(Files.location("/Volumes", home: home, volumeInfo: { _ in .local(externalUsb) }) == nil)

  // Real external, removable, ejectable, disk-image, or unknown-flag local volumes stay protected as .removable.
  for (path, flags) in [
    ("/Volumes/ExternalSSD/work", externalSsd),
    ("/Volumes/USB/photos", externalUsb),
    ("/Volumes/SDCard", internalSdReader),
    ("/Volumes/RemovableOnly", internalRemovableOnly),
    ("/Volumes/EjectableOnly", internalEjectableOnly),
    ("/Volumes/Installer", diskImage),
    ("/Volumes/UnknownFlags", incomplete),
  ] {
    let found = Files.location(path, home: home, volumeInfo: { _ in .local(flags) })
    let expectedTop = "/Volumes/" + Files.components(path)[1]
    #expect(found?.top == expectedTop)
    #expect(found?.grant == .removable)
  }
  let nilFlags = Files.location("/Volumes/StatfsFailed/a", home: home, volumeInfo: { _ in .local(nil) })
  #expect(nilFlags?.top == "/Volumes/StatfsFailed")
  #expect(nilFlags?.grant == .removable)

  // Non-local mounts remain protected as .network.
  let nas = Files.location("/Volumes/NAS/share", home: home, volumeInfo: { _ in .network })
  #expect(nas?.top == "/Volumes/NAS")
  #expect(nas?.grant == .network)

  // Home protected folders stay intact.
  let docs = Files.location("/Users/lin/Documents/notes.md", home: home, volumeInfo: { _ in nil })
  #expect(docs?.top == "/Users/lin/Documents")
  #expect(docs?.grant == .documents)
}

@Test
func filesPerformAskFallsBackToSettingsWhenGrantDoesNotComplete() {
  let home = "/Users/lin"
  let locate: (String) -> (top: String, grant: FileGrant)? = { path in
    switch path {
    case "/Volumes/USB/dir": return ("/Volumes/USB", .removable)
    case "/Volumes/NAS/share": return ("/Volumes/NAS", .network)
    default: return nil
    }
  }

  // 1. Nil path or non-removable path (/Volumes/DATA, /Volumes, network volume) skips opendir and opens Settings.
  for badPath in [nil, "/Volumes", "/Volumes/DATA", "/Volumes/NAS/share"] {
    var openedDirs: [String] = []
    var settingsCalls = 0
    let fellBack = Files.performAsk(
      .removable,
      path: badPath,
      home: home,
      locate: locate,
      liveState: { _ in "unknown" },
      freshFiles: { ["all": "unknown", "removable": "unknown"] },
      openFolder: { openedDirs.append($0) },
      openSettings: { settingsCalls += 1 }
    )
    #expect(fellBack)
    #expect(openedDirs.isEmpty)
    #expect(settingsCalls == 1)
  }

  // 2. Valid removable volume where opendir returns without granting TCC state falls back to Settings.
  var stayedUnknownDirs: [String] = []
  var stayedUnknownSettings = 0
  let unknownAfter = Files.performAsk(
    .removable,
    path: "/Volumes/USB/dir",
    home: home,
    locate: locate,
    liveState: { _ in "unknown" },
    freshFiles: { ["all": "unknown", "removable": "unknown"] },
    openFolder: { stayedUnknownDirs.append($0) },
    openSettings: { stayedUnknownSettings += 1 }
  )
  #expect(unknownAfter)
  #expect(stayedUnknownDirs == ["/Volumes/USB"])
  #expect(stayedUnknownSettings == 1)

  // 3. Valid network volume where user declines the prompt (unknown -> denied) stays in the window instead of opening Settings.
  var deniedLookups = 0
  var deniedDirs: [String] = []
  var deniedSettings = 0
  let deniedAfter = Files.performAsk(
    .network,
    path: "/Volumes/NAS/share",
    home: home,
    locate: locate,
    liveState: { _ in "unknown" },
    freshFiles: {
      deniedLookups += 1
      return ["all": "unknown", "network": deniedLookups == 1 ? "unknown" : "denied"]
    },
    openFolder: { deniedDirs.append($0) },
    openSettings: { deniedSettings += 1 }
  )
  #expect(!deniedAfter)
  #expect(deniedDirs == ["/Volumes/NAS"])
  #expect(deniedSettings == 0)

  // 4. Valid removable volume where opendir triggers authorization does not open Settings.
  var grantedLookups = 0
  var grantedDirs: [String] = []
  var grantedSettings = 0
  let grantedAfter = Files.performAsk(
    .removable,
    path: "/Volumes/USB/dir",
    home: home,
    locate: locate,
    liveState: { _ in "unknown" },
    freshFiles: {
      grantedLookups += 1
      return ["all": "unknown", "removable": grantedLookups == 1 ? "unknown" : "granted"]
    },
    openFolder: { grantedDirs.append($0) },
    openSettings: { grantedSettings += 1 }
  )
  #expect(!grantedAfter)
  #expect(grantedDirs == ["/Volumes/USB"])
  #expect(grantedSettings == 0)

  // 5. Previously denied opens Settings directly without calling opendir.
  var preDeniedDirs: [String] = []
  var preDeniedSettings = 0
  let preDenied = Files.performAsk(
    .removable,
    path: "/Volumes/USB/dir",
    home: home,
    locate: locate,
    liveState: { _ in "denied" },
    freshFiles: { ["all": "unknown", "removable": "denied"] },
    openFolder: { preDeniedDirs.append($0) },
    openSettings: { preDeniedSettings += 1 }
  )
  #expect(preDenied)
  #expect(preDeniedDirs.isEmpty)
  #expect(preDeniedSettings == 1)

  // 6. Already granted returns immediately without calling opendir or Settings.
  var preGrantedDirs: [String] = []
  var preGrantedSettings = 0
  let preGranted = Files.performAsk(
    .removable,
    path: "/Volumes/USB/dir",
    home: home,
    locate: locate,
    liveState: { _ in "granted" },
    freshFiles: { ["all": "unknown", "removable": "granted"] },
    openFolder: { preGrantedDirs.append($0) },
    openSettings: { preGrantedSettings += 1 }
  )
  #expect(!preGranted)
  #expect(preGrantedDirs.isEmpty)
  #expect(preGrantedSettings == 0)

  // 7. Missing fresh lookup falls back to live state and still opens Settings when opendir leaves it unknown.
  var nilFreshDirs: [String] = []
  var nilFreshSettings = 0
  let nilFresh = Files.performAsk(
    .documents,
    path: nil,
    home: home,
    locate: locate,
    liveState: { _ in "unknown" },
    freshFiles: { nil },
    openFolder: { nilFreshDirs.append($0) },
    openSettings: { nilFreshSettings += 1 }
  )
  #expect(nilFresh)
  #expect(nilFreshDirs == ["/Users/lin/Documents"])
  #expect(nilFreshSettings == 1)
}
