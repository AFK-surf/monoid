//! What reqwest's connection pool rests on: an HTTP/1 connection with a request in flight never says it is ready for
//! another. One that did (hyper before 1.12) was put back in the pool as a stream's head came, and the next request
//! to that host waited behind a stream that never ends (a station's `/events`), with no error and never sent.

use std::future::{Future, poll_fn};
use std::pin::pin;
use std::task::Poll;

use futures::FutureExt;
use http_body_util::Empty;
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;

#[tokio::test]
async fn an_http1_connection_is_not_ready_while_a_request_is_in_flight() {
    // The peer takes what is written and never answers: the request stays in flight.
    let (io, _peer) = tokio::io::duplex(4096);
    let (mut sender, connection) = http1::handshake::<_, Empty<bytes::Bytes>>(TokioIo::new(io)).await.unwrap();
    let mut connection = pin!(connection);
    poll_fn(|cx| {
        assert!(connection.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    sender.ready().await.unwrap();
    // Kept: dropped, it would cancel the request.
    let _in_flight = sender.send_request(http::Request::new(Empty::new()));

    // A connection's task whose turn is used up reads its queue as empty with the request in it: what the race between
    // it and a sender on another thread leaves too, here every time.
    poll_fn(|cx| {
        while let Poll::Ready(turn) = tokio::task::coop::poll_proceed(cx) {
            turn.made_progress();
        }
        assert!(connection.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    assert!(!sender.is_ready(), "ready with a request queued");
    // The next turn takes the request and writes it.
    poll_fn(|cx| {
        assert!(tokio::task::unconstrained(connection.as_mut()).poll_unpin(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    assert!(!sender.is_ready(), "ready with a request in flight");
}
