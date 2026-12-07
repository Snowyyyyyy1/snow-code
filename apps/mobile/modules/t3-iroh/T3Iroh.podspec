Pod::Spec.new do |s|
  s.name = 'T3Iroh'
  s.version = '1.0.0'
  s.summary = 'Direct (iroh QUIC) routes for Snow Code mobile.'
  s.description = 'Runs loopback forwarders that carry connections to a paired host over iroh QUIC, built from native/iroh-direct.'
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = 'ios/*.swift'
  # Without the library (scripts/build-iroh.sh not run), the module reports itself unavailable
  # and the app never offers the route.
  if File.exist?(File.join(__dir__, 'Vendor/T3IrohFFI.xcframework'))
    s.vendored_frameworks = 'Vendor/T3IrohFFI.xcframework'
    s.frameworks = 'Network', 'Security', 'SystemConfiguration'
    s.libraries = 'resolv'
  end
end
