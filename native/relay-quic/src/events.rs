//! Metadata the sidecar reports to its Node parent, one JSON object per line on stdout.
//! Payload bytes, tokens and secrets never appear here.

use std::sync::Arc;

use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "ev", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum Event {
    /// Relay role: the UDP endpoint accepts connections.
    Listening {
        addr: String,
    },
    /// Relay role: a host authenticated and now receives streams.
    HostUp {
        host: String,
        from: String,
    },
    HostDown {
        host: String,
        reason: String,
    },
    AuthReject {
        from: String,
        reason: String,
    },
    /// Relay role: rejections beyond the logged burst in the last window, so a flood stays visible.
    AuthRejectsSuppressed {
        count: u64,
    },
    /// Relay role: a client stream ended.
    Stream {
        host: String,
        up: u64,
        down: u64,
        ms: u64,
    },
    /// Host role: a dial attempt began.
    Dialing {
        attempt: u32,
    },
    /// Host role: the relay accepted the secret; new clients may arrive over QUIC.
    Connected {
        rtt_ms: u64,
        congestion: String,
    },
    Disconnected {
        reason: String,
    },
    DialFailed {
        reason: String,
        retry_in_ms: u64,
    },
}

pub type EventSink = Arc<dyn Fn(Event) + Send + Sync>;

/// Prints events as JSON lines.
pub fn stdout_sink() -> EventSink {
    Arc::new(|event| {
        if let Ok(line) = serde_json::to_string(&event) {
            println!("{line}");
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_serialize_with_a_kebab_tag_and_camel_fields() {
        let line = serde_json::to_string(&Event::DialFailed {
            reason: "timeout".into(),
            retry_in_ms: 5000,
        })
        .unwrap();
        assert_eq!(
            line,
            r#"{"ev":"dial-failed","reason":"timeout","retryInMs":5000}"#
        );
    }
}
