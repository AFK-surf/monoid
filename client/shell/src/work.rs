//! Work on files that whoever asked for it may tell to stop (`work.open`): `tar.unpack` and `zstd.check` look at its
//! word before each piece they read. `work.stop` answers only once nothing of that work runs, so whoever let a room's
//! files go after it never finds one written later.

use std::io::{self, Read};
use std::sync::{Arc, Condvar, Mutex};

pub(crate) const STOPPED: &str = "stopped";

#[derive(Default)]
struct State {
    stopped: bool,
    running: usize,
}

#[derive(Default)]
pub(crate) struct Work {
    state: Mutex<State>,
    ended: Condvar,
}

impl Work {
    /// Work begun, until what this gives is dropped; refused once told to stop.
    pub(crate) fn begin(self: &Arc<Self>) -> Result<Running, String> {
        let mut state = self.state.lock().unwrap();
        if state.stopped {
            return Err(STOPPED.into());
        }
        state.running += 1;
        Ok(Running(self.clone()))
    }

    /// Told to stop, for good, and waited for until nothing of it runs.
    pub(crate) fn stop(&self) {
        let mut state = self.state.lock().unwrap();
        state.stopped = true;
        while state.running > 0 {
            state = self.ended.wait(state).unwrap();
        }
    }
}

pub(crate) struct Running(Arc<Work>);

impl Running {
    pub(crate) fn stopped(&self) -> bool {
        self.0.state.lock().unwrap().stopped
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        self.0.state.lock().unwrap().running -= 1;
        self.0.ended.notify_all();
    }
}

/// `from`, read only while `stopped` says no.
pub(crate) struct While<'a, R> {
    pub(crate) from: R,
    pub(crate) stopped: &'a dyn Fn() -> bool,
}

impl<R: Read> Read for While<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if (self.stopped)() {
            return Err(io::Error::other(STOPPED));
        }
        self.from.read(buf)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stop_answers_once_nothing_runs_and_nothing_begins_after_it() {
        let work = Arc::new(Work::default());
        let running = work.begin().unwrap();
        assert!(!running.stopped());
        let (say, said) = std::sync::mpsc::channel();
        let stopping = {
            let (work, say) = (work.clone(), say.clone());
            std::thread::spawn(move || {
                work.stop();
                say.send("stop answered").unwrap();
            })
        };
        // (the stop is told while the work runs: the work sees it, and says so before it ends)
        while !running.stopped() {
            std::thread::yield_now();
        }
        say.send("work ended").unwrap();
        drop(running);
        stopping.join().unwrap();
        assert_eq!(said.recv().unwrap(), "work ended");
        assert_eq!(said.recv().unwrap(), "stop answered");
        assert_eq!(work.begin().err().as_deref(), Some(STOPPED));
        // (again, with nothing running: at once)
        work.stop();
    }
}
