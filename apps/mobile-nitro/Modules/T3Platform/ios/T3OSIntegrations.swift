#if canImport(ActivityKit)
public import ActivityKit
#endif
internal import Foundation
internal import NitroModules
internal import Security
internal import UIKit
#if canImport(WidgetKit)
internal import WidgetKit
#endif

/// Wire-compatible with T3 Connect's relay APNs Live Activity pushes (`content-state: { name, props }`).
#if canImport(ActivityKit)
@available(iOS 16.2, *)
public struct LiveActivityAttributes: ActivityAttributes {
  public var url: String?

  public struct ContentState: Codable, Hashable, Sendable {
    public var name: String
    public var props: String?

    public init(name: String, props: String?) {
      self.name = name
      self.props = props
    }
  }

  public init(url: String? = nil) {
    self.url = url
  }
}
#endif

/// Shared App Group container (`group.com.t3tools.nitrotrial`) for WidgetKit snapshots and Share Extension handoffs.
enum T3AppGroupStore {
  static let suiteName = "group.com.t3tools.nitrotrial"
  static let incomingShareKey = "t3.incomingShare.payloads"

  private static let widgetQueue = DispatchQueue(
    label: "com.t3tools.nitrotrial.widget-snapshots",
    qos: .utility
  )
  private static let lock = NSLock()
  private static var lastPublishedJsonByKind: [String: String] = [:]

  private static func defaults() -> UserDefaults? {
    UserDefaults(suiteName: suiteName)
  }

  private static func widgetKey(for kind: String) -> String {
    "t3.widget.\(kind)"
  }

  private static func widgetExpiryKey(for kind: String) -> String {
    "t3.widget.\(kind).expiries"
  }

  static func hasInstalledWidget(kind: String) async -> Bool {
    #if canImport(WidgetKit)
    return await withCheckedContinuation { continuation in
      WidgetCenter.shared.getCurrentConfigurations { result in
        switch result {
        case .success(let widgets):
          continuation.resume(returning: widgets.contains { $0.kind == kind })
        case .failure:
          continuation.resume(returning: true)
        }
      }
    }
    #else
    return true
    #endif
  }

  static func setWidgetSnapshot(kind: String, json: String, expiryTimestampsMs: [Double]) {
    let shouldPublish: Bool = lock.withLock {
      if lastPublishedJsonByKind[kind] == json { return false }
      lastPublishedJsonByKind[kind] = json
      return true
    }
    guard shouldPublish else { return }

    widgetQueue.async {
      guard let defaults = defaults() else { return }
      defaults.set(json, forKey: widgetKey(for: kind))
      defaults.set(expiryTimestampsMs, forKey: widgetExpiryKey(for: kind))
      #if canImport(WidgetKit)
      WidgetCenter.shared.reloadTimelines(ofKind: kind)
      #endif
    }
  }

  static func getIncomingSharePayloads() -> [IncomingSharePayload] {
    guard let defaults = defaults(),
      let raw = defaults.string(forKey: incomingShareKey),
      let data = raw.data(using: .utf8),
      let array = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]]
    else { return [] }

    return array.compactMap { item in
      guard let shareType = item["shareType"] as? String,
        let value = item["value"] as? String
      else { return nil }
      let mimeType = item["mimeType"] as? String ?? ""
      let originalName = item["originalName"] as? String ?? ""
      let sizeBytes: Double
      if let num = item["sizeBytes"] as? NSNumber {
        sizeBytes = num.doubleValue
      } else {
        sizeBytes = -1
      }
      return IncomingSharePayload(
        shareType: shareType,
        value: value,
        mimeType: mimeType,
        originalName: originalName,
        sizeBytes: sizeBytes
      )
    }
  }

  static func clearIncomingSharePayloads() {
    defaults()?.removeObject(forKey: incomingShareKey)
  }

  static func removeFileAtUri(_ uri: String) async {
    guard let url = URL(string: uri), url.isFileURL else { return }
    let standardized = url.standardizedFileURL.resolvingSymlinksInPath()
    let allowedRoots: [URL] = [
      try? FileManager.default.url(
        for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: false
      ),
      FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: suiteName)?
        .appendingPathComponent("incoming-share", isDirectory: true),
    ].compactMap { $0?.standardizedFileURL.resolvingSymlinksInPath() }

    let isOwned = allowedRoots.contains { root in
      let prefix = root.path.hasSuffix("/") ? root.path : root.path + "/"
      return standardized.path.hasPrefix(prefix) && standardized.path.count > prefix.count
    }
    guard isOwned else { return }
    try? FileManager.default.removeItem(at: standardized)
  }
}

