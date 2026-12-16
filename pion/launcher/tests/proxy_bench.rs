// Linux loopback only. Column two is KiB per direction (zero selects Rust).
#[allow(dead_code)]
#[path = "../../../station/native/launcher/src/proxy.rs"]
mod proxy;
mod log {
    pub fn warn(s: &str) {
        eprintln!("{s}")
    }
}
use std::{
    io::{self, Write},
    net::{Shutdown, TcpListener, TcpStream},
    os::fd::AsRawFd,
    thread,
    time::{Duration, Instant},
};
unsafe extern "C" {
    fn start_trial(fd: i32, port: i32, size: i32);
    fn finish_trial();
}
fn main() {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = l.local_addr().unwrap();
    let a = TcpListener::bind("127.0.0.1:0").unwrap();
    let dest = a.local_addr().unwrap();
    let b = TcpListener::bind("127.0.0.1:0").unwrap();
    let e = proxy::Entrance::open("test", a, Duration::from_secs(5));
    e.serve(Some(addr.port()));
    for i in 0..31 {
        for j in 0..4 {
            let size = [0, 16, 64, 128][(i + j) % 4];
            let target = if size == 0 {
                dest
            } else {
                unsafe {
                    start_trial(b.as_raw_fd(), addr.port() as i32, size * 1024);
                }
                b.local_addr().unwrap()
            };
            let h = thread::spawn(move || {
                let mut s = TcpStream::connect(target).unwrap();
                let buf = [7; 65536];
                let t = Instant::now();
                for _ in 0..1024 {
                    s.write_all(&buf).unwrap()
                }
                s.shutdown(Shutdown::Write).unwrap();
                t
            });
            let (mut s, _) = l.accept().unwrap();
            let n = io::copy(&mut s, &mut io::sink()).unwrap();
            let end = Instant::now();
            assert_eq!(n, 67108864);
            let dt = (end - h.join().unwrap()).as_secs_f64();
            println!("{} {} {:.6} {:.6}", i, size, dt, 64. / dt);
            drop(s);
            if size != 0 {
                unsafe {
                    finish_trial();
                }
            }
        }
    }
}
