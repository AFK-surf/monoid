// Cancellable input queue (coalescing only absolute mouse moves, preserving relative moves and FIFO order
// for clicks/wheel/keys/text, releasing held keys/buttons on close) + LRU X11 Unicode keycode pool.

use serde_json::Value;
use std::collections::{HashSet, VecDeque};
use std::sync::{Condvar, Mutex};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MouseKind {
    Move,
    Down,
    Up,
}

#[derive(Debug, Clone, PartialEq)]
pub enum InputOp {
    Mouse {
        kind: MouseKind,
        x: f64,
        y: f64,
        button: u8,
        dx: Option<f64>,
        dy: Option<f64>,
        relative: bool,
    },
    Wheel {
        x: f64,
        y: f64,
        dx: f64,
        dy: f64,
    },
    Key {
        evdev: u32,
        down: bool,
    },
    Text {
        text: String,
    },
    Paste {
        id: u64,
        text: String,
    },
}

impl InputOp {
    pub fn parse(v: &Value) -> Option<Self> {
        let f = |k: &str| v[k].as_f64().filter(|n| n.is_finite());
        match v["op"].as_str()? {
            "mouse" => {
                let kind = match v["type"].as_str()? {
                    "move" => MouseKind::Move,
                    "down" => MouseKind::Down,
                    "up" => MouseKind::Up,
                    _ => return None,
                };
                let x = f("x").unwrap_or(0.0);
                let y = f("y").unwrap_or(0.0);
                let button = v["button"].as_u64().unwrap_or(0) as u8;
                let dx = f("dx");
                let dy = f("dy");
                let relative = v["relative"].as_bool().unwrap_or(false);
                Some(InputOp::Mouse {
                    kind,
                    x,
                    y,
                    button,
                    dx,
                    dy,
                    relative,
                })
            }
            "wheel" => Some(InputOp::Wheel {
                x: f("x").unwrap_or(0.0),
                y: f("y").unwrap_or(0.0),
                dx: f("dx").unwrap_or(0.0),
                dy: f("dy").unwrap_or(0.0),
            }),
            "key" => Some(InputOp::Key {
                evdev: v["evdev"].as_u64()? as u32,
                down: v["down"].as_bool()?,
            }),
            "text" => {
                let text = v["text"].as_str()?.to_string();
                if text.is_empty() {
                    None
                } else {
                    Some(InputOp::Text { text })
                }
            }
            "paste" => {
                let id = v["id"].as_u64()?;
                let text = v["text"].as_str()?.to_string();
                if text.is_empty() {
                    None
                } else {
                    Some(InputOp::Paste { id, text })
                }
            }
            _ => None,
        }
    }

    fn is_abs_move(&self) -> bool {
        matches!(
            self,
            InputOp::Mouse {
                kind: MouseKind::Move,
                relative: false,
                ..
            }
        )
    }
}

struct QueueState {
    ops: VecDeque<InputOp>,
    cancelled: bool,
    held_keys: HashSet<u32>,
    held_buttons: HashSet<u8>,
}

/// Thread-safe cancellable input queue.
/// - Absolute mouse moves (`relative == false`) coalesce latest-wins against a trailing absolute move.
/// - Relative mouse moves (`relative == true`) are NEVER coalesced.
/// - Clicks, wheel, keys, and text are strictly FIFO.
/// - `cancel()` immediately drops all queued ops (including pending text) and returns held keys/buttons to release.
pub struct InputQueue {
    state: Mutex<QueueState>,
    cv: Condvar,
}

