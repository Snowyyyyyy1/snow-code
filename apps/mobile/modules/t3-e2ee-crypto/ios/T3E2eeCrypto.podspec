Pod::Spec.new do |s|
  s.name = 'T3E2eeCrypto'
  s.version = '1.0.0'
  s.summary = 'Hardware-accelerated AES-256-GCM (CryptoKit) for Snow Code app-layer E2EE.'
  s.description = 'Provides native Apple CryptoKit AES-256-GCM seal and open primitives for Snow Code application-layer E2EE frames and HTTP chunks.'
  s.author = 'Snow Code'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
end
