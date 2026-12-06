//! Transport sidecar for the Snow Code VPS relay: one QUIC connection between a host and its
//! relay, one bidirectional stream per client connection.
//!
//! The crate carries bytes and nothing else. The assignment line and the client's TLS records
//! ride inside each stream untouched, exactly as they do on a pooled TCP stream, so the Node
//! processes on both ends keep every routing and authentication decision except the secret check.
#![cfg(unix)]

pub mod config;
pub mod control;
pub mod events;
pub mod host;
pub mod pipe;
pub mod proto;
pub mod relay;
pub mod tls;
