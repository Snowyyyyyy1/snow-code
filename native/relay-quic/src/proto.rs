//! Wire constants and the one-line handshakes shared by both roles.

use std::time::Duration;

use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt};

/// ALPN of the host-to-relay QUIC connection.
pub const ALPN: &[u8] = b"snow-relay-quic/1";
pub const AUTH_SCHEME: &str = "SnowRelay";
/// Longest handshake line either side reads before it gives up on the peer.
pub const LINE_LIMIT: usize = 2048;
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

/// Application close codes on the QUIC connection.
pub mod close {
    pub const UNAUTHORIZED: u32 = 1;
    pub const REPLACED: u32 = 2;
    pub const SHUTDOWN: u32 = 3;
    pub const BAD_REQUEST: u32 = 4;
}

/// Reset and stop code for a stream that ends abnormally.
pub const STREAM_ABORTED: u32 = 1;

/// First line the host writes on its first stream, mirroring the HTTP header the TCP path sends.
pub fn auth_line(secret: &str) -> String {
    format!("Authorization: {AUTH_SCHEME} {secret}\n")
}

/// The secret in an auth line, or `None` when the line is not `Authorization: SnowRelay <secret>`.
pub fn parse_auth_line(line: &str) -> Option<&str> {
    let rest = line.strip_prefix("Authorization:")?.trim_start();
    let (scheme, secret) = rest.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case(AUTH_SCHEME) {
        return None;
    }
    let secret = secret.trim();
    (!secret.is_empty()).then_some(secret)
}

pub fn sha256(value: &str) -> [u8; 32] {
    Sha256::digest(value.as_bytes()).into()
}

/// Compares without an early exit, so the time taken does not reveal how many bytes matched.
pub fn digests_equal(left: &[u8; 32], right: &[u8; 32]) -> bool {
    left.iter()
        .zip(right)
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

/// Reads one `\n`-terminated line one byte at a time, so no byte after the newline is consumed.
/// The bytes that follow a handshake line belong to the stream the line opened.
pub async fn read_line<R: AsyncRead + Unpin>(
    reader: &mut R,
    limit: usize,
) -> std::io::Result<String> {
    let mut line = Vec::with_capacity(64);
    loop {
        let byte = reader.read_u8().await?;
        if byte == b'\n' {
            return String::from_utf8(line).map_err(|_| {
                std::io::Error::new(std::io::ErrorKind::InvalidData, "line is not UTF-8")
            });
        }
        if line.len() >= limit {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "line too long",
            ));
        }
        line.push(byte);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auth_line_round_trips() {
        let line = auth_line("s3cret-value");
        assert_eq!(parse_auth_line(line.trim_end()), Some("s3cret-value"));
    }

    #[test]
    fn parse_rejects_other_schemes_and_empty_secrets() {
        assert_eq!(parse_auth_line("Authorization: Bearer abc"), None);
        assert_eq!(parse_auth_line("Authorization: SnowRelay "), None);
        assert_eq!(parse_auth_line("SnowRelay abc"), None);
        assert_eq!(parse_auth_line("Authorization: snowrelay abc"), Some("abc"));
    }

    #[test]
    fn digest_compare_matches_equality() {
        assert!(digests_equal(&sha256("a"), &sha256("a")));
        assert!(!digests_equal(&sha256("a"), &sha256("b")));
    }

    #[tokio::test]
    async fn read_line_stops_at_the_newline() {
        let mut input: &[u8] = b"open host\nrest";
        assert_eq!(read_line(&mut input, 64).await.unwrap(), "open host");
        assert_eq!(input, b"rest");
    }

    #[tokio::test]
    async fn read_line_enforces_the_limit() {
        let mut input: &[u8] = b"0123456789\n";
        assert!(read_line(&mut input, 4).await.is_err());
    }
}