impl InputQueue {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(QueueState {
                ops: VecDeque::new(),
                cancelled: false,
                held_keys: HashSet::new(),
                held_buttons: HashSet::new(),
            }),
            cv: Condvar::new(),
        }
    }

    pub fn push(&self, op: InputOp) {
        let mut s = self.state.lock().unwrap();
        if s.cancelled {
            return;
        }
        if op.is_abs_move() && s.ops.back().is_some_and(|back| back.is_abs_move()) {
            *s.ops.back_mut().unwrap() = op;
        } else {
            s.ops.push_back(op);
        }
        self.cv.notify_one();
    }

    /// Block until an op is available, or return `None` once cancelled.
    pub fn pop_blocking(&self) -> Option<InputOp> {
        let mut s = self.state.lock().unwrap();
        loop {
            if s.cancelled {
                return None;
            }
            if let Some(op) = s.ops.pop_front() {
                Self::track_held(&mut s, &op);
                return Some(op);
            }
            s = self.cv.wait(s).unwrap();
        }
    }

    /// Non-blocking pop (useful for tests and draining).
    #[cfg(test)]
    pub fn try_pop(&self) -> Option<InputOp> {
        let mut s = self.state.lock().unwrap();
        if s.cancelled {
            return None;
        }
        let op = s.ops.pop_front()?;
        Self::track_held(&mut s, &op);
        Some(op)
    }

    fn track_held(s: &mut QueueState, op: &InputOp) {
        match op {
            InputOp::Key { evdev, down } => {
                if *down {
                    s.held_keys.insert(*evdev);
                } else {
                    s.held_keys.remove(evdev);
                }
            }
            InputOp::Mouse {
                kind: MouseKind::Down,
                button,
                ..
            } => {
                s.held_buttons.insert(*button);
            }
            InputOp::Mouse {
                kind: MouseKind::Up,
                button,
                ..
            } => {
                s.held_buttons.remove(button);
            }
            _ => {}
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.state.lock().unwrap().cancelled
    }

    pub fn is_key_held(&self, evdev: u32) -> bool {
        self.state.lock().unwrap().held_keys.contains(&evdev)
    }

    /// Returns currently held non-Ctrl modifier evdev codes (Shift, Alt, Meta) in deterministic order.
    pub fn held_non_ctrl_modifiers(&self) -> Vec<u32> {
        const NON_CTRL_MODS: [u32; 6] = [42, 54, 56, 100, 125, 126];
        let s = self.state.lock().unwrap();
        NON_CTRL_MODS
            .iter()
            .copied()
            .filter(|evdev| s.held_keys.contains(evdev))
            .collect()
    }

    /// Cancel the queue, discard all pending ops, and wake any blocked worker.
    pub fn cancel(&self) {
        let mut s = self.state.lock().unwrap();
        s.cancelled = true;
        s.ops.clear();
        self.cv.notify_all();
    }

    /// Drain all currently held `(evdev_keys, mouse_buttons)` so the worker can release them on exit.
    pub fn take_held(&self) -> (Vec<u32>, Vec<u8>) {
        let mut s = self.state.lock().unwrap();
        let keys = s.held_keys.drain().collect();
        let buttons = s.held_buttons.drain().collect();
        (keys, buttons)
    }
}

/// Maximum number of spare X11 keycodes leased per view for non-keymap Unicode injection.
pub const SPARE_POOL_SIZE: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcquireResult {
    /// Keycode is already mapped to this keysym; no remap needed.
    Reuse(u8),
    /// Assigned a fresh unused keycode that has not been mapped by this pool before.
    Assign(u8),
    /// Evicted the least-recently-used keycode previously mapped to another keysym.
    Evict(u8),
}

struct PoolSlot {
    keycode: u8,
    keysym: Option<u32>,
    last_used: u64,
}

pub struct SpareKeyPool {
    slots: Vec<PoolSlot>,
    tick: u64,
}

impl SpareKeyPool {
    /// Keep all candidates so a keycode claimed by another view can be skipped.
    pub fn new(unused_keycodes: &[u8]) -> Self {
        let slots = unused_keycodes
            .iter()
            .map(|&keycode| PoolSlot {
                keycode,
                keysym: None,
                last_used: 0,
            })
            .collect();
        Self { slots, tick: 0 }
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.slots.len()
    }

    /// Select a keycode for `keysym`, distinguishing cache hits (`Reuse`), first-time slot
    /// assignment (`Assign`), and LRU eviction of a previously mapped keycode (`Evict`).
    ///
    /// For `Assign` and `Evict`, the slot is NOT mutated until the caller confirms the X11 remap
    /// succeeded via [`SpareKeyPool::commit`], so cancellation or remap failure never pollutes the pool.
    pub fn acquire(&mut self, keysym: u32) -> Option<AcquireResult> {
        if self.slots.is_empty() {
            return None;
        }

        // 1. Hit existing mapping.
        if let Some(slot) = self.slots.iter_mut().find(|s| s.keysym == Some(keysym)) {
            self.tick += 1;
            slot.last_used = self.tick;
            return Some(AcquireResult::Reuse(slot.keycode));
        }

        // 2. Select up to SPARE_POOL_SIZE fresh keycodes before evicting the LRU slot.
        let assigned = self.slots.iter().filter(|s| s.keysym.is_some()).count();
        if assigned < SPARE_POOL_SIZE
            && let Some(slot) = self.slots.iter().find(|s| s.keysym.is_none())
        {
            return Some(AcquireResult::Assign(slot.keycode));
        }

        self.slots
            .iter()
            .filter(|s| s.keysym.is_some())
            .min_by_key(|s| s.last_used)
            .map(|slot| AcquireResult::Evict(slot.keycode))
    }

    /// Record that `keycode` has been remapped to `keysym` on the X server.
    pub fn commit(&mut self, keycode: u8, keysym: u32) {
        if let Some(slot) = self.slots.iter_mut().find(|s| s.keycode == keycode) {
            self.tick += 1;
            slot.keysym = Some(keysym);
            slot.last_used = self.tick;
        }
    }

