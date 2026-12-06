//! Copies bytes between a local socket and one QUIC stream until either side ends.

use quinn::{RecvStream, SendStream, VarInt};
use tokio::io::{AsyncRead, AsyncWrite, copy_bidirectional_with_sizes, join};

use crate::proto::STREAM_ABORTED;

const COPY_BUFFER: usize = 64 * 1024;

/// Bytes moved toward the QUIC stream and back.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Moved {
    pub to_stream: u64,
    pub from_stream: u64,
}

/// Half-closes propagate both ways. A failure resets the stream, so the far end sees an error
/// rather than a clean end of input that it would take for a complete response.
pub async fn pipe<L>(local: &mut L, send: SendStream, recv: RecvStream) -> Moved
where
    L: AsyncRead + AsyncWrite + Unpin,
{
    let mut stream = join(recv, send);
    let result = copy_bidirectional_with_sizes(local, &mut stream, COPY_BUFFER, COPY_BUFFER).await;
    let (mut recv, mut send) = stream.into_inner();
    match result {
        Ok((to_stream, from_stream)) => Moved {
            to_stream,
            from_stream,
        },
        Err(_) => {
            let _ = send.reset(VarInt::from_u32(STREAM_ABORTED));
            let _ = recv.stop(VarInt::from_u32(STREAM_ABORTED));
            Moved::default()
        }
    }
}