/// Manages iOS ActivityKit Live Activities for `AgentActivity`.
public final class T3LiveActivityManager: @unchecked Sendable {
  public static let shared = T3LiveActivityManager()
  private static let activityName = "AgentActivity"

  private struct GatewayConfig: Equatable {
    let url: URL
    let bearerToken: String
    let deviceId: String
    let bundleId: String
    let apsEnvironment: String
  }

  private enum StorageKeys {
    static let url = "t3.liveActivity.directGateway.url"
    static let deviceId = "t3.liveActivity.directGateway.deviceId"
    static let bundleId = "t3.liveActivity.directGateway.bundleId"
    static let apsEnvironment = "t3.liveActivity.directGateway.apsEnvironment"
    static let keychainService = "com.t3tools.liveActivity.directGateway"
    static let keychainAccount = "bearerToken"
  }

  private let lock = NSLock()
  private var installed = false
  private var pushTokenListener: (any Callback<(String, String), Void>)?
  private var observerTasks: [String: Task<Void, Never>] = [:]
  private var lifecycleTasks: [Task<Void, Never>] = []
  private var lastReportedSignature: String?

  public func install() {
    let shouldStart: Bool = lock.withLock {
      if installed { return false }
      installed = true
      return true
    }
    guard shouldStart else { return }

    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      reconcileActivities(keepingNewestId: nil)

      let updatesTask = Task { [weak self] in
        for await activity in Activity<LiveActivityAttributes>.activityUpdates {
          guard let self else { return }
          guard activity.content.state.name == Self.activityName else { continue }
          self.reconcileActivities(keepingNewestId: activity.id)
          self.observePushTokens(for: activity)
          if let tokenData = activity.pushToken {
            self.handleObservedPushToken(activityId: activity.id, token: Self.hex(tokenData))
          }
        }
      }
      lock.withLock { lifecycleTasks.append(updatesTask) }

      if #available(iOS 17.2, *) {
        let startTokenTask = Task { [weak self] in
          if let initial = Activity<LiveActivityAttributes>.pushToStartToken {
            await self?.reportToGateway(activityId: nil, updateToken: nil, pushToStartToken: Self.hex(initial))
          }
          for await tokenData in Activity<LiveActivityAttributes>.pushToStartTokenUpdates {
            guard let self else { return }
            await self.reportToGateway(activityId: nil, updateToken: nil, pushToStartToken: Self.hex(tokenData))
          }
        }
        lock.withLock { lifecycleTasks.append(startTokenTask) }
      }
    }
    #endif
  }

  func configureDirectPushGateway(
    urlString: String,
    bearerToken: String,
    deviceId: String,
    bundleId: String,
    apsEnvironment: String
  ) {
    guard let url = URL(string: urlString), !bearerToken.isEmpty, !deviceId.isEmpty, !bundleId.isEmpty else {
      return
    }
    let defaults = UserDefaults.standard
    defaults.set(url.absoluteString, forKey: StorageKeys.url)
    defaults.set(deviceId, forKey: StorageKeys.deviceId)
    defaults.set(bundleId, forKey: StorageKeys.bundleId)
    defaults.set(apsEnvironment, forKey: StorageKeys.apsEnvironment)
    Self.saveKeychainToken(bearerToken)
    lock.withLock { lastReportedSignature = nil }

    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      let active = Activity<LiveActivityAttributes>.activities.filter {
        $0.content.state.name == Self.activityName
          && ($0.activityState == .active || $0.activityState == .stale)
      }
      if let newest = active.last, let tokenData = newest.pushToken {
        let token = Self.hex(tokenData)
        Task { [weak self] in
          await self?.reportToGateway(activityId: newest.id, updateToken: token, pushToStartToken: nil)
        }
      }
    }
    #endif
  }

  func clearDirectPushGateway() {
    let defaults = UserDefaults.standard
    defaults.removeObject(forKey: StorageKeys.url)
    defaults.removeObject(forKey: StorageKeys.deviceId)
    defaults.removeObject(forKey: StorageKeys.bundleId)
    defaults.removeObject(forKey: StorageKeys.apsEnvironment)
    Self.deleteKeychainToken()
    lock.withLock { lastReportedSignature = nil }
  }

  func areLiveActivitiesEnabled() -> Bool {
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      return ActivityAuthorizationInfo().areActivitiesEnabled
    }
    #endif
    return false
  }

  func setPushTokenListener(_ listener: (any Callback<(String, String), Void>)?) {
    lock.withLock { pushTokenListener = listener }
  }

  func dismissEnded() {
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      for activity in Activity<LiveActivityAttributes>.activities
      where activity.content.state.name == Self.activityName && activity.activityState == .ended {
        Task { await activity.end(nil, dismissalPolicy: .immediate) }
      }
    }
    #endif
  }

  func activeIds() -> [String] {
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      reconcileActivities(keepingNewestId: nil)
      let activities = Activity<LiveActivityAttributes>.activities.filter {
        $0.content.state.name == Self.activityName
          && ($0.activityState == .active || $0.activityState == .stale)
      }
      for activity in activities {
        observePushTokens(for: activity)
      }
      return activities.map(\.id)
    }
    #endif
    return []
  }

  func pushToken(for activityId: String) -> String? {
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      guard
        let activity = Activity<LiveActivityAttributes>.activities.first(where: {
          $0.id == activityId
        }),
        let tokenData = activity.pushToken
      else { return nil }
      return Self.hex(tokenData)
    }
    #endif
    return nil
  }

  func start(propsJson: String, staleDateMs: Double) async -> String? {
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      guard ActivityAuthorizationInfo().areActivitiesEnabled else { return nil }
      dismissEnded()
      let state = LiveActivityAttributes.ContentState(name: Self.activityName, props: propsJson)
      let staleDate: Date? = staleDateMs > 0 ? Date(timeIntervalSince1970: staleDateMs / 1000.0) : nil
      do {
        let activity = try Activity.request(
          attributes: LiveActivityAttributes(url: nil),
          content: ActivityContent(state: state, staleDate: staleDate),
          pushType: .token
        )
        reconcileActivities(keepingNewestId: activity.id)
        observePushTokens(for: activity)
        return activity.id
      } catch {
        return nil
      }
    }
    #endif
    return nil
  }

  func update(activityId: String, propsJson: String, staleDateMs: Double) async {
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      guard
        let activity = Activity<LiveActivityAttributes>.activities.first(where: {
          $0.id == activityId
        })
      else { return }
      let state = LiveActivityAttributes.ContentState(name: Self.activityName, props: propsJson)
      let staleDate: Date? = staleDateMs > 0 ? Date(timeIntervalSince1970: staleDateMs / 1000.0) : nil
      await activity.update(ActivityContent(state: state, staleDate: staleDate))
    }
    #endif
  }

  func endAll() async {
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      let activities = Activity<LiveActivityAttributes>.activities.filter {
        $0.content.state.name == Self.activityName
      }
      for activity in activities {
        cancelObserver(for: activity.id)
        await activity.end(nil, dismissalPolicy: .immediate)
      }
    }
    #endif
  }

  #if canImport(ActivityKit)
  @available(iOS 16.2, *)
  private func reconcileActivities(keepingNewestId preferredId: String?) {
    let matching = Activity<LiveActivityAttributes>.activities.filter {
      $0.content.state.name == Self.activityName
    }
    for activity in matching where activity.activityState == .ended {
      cancelObserver(for: activity.id)
      Task { await activity.end(nil, dismissalPolicy: .immediate) }
    }
    let live = matching.filter { $0.activityState == .active || $0.activityState == .stale }
    guard live.count > 1 else {
      if let only = live.first {
        observePushTokens(for: only)
      }
      return
    }
    let survivor =
      (preferredId.flatMap { id in live.first(where: { $0.id == id }) }) ?? live.last!
    for duplicate in live where duplicate.id != survivor.id {
      cancelObserver(for: duplicate.id)
      Task { await duplicate.end(nil, dismissalPolicy: .immediate) }
    }
    observePushTokens(for: survivor)
  }

  @available(iOS 16.2, *)
  private func observePushTokens(for activity: Activity<LiveActivityAttributes>) {
    let activityId = activity.id
    let alreadyObserving = lock.withLock { observerTasks[activityId] != nil }
    guard !alreadyObserving else { return }

    let task = Task { [weak self] in
      for await tokenData in activity.pushTokenUpdates {
        guard let self else { return }
        let token = Self.hex(tokenData)
        self.handleObservedPushToken(activityId: activityId, token: token)
      }
      self?.cancelObserver(for: activityId)
    }
    lock.withLock { observerTasks[activityId] = task }
  }
  #endif

  private func handleObservedPushToken(activityId: String, token: String) {
    let listener = lock.withLock { pushTokenListener }
    listener?.callAndForget(activityId, token)
    Task { [weak self] in
      await self?.reportToGateway(activityId: activityId, updateToken: token, pushToStartToken: nil)
    }
  }

  private func loadGatewayConfig() -> GatewayConfig? {
    let defaults = UserDefaults.standard
    guard
      let urlString = defaults.string(forKey: StorageKeys.url),
      let url = URL(string: urlString),
      let deviceId = defaults.string(forKey: StorageKeys.deviceId), !deviceId.isEmpty,
      let bundleId = defaults.string(forKey: StorageKeys.bundleId), !bundleId.isEmpty,
      let apsEnvironment = defaults.string(forKey: StorageKeys.apsEnvironment), !apsEnvironment.isEmpty,
      let bearerToken = Self.loadKeychainToken(), !bearerToken.isEmpty
    else {
      return nil
    }
    return GatewayConfig(
      url: url,
      bearerToken: bearerToken,
      deviceId: deviceId,
      bundleId: bundleId,
      apsEnvironment: apsEnvironment
    )
  }

  private func reportToGateway(
    activityId: String?,
    updateToken: String?,
    pushToStartToken: String?
  ) async {
    guard let config = loadGatewayConfig() else { return }
    let signature = [
      config.url.absoluteString,
      config.deviceId,
      activityId ?? "",
      updateToken ?? "",
      pushToStartToken ?? "",
    ].joined(separator: "|")
    let alreadySent = lock.withLock { lastReportedSignature == signature }
    if alreadySent { return }

    var body: [String: Any] = [
      "deviceId": config.deviceId,
      "bundleId": config.bundleId,
      "apsEnvironment": config.apsEnvironment,
      "enabled": true,
    ]
    if let activityId { body["activityId"] = activityId }
    if let updateToken { body["updateToken"] = updateToken }
    if let pushToStartToken { body["pushToStartToken"] = pushToStartToken }

    guard let payload = try? JSONSerialization.data(withJSONObject: body) else { return }

    var request = URLRequest(url: config.url)
    request.httpMethod = "POST"
    request.timeoutInterval = 15
    request.setValue("Bearer \(config.bearerToken)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = payload

    let bgTaskId = await MainActor.run { () -> UIBackgroundTaskIdentifier in
      var identifier = UIBackgroundTaskIdentifier.invalid
      identifier = UIApplication.shared.beginBackgroundTask(withName: "T3LiveActivityTokenSync") {
        if identifier != .invalid {
          UIApplication.shared.endBackgroundTask(identifier)
          identifier = .invalid
        }
      }
      return identifier
    }
    defer {
      if bgTaskId != .invalid {
        Task { @MainActor in
          UIApplication.shared.endBackgroundTask(bgTaskId)
        }
      }
    }

    for attempt in 0..<2 {
      do {
        let (_, response) = try await URLSession.shared.data(for: request)
        if let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) {
          lock.withLock { lastReportedSignature = signature }
          return
        }
        if let http = response as? HTTPURLResponse, (400..<500).contains(http.statusCode) {
          return
        }
      } catch {
        // Retry once on transient network errors while waking from lock screen.
      }
      if attempt == 0 {
        try? await Task.sleep(nanoseconds: 2_000_000_000)
      }
    }
  }

  private static func saveKeychainToken(_ token: String) {
    guard let data = token.data(using: .utf8) else { return }
    let baseQuery: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: StorageKeys.keychainService,
      kSecAttrAccount as String: StorageKeys.keychainAccount,
    ]
    SecItemDelete(baseQuery as CFDictionary)
    var addQuery = baseQuery
    addQuery[kSecValueData as String] = data
    addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    SecItemAdd(addQuery as CFDictionary, nil)
  }

  private static func loadKeychainToken() -> String? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: StorageKeys.keychainService,
      kSecAttrAccount as String: StorageKeys.keychainAccount,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    guard status == errSecSuccess, let data = item as? Data else { return nil }
    return String(data: data, encoding: .utf8)
  }

  private static func deleteKeychainToken() {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: StorageKeys.keychainService,
      kSecAttrAccount as String: StorageKeys.keychainAccount,
    ]
    SecItemDelete(query as CFDictionary)
  }

  private func cancelObserver(for activityId: String) {
    let task = lock.withLock { observerTasks.removeValue(forKey: activityId) }
    task?.cancel()
  }

  private static func hex(_ data: Data) -> String {
    data.map { String(format: "%02x", $0) }.joined()
  }
}

/// Manages iOS Home Screen Quick Actions (`UIApplicationShortcutItem`).
enum T3AppShortcutsManager {
  static func setShortcuts(_ items: [AppShortcutItem]) {
    let snapshot = items
    DispatchQueue.main.async {
      UIApplication.shared.shortcutItems = snapshot.map { item in
        let symbolName = item.icon.isEmpty
          ? (item.id == "new-task" ? "square.and.pencil" : "text.bubble")
          : item.icon
        let icon = UIApplicationShortcutIcon(systemImageName: symbolName)
        return UIApplicationShortcutItem(
          type: item.id,
          localizedTitle: item.title,
          localizedSubtitle: item.subtitle.isEmpty ? nil : item.subtitle,
          icon: icon,
          userInfo: ["href": item.href as NSSecureCoding]
        )
      }
    }
  }
}
