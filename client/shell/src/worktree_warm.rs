//! Room donor discovery for fs_ops. Snapshot creation and application live in station_cli.
use serde_json::{Value, json};
use std::{collections::HashMap, fs, path::Path};

pub(crate) fn find_room_donors_rs(
    room_dir: &Path,
    self_mirror: &str,
    wanted: &[(String, i64)],
    max_wall_ms: Option<u64>,
) -> Value {
    let scan_started = std::time::Instant::now();
    let deadline = max_wall_ms.map(std::time::Duration::from_millis);
    find_room_donors_with_clock(room_dir, self_mirror, wanted, || {
        deadline.is_some_and(|d| d.is_zero() || scan_started.elapsed() >= d)
    })
}

fn find_room_donors_with_clock<F: FnMut() -> bool>(
    room_dir: &Path,
    self_mirror: &str,
    wanted: &[(String, i64)],
    mut is_expired: F,
) -> Value {
    if is_expired() {
        return json!({});
    }
    let mut want_map: HashMap<&str, i64> = HashMap::with_capacity(wanted.len());
    for (h, sz) in wanted {
        want_map.insert(h.as_str(), *sz);
    }
    let mut donors: HashMap<String, Vec<Value>> = HashMap::new();
    let mirrors_dir = room_dir.join("mirrors");
    let self_file = format!("{self_mirror}.json");
    let Ok(rd) = fs::read_dir(&mirrors_dir) else { return json!({}) };
    let mut names: Vec<String> = rd
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.ends_with(".json") && n != &self_file)
        .collect();
    names.sort();
    let mut timed_out = false;
    for entry in names {
        if timed_out || is_expired() {
            break;
        }
        let other_name = &entry[..entry.len() - 5];
        if other_name.is_empty() {
            continue;
        }
        let Ok(raw) = fs::read_to_string(mirrors_dir.join(&entry)) else { continue };
        let Ok(mj) = serde_json::from_str::<Value>(&raw) else { continue };
        let Some(files_obj) = mj.get("files").and_then(|v| v.as_object()) else { continue };
        for (idx, (rel, val)) in files_obj.iter().enumerate() {
            if (idx & 63) == 0 && is_expired() {
                timed_out = true;
                break;
            }
            let Some(arr) = val.as_array() else { continue };
            if arr.len() < 3 {
                continue;
            }
            let Some(h) = arr[0].as_str() else { continue };
            let Some(mode) = arr[1].as_str() else { continue };
            let Some(sz) = arr[2].as_i64() else { continue };
            if (mode == "100644" || mode == "100755") && want_map.get(h) == Some(&sz) {
                let list = donors.entry(h.to_string()).or_default();
                if list.len() < 2 {
                    list.push(json!([other_name, rel, sz]));
                }
            }
        }
    }
    let mut out = serde_json::Map::with_capacity(donors.len());
    for (k, v) in donors {
        out.insert(k, Value::Array(v));
    }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_find_room_donors_rs_single_large_manifest_deadline() {
        // Astra R3 P2: controllable clock expires mid-manifest so early-section hash is found
        // while late-section hash (after check #3 at idx=192) is NOT scanned/included!
        let dir = std::env::temp_dir().join(format!(".sf-donor-deadline-{}-{}", std::process::id(), getrandom::u64().unwrap()));
        let mirrors = dir.join("mirrors");
        fs::create_dir_all(&mirrors).unwrap();
        let mut files = serde_json::Map::new();
        let hash_early = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let hash_late = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let hash_other = "cccccccccccccccccccccccccccccccccccccccc";
        for i in 0..512 {
            let h = if i == 5 {
                hash_early
            } else if i == 400 {
                hash_late
            } else {
                hash_other
            };
            files.insert(format!("f{i:04}.bin"), json!([h, "100644", 123]));
        }
        fs::write(mirrors.join("other.json"), serde_json::to_vec(&json!({ "files": files })).unwrap()).unwrap();
        let wanted = vec![(hash_early.to_string(), 123), (hash_late.to_string(), 123)];

        // Controllable clock: expires after 5 checks (pre-check + manifest-check + idx=0,64,128 -> expires at idx=192)
        let mut checks = 0usize;
        let out_mid = find_room_donors_with_clock(&dir, "self", &wanted, || {
            checks += 1;
            checks >= 6
        });
        assert_eq!(out_mid.get(hash_early).and_then(Value::as_array).map(|a| a.len()), Some(1));
        assert!(out_mid.get(hash_late).is_none(), "late hash must NOT be found after mid-manifest deadline");

        // Full scan without expiry finds both
        let out_full = find_room_donors_rs(&dir, "self", &wanted, Some(5000));
        assert_eq!(out_full.get(hash_early).and_then(Value::as_array).map(|a| a.len()), Some(1));
        assert_eq!(out_full.get(hash_late).and_then(Value::as_array).map(|a| a.len()), Some(1));
        let _ = fs::remove_dir_all(&dir);
    }

}
