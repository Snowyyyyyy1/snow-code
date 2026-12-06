//! rustls configurations for the QUIC connection. QUIC requires TLS 1.3.

use std::{path::PathBuf, sync::Arc};

use quinn::crypto::rustls::{QuicClientConfig, QuicServerConfig};
use rustls::{
    RootCertStore,
    crypto::ring,
    pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
};

use crate::{config::Tuning, proto::ALPN};

type Error = Box<dyn std::error::Error + Send + Sync>;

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
    Ok(config)
}

/// Trusts the system roots, `NODE_EXTRA_CA_CERTS` (the variable Node reads for the TCP path, so
/// both paths accept the same relay certificate), and `ca_files`.
#[allow(deprecated)] // same ring limitation as server_config.
pub fn client_config(
    ca_files: &[PathBuf],
    tuning: &Tuning,
    max_streams: u32,
) -> Result<quinn::ClientConfig, Error> {
    let mut roots = RootCertStore::empty();
    roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
    let extra = std::env::var_os("NODE_EXTRA_CA_CERTS").map(PathBuf::from);
    for file in ca_files.iter().chain(extra.iter()) {
        for cert in CertificateDer::pem_file_iter(file)? {
            roots.add(cert?)?;
        }
    }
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
