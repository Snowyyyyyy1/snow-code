Pod::Spec.new do |s|
  s.name = 'T3HostKey'
  s.version = '1.0.0'
  s.summary = 'Host key pins and a pinned loopback forwarder for Snow Code mobile.'
  s.description = 'Keeps the host key each paired environment presented at pairing, checks it on every TLS handshake to that host, and forwards plain loopback HTTP from players and web views over pinned TLS.'
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
end