    /// A different X11 client claimed this candidate before us.
    pub fn retire(&mut self, keycode: u8) {
        self.slots.retain(|slot| slot.keycode != keycode);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn coalesces_abs_move_but_never_relative_move() {
        let q = InputQueue::new();
        q.push(InputOp::parse(&json!({"op":"mouse","type":"move","x":0.1,"y":0.1,"button":0})).unwrap());
        q.push(InputOp::parse(&json!({"op":"mouse","type":"move","x":0.2,"y":0.3,"button":0})).unwrap());
        q.push(InputOp::parse(&json!({"op":"mouse","type":"move","x":0.2,"y":0.3,"button":0,"dx":5,"dy":-3,"relative":true})).unwrap());
        q.push(InputOp::parse(&json!({"op":"mouse","type":"move","x":0.2,"y":0.3,"button":0,"dx":4,"dy":2,"relative":true})).unwrap());
        q.push(InputOp::parse(&json!({"op":"mouse","type":"down","x":0.2,"y":0.3,"button":0})).unwrap());

        assert_eq!(
            q.try_pop(),
            Some(InputOp::Mouse {
                kind: MouseKind::Move,
                x: 0.2,
                y: 0.3,
                button: 0,
                dx: None,
                dy: None,
                relative: false
            })
        );
        assert_eq!(
            q.try_pop(),
            Some(InputOp::Mouse {
                kind: MouseKind::Move,
                x: 0.2,
                y: 0.3,
                button: 0,
                dx: Some(5.0),
                dy: Some(-3.0),
                relative: true
            })
        );
        assert_eq!(
            q.try_pop(),
            Some(InputOp::Mouse {
                kind: MouseKind::Move,
                x: 0.2,
                y: 0.3,
                button: 0,
                dx: Some(4.0),
                dy: Some(2.0),
                relative: true
            })
        );
        assert_eq!(
            q.try_pop(),
            Some(InputOp::Mouse {
                kind: MouseKind::Down,
                x: 0.2,
                y: 0.3,
                button: 0,
                dx: None,
                dy: None,
                relative: false
            })
        );
        assert_eq!(q.try_pop(), None);
    }

    #[test]
    fn cancel_drops_queued_text_and_reports_held_state() {
        let q = InputQueue::new();
        q.push(InputOp::Key { evdev: 29, down: true });
        q.push(InputOp::Mouse {
            kind: MouseKind::Down,
            x: 0.5,
            y: 0.5,
            button: 0,
            dx: None,
            dy: None,
            relative: false,
        });
        q.push(InputOp::Text {
            text: "long queued text".to_string(),
        });

        assert!(q.try_pop().is_some());
        assert!(q.try_pop().is_some());
        // Cancel before text is popped.
        q.cancel();
        assert!(q.is_cancelled());
        assert_eq!(q.try_pop(), None);
        let (keys, buttons) = q.take_held();
        assert_eq!(keys, vec![29]);
        assert_eq!(buttons, vec![0]);
    }

    #[test]
    fn spare_key_pool_lru() {
        let codes: Vec<u8> = (180..250).collect();
        let mut pool = SpareKeyPool::new(&codes);
        assert_eq!(pool.len(), codes.len());

        // Fill SPARE_POOL_SIZE slots with Assign + commit (not Evict).
        for i in 0..SPARE_POOL_SIZE as u32 {
            let ks = 0x0100_4e00 + i;
            let expected_kc = 180 + i as u8;
            assert_eq!(pool.acquire(ks), Some(AcquireResult::Assign(expected_kc)));
            pool.commit(expected_kc, ks);
        }
        // Hit slot 0 so slot 1 becomes LRU.
        assert_eq!(
            pool.acquire(0x0100_4e00),
            Some(AcquireResult::Reuse(180))
        );
        // Next new keysym evicts slot 1 (keycode 181).
        assert_eq!(
            pool.acquire(0x0100_9999),
            Some(AcquireResult::Evict(181))
        );
        pool.commit(181, 0x0100_9999);
        assert_eq!(
            pool.acquire(0x0100_9999),
            Some(AcquireResult::Reuse(181))
        );
    }

    #[test]
    fn spare_key_pool_uncommitted_acquire_does_not_overwrite_slot() {
        let mut pool = SpareKeyPool::new(&[200, 201]);
        // Uncommitted Assign leaves slot 200 unassigned.
        assert_eq!(pool.acquire(0x0100_4e00), Some(AcquireResult::Assign(200)));
        assert_eq!(pool.acquire(0x0100_4e00), Some(AcquireResult::Assign(200)));

        // Commit both slots.
        pool.commit(200, 0x0100_4e00);
        assert_eq!(pool.acquire(0x0100_4e01), Some(AcquireResult::Assign(201)));
        pool.commit(201, 0x0100_4e01);

        // Select slot 200 for eviction, then abort before commit (simulating cancel or remap error).
        assert_eq!(pool.acquire(0x0100_9999), Some(AcquireResult::Evict(200)));
        // Original mapping on 200 must remain intact; uncommitted keysym must not Reuse.
        assert_eq!(pool.acquire(0x0100_4e00), Some(AcquireResult::Reuse(200)));
        assert_eq!(pool.acquire(0x0100_9999), Some(AcquireResult::Evict(201)));
    }

    #[test]
    fn spare_key_pool_skips_a_keycode_claimed_by_another_view() {
        let mut pool = SpareKeyPool::new(&(200..204).collect::<Vec<_>>());
        assert_eq!(pool.acquire(0x61), Some(AcquireResult::Assign(200)));
        pool.retire(200);
        assert_eq!(pool.acquire(0x61), Some(AcquireResult::Assign(201)));
        pool.commit(201, 0x61);
        assert_eq!(pool.acquire(0x100), Some(AcquireResult::Assign(202)));
        pool.commit(202, 0x100);
        assert_eq!(pool.acquire(0x101), Some(AcquireResult::Assign(203)));
        pool.commit(203, 0x101);
        // All 3 remaining slots are now assigned; next new keysym evicts LRU (201).
        assert_eq!(pool.acquire(0x200), Some(AcquireResult::Evict(201)));
    }

    #[test]
    fn paste_op_parses_and_preserves_fifo_order() {
        let q = InputQueue::new();
        q.push(InputOp::parse(&json!({"op":"mouse","type":"move","x":0.1,"y":0.1,"button":0})).unwrap());
        q.push(InputOp::parse(&json!({"op":"paste","id":7,"text":"A\r\n\t\x08"})).unwrap());
        q.push(InputOp::parse(&json!({"op":"mouse","type":"move","x":0.9,"y":0.9,"button":0})).unwrap());
        q.push(InputOp::parse(&json!({"op":"key","evdev":47,"down":true})).unwrap());
        q.push(InputOp::parse(&json!({"op":"paste","id":8,"text":"B"})).unwrap());
        assert!(InputOp::parse(&json!({"op":"paste","id":9,"text":""})).is_none());
        assert!(InputOp::parse(&json!({"op":"paste","text":"no-id"})).is_none());

        assert_eq!(
            q.try_pop(),
            Some(InputOp::Mouse {
                kind: MouseKind::Move,
                x: 0.1,
                y: 0.1,
                button: 0,
                dx: None,
                dy: None,
                relative: false
            })
        );
        assert_eq!(
            q.try_pop(),
            Some(InputOp::Paste {
                id: 7,
                text: "A\r\n\t\x08".to_string()
            })
        );
        assert_eq!(
            q.try_pop(),
            Some(InputOp::Mouse {
                kind: MouseKind::Move,
                x: 0.9,
                y: 0.9,
                button: 0,
                dx: None,
                dy: None,
                relative: false
            })
        );
        assert_eq!(q.try_pop(), Some(InputOp::Key { evdev: 47, down: true }));
        assert_eq!(
            q.try_pop(),
            Some(InputOp::Paste {
                id: 8,
                text: "B".to_string()
            })
        );
        assert_eq!(q.try_pop(), None);
    }

    #[test]
    fn is_key_held_tracks_key_down_and_up() {
        let q = InputQueue::new();
        assert!(!q.is_key_held(29));
        q.push(InputOp::Key { evdev: 29, down: true });
        assert_eq!(q.try_pop(), Some(InputOp::Key { evdev: 29, down: true }));
        assert!(q.is_key_held(29));
        q.push(InputOp::Key { evdev: 29, down: false });
        assert_eq!(q.try_pop(), Some(InputOp::Key { evdev: 29, down: false }));
        assert!(!q.is_key_held(29));
    }

    #[test]
    fn held_non_ctrl_modifiers_filters_ctrl_and_regular_keys() {
        let q = InputQueue::new();
        assert!(q.held_non_ctrl_modifiers().is_empty());

        for evdev in [29, 97, 30, 125, 56, 42] {
            q.push(InputOp::Key { evdev, down: true });
            assert_eq!(q.try_pop(), Some(InputOp::Key { evdev, down: true }));
        }
        assert_eq!(q.held_non_ctrl_modifiers(), vec![42, 56, 125]);

        q.push(InputOp::Key { evdev: 125, down: false });
        assert_eq!(q.try_pop(), Some(InputOp::Key { evdev: 125, down: false }));
        assert_eq!(q.held_non_ctrl_modifiers(), vec![42, 56]);
    }
}
