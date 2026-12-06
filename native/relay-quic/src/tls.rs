//! rustls configurations for the QUIC connection. QUIC requires TLS 1.3.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use quinn::crypto::rustls::{QuicClientConfig, QuicServerConfig};
use rustls::{
    RootCertStore,
    crypto::ring,
    pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
};

use crate::{config::Tuning, proto::ALPN};

type Error = Box<dyn std::error::Error + Send + Sync>;

const MAX_INCOMING: usize = 64;
const INCOMING_BUFFER: u64 = 64 * 1024;
const INCOMING_BUFFER_TOTAL: u64 = 2 * 1024 * 1024;

#[allow(deprecated)] // ring has no post-quantum groups; see docs/internals/05_remote.md for why that is acceptable here.
pub fn server_config(
    cert_pem: &str,
    key_pem: &str,
    tuning: &Tuning,
    max_streams: u32,
) -> Result<quinn::ServerConfig, Error> {
    let certs =
        CertificateDer::pem_slice_iter(cert_pem.as_bytes()).collect::<Result<Vec<_>, _>>()?;
    let key = PrivateKeyDer::from_pem_slice(key_pem.as_bytes())?;
    let mut crypto =
        rustls::ServerConfig::builder_with_provider(Arc::new(ring::default_provider()))
            .with_protocol_versions(&[&rustls::version::TLS13])?
            .with_no_client_auth()
            .with_single_cert(certs, key)?;
    crypto.alpn_protocols = vec![ALPN.to_vec()];
    let mut config =
        quinn::ServerConfig::with_crypto(Arc::new(QuicServerConfig::try_from(crypto)?));
    config.transport_config(tuning.transport(max_streams));
    // Bounds on connection attempts that have not completed a handshake. They sit in memory
    // before any host is authenticated, so a flood must not grow them without limit.
    config
        .max_incoming(MAX_INCOMING)
        .incoming_buffer_size(INCOMING_BUFFER)
        .incoming_buffer_size_total(INCOMING_BUFFER_TOTAL);
    Ok(config)
}

/// The roots the relay's certificate may chain to, chosen as Node chooses them for the TCP link.
/// Node trusts its bundled Mozilla roots plus `NODE_EXTRA_CA_CERTS`, and trusts only `ca` when
/// that option is set. `ca_files` is that option, so both paths accept the same certificates and
/// a root added to the operating system's store does not widen this one.
fn trust_roots(ca_files: &[PathBuf], extra: Option<&Path>) -> Result<RootCertStore, Error> {
    let mut roots = RootCertStore::empty();
    let files: Vec<&Path> = if ca_files.is_empty() {
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        extra.into_iter().collect()
    } else {
        ca_files.iter().map(PathBuf::as_path).collect()
    };
    for file in files {
        for cert in CertificateDer::pem_file_iter(file)? {
            roots.add(cert?)?;
        }
    }
    Ok(roots)
}

#[allow(deprecated)] // same ring limitation as server_config.
pub fn client_config(
    ca_files: &[PathBuf],
    tuning: &Tuning,
    max_streams: u32,
) -> Result<quinn::ClientConfig, Error> {
    let extra = std::env::var_os("NODE_EXTRA_CA_CERTS").map(PathBuf::from);
    let roots = trust_roots(ca_files, extra.as_deref())?;
    let mut crypto =
        rustls::ClientConfig::builder_with_provider(Arc::new(ring::default_provider()))
            .with_protocol_versions(&[&rustls::version::TLS13])?
            .with_root_certificates(roots)
            .with_no_client_auth();
    crypto.alpn_protocols = vec![ALPN.to_vec()];
    let mut config = quinn::ClientConfig::new(Arc::new(QuicClientConfig::try_from(crypto)?));
    config.transport_config(tuning.transport(max_streams));
    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_certificate(directory: &Path, name: &str) -> PathBuf {
        let certified = rcgen::generate_simple_self_signed(vec![format!("{name}.example.com")])
            .expect("certificate");
        let file = directory.join(format!("{name}.pem"));
        std::fs::write(&file, certified.cert.pem()).expect("write certificate");
        file
    }

    #[test]
    fn explicit_roots_replace_the_bundled_ones() {
        let directory = tempfile::tempdir().unwrap();
        let ca = write_certificate(directory.path(), "private");
        let roots = trust_roots(&[ca], None).unwrap();
        assert_eq!(roots.len(), 1);
    }

    #[test]
    fn without_explicit_roots_the_bundled_ones_and_the_extra_file_apply() {
        let directory = tempfile::tempdir().unwrap();
        let extra = write_certificate(directory.path(), "extra");
        let bundled = trust_roots(&[], None).unwrap().len();
        assert_eq!(bundled, webpki_roots::TLS_SERVER_ROOTS.len());
        assert!(bundled > 100);
        assert_eq!(trust_roots(&[], Some(&extra)).unwrap().len(), bundled + 1);
    }
}
