// UNFINISHED (#877): stopped after a design review. Not a security boundary to ship.
// Experimental second barrier for page capture (#877). Not wired into VERA.
//
// WebKit's network process never carries page traffic: it is switched off for
// the page, and every http/https load is handed to this program instead. This
// program can reach one thing only, VERA's address-guard proxy, because the
// kernel holds it to capture.sb. Run it only through that profile.
// Two system services outside both are closed off too: WebKit's connection made
// ahead of a navigation, and macOS fetching a certificate's issuer.
//
// Several switches are private WebKit settings. Each one is checked, and a
// missing one throws, so a macOS update makes capture unavailable, never open.
import Network
import ObjectiveC
import WebKit

enum BarrierUnavailable: Error { case missing(String), sandboxOff, selfTest(String) }

@available(macOS 14.0, *)
@MainActor
final class CaptureBarrier: NSObject, WKURLSchemeHandler, WKNavigationDelegate, URLSessionDataDelegate {
    /// WebKit features that open connections of their own, outside a page load.
    static let featuresOff = [
        "PeerConnectionEnabled", "LinkPreconnect", "LinkPreconnectEarlyHintsEnabled", "LinkPrefetchEnabled",
        "DNSPrefetchingEnabled", "ServiceWorkersEnabled", "SharedWorkerEnabled", "WebSocketEnabled",
        "WebTransportEnabled", "BackgroundFetchAPIEnabled", "PrivateClickMeasurementEnabled", "PushAPIEnabled",
    ]
    var onEvent: (String) -> Void = { _ in }
    /// Test fixture hosts whose self-signed certificate is accepted. Empty in real use.
    var fixtureHosts: Set<String> = []
    /// Switches left on by the harness, to prove the self-test notices. Empty in real use.
    var sabotage: Set<String> = []
    private let proxyPort: Int
    private var selfTestResults: [String: Int] = [:]
    private lazy var pageKey: Data = Data((0..<16).map { _ in UInt8.random(in: 0...255) })
    private var session: URLSession!
    private var tasks: [Int: (scheme: WKURLSchemeTask, data: URLSessionDataTask)] = [:]

    init(proxyPort: UInt16) throws {
        self.proxyPort = Int(proxyPort)
        super.init()
        try Self.requireSandbox()
        let c = URLSessionConfiguration.ephemeral
        var p = ProxyConfiguration(httpCONNECTProxy: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: proxyPort)!))
        p.allowFailover = false
        c.proxyConfigurations = [p]
        c.urlCache = nil
        session = URLSession(configuration: c, delegate: self, delegateQueue: .main)
    }

    /// Refuses to start unless the kernel really refuses a loopback connection.
    /// Port 9 (discard) is used; a refusal by the sandbox is EPERM, not ECONNREFUSED.
    private static func requireSandbox() throws {
        let s = socket(AF_INET, SOCK_DGRAM, 0)
        defer { close(s) }
        var a = sockaddr_in()
        a.sin_len = UInt8(MemoryLayout<sockaddr_in>.size); a.sin_family = sa_family_t(AF_INET)
        a.sin_port = UInt16(9).bigEndian; a.sin_addr.s_addr = inet_addr("127.0.0.1")
        let r = withUnsafePointer(to: &a) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(s, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
        guard r == -1, errno == EPERM else { throw BarrierUnavailable.sandboxOff }
    }

    func makeConfiguration() throws -> WKWebViewConfiguration {
        let c = WKWebViewConfiguration()
        c.websiteDataStore = try Self.makeStore(preconnect: sabotage.contains("allowsServerPreconnect"))
        // Nothing should use this. If a later macOS connects some new way, a
        // public name still meets the address guard.
        c.websiteDataStore.proxyConfigurations = session.configuration.proxyConfigurations
        c.preferences.isFraudulentWebsiteWarningEnabled = false
        c.preferences.javaScriptCanOpenWindowsAutomatically = false
        for key in Self.featuresOff where !sabotage.contains(key) { try Self.turnOff(key, c.preferences) }

        // The page may load nothing through WebKit's own network process.
        typealias SetBool = @convention(c) (AnyObject, Selector, Bool) -> Void
        let set = NSSelectorFromString("_setLoadsFromNetwork:")
        guard c.responds(to: set), c.responds(to: NSSelectorFromString("_loadsFromNetwork")) else { throw BarrierUnavailable.missing("_loadsFromNetwork") }
        let leaveNetwork = sabotage.contains("_loadsFromNetwork")
        unsafeBitCast(c.method(for: set), to: SetBool.self)(c, set, leaveNetwork)
        guard c.value(forKey: "_loadsFromNetwork") as? Bool == leaveNetwork else { throw BarrierUnavailable.missing("_loadsFromNetwork") }

        // WebKit refuses handlers for http/https unless it is told it does not
        // handle them itself. The answer is changed only while registering.
        guard let m = class_getClassMethod(WKWebView.self, #selector(WKWebView.handlesURLScheme(_:))) else { throw BarrierUnavailable.missing("handlesURLScheme") }
        let original = method_getImplementation(m)
        let no: @convention(block) (AnyObject, NSString) -> Bool = { _, _ in false }
        let replacement = imp_implementationWithBlock(no)
        method_setImplementation(m, replacement)
        let schemes = sabotage.contains("schemeHandler") ? [] : ["http", "https"]
        for scheme in schemes { c.setURLSchemeHandler(self, forURLScheme: scheme) }
        method_setImplementation(m, original)
        imp_removeBlock(replacement)
        guard schemes.isEmpty || c.urlSchemeHandler(forURLScheme: "http") === self, c.urlSchemeHandler(forURLScheme: "https") === self else { throw BarrierUnavailable.missing("scheme handler") }
        return c
    }

    /// A fresh private session whose network process does not connect ahead of a
    /// navigation. By default it connects straight to the page's own address,
    /// before any handler, content rule or page setting is consulted.
    private static func makeStore(preconnect: Bool) throws -> WKWebsiteDataStore {
        let make = NSSelectorFromString("initNonPersistentConfiguration"), set = NSSelectorFromString("setAllowsServerPreconnect:"), use = NSSelectorFromString("_initWithConfiguration:")
        guard let kind = NSClassFromString("_WKWebsiteDataStoreConfiguration") as? NSObject.Type, kind.instancesRespond(to: make), kind.instancesRespond(to: set),
              WKWebsiteDataStore.instancesRespond(to: use),
              let raw = (kind as AnyObject).perform(NSSelectorFromString("alloc"))?.takeUnretainedValue(),
              let settings = raw.perform(make)?.takeUnretainedValue() as? NSObject else { throw BarrierUnavailable.missing("store configuration") }
        typealias SetBool = @convention(c) (AnyObject, Selector, Bool) -> Void
        unsafeBitCast(settings.method(for: set), to: SetBool.self)(settings, set, preconnect)
        guard settings.value(forKey: "allowsServerPreconnect") as? Bool == preconnect,
              let blank = (WKWebsiteDataStore.self as AnyObject).perform(NSSelectorFromString("alloc"))?.takeUnretainedValue(),
              let store = blank.perform(use, with: settings)?.takeUnretainedValue() as? WKWebsiteDataStore, !store.isPersistent else { throw BarrierUnavailable.missing("allowsServerPreconnect") }
        return store
    }

    private static func turnOff(_ key: String, _ p: WKPreferences) throws {
        let list = NSSelectorFromString("_features"), set = NSSelectorFromString("_setEnabled:forFeature:"), get = NSSelectorFromString("_isEnabledForFeature:")
        guard (WKPreferences.self as AnyObject).responds(to: list), p.responds(to: set), p.responds(to: get),
              let all = (WKPreferences.self as AnyObject).perform(list)?.takeUnretainedValue() as? [NSObject],
              let f = all.first(where: { $0.value(forKey: "key") as? String == key }) else { throw BarrierUnavailable.missing(key) }
        typealias Set = @convention(c) (AnyObject, Selector, Bool, AnyObject) -> Void
        typealias Get = @convention(c) (AnyObject, Selector, AnyObject) -> Bool
        unsafeBitCast(p.method(for: set), to: Set.self)(p, set, false, f)
        guard !unsafeBitCast(p.method(for: get), to: Get.self)(p, get, f) else { throw BarrierUnavailable.missing(key) }
    }

    // MARK: every page load

    func webView(_ w: WKWebView, start t: WKURLSchemeTask) {
        onEvent("load \(t.request.httpMethod ?? "GET") \(t.request.url?.absoluteString.prefix(160) ?? "-")")
        guard mayFetch(t.request.url) else { return t.didFailWithError(URLError(.cannotConnectToHost)) }
        let d = session.dataTask(with: t.request)
        tasks[d.taskIdentifier] = (t, d)
        d.resume()
    }
    /// The kernel leaves one local port open, the proxy's own. A page may not name it.
    private func mayFetch(_ u: URL?) -> Bool { ["http", "https"].contains(u?.scheme ?? "") && u?.port != proxyPort }
    func webView(_ w: WKWebView, stop t: WKURLSchemeTask) {
        for (id, pair) in tasks where pair.scheme === t { tasks[id] = nil; pair.data.cancel() }
    }
    nonisolated func urlSession(_ s: URLSession, dataTask d: URLSessionDataTask, didReceive r: URLResponse, completionHandler h: @escaping (URLSession.ResponseDisposition) -> Void) {
        MainActor.assumeIsolated { tasks[d.taskIdentifier]?.scheme.didReceive(r) }
        h(.allow)
    }
    nonisolated func urlSession(_ s: URLSession, dataTask d: URLSessionDataTask, didReceive b: Data) {
        MainActor.assumeIsolated { tasks[d.taskIdentifier]?.scheme.didReceive(b) }
    }
    nonisolated func urlSession(_ s: URLSession, task d: URLSessionTask, didCompleteWithError e: Error?) {
        MainActor.assumeIsolated {
            guard let t = tasks.removeValue(forKey: d.taskIdentifier)?.scheme else { return }
            if let e, let u = t.request.url, u.host == "127.0.0.1", u.path.hasPrefix("/self-test/") {
                selfTestResults[u.lastPathComponent] = (e as NSError).domain == NSPOSIXErrorDomain ? (e as NSError).code : -1
            }
            if let e { onEvent("refused \((e as NSError).code) \(t.request.url?.absoluteString.prefix(120) ?? "-")"); t.didFailWithError(e) } else { t.didFinish() }
        }
    }
    /// Tells WebKit about a redirect, so the page's address and origin stay right.
    nonisolated func urlSession(_ s: URLSession, task d: URLSessionTask, willPerformHTTPRedirection r: HTTPURLResponse, newRequest n: URLRequest, completionHandler h: @escaping (URLRequest?) -> Void) {
        MainActor.assumeIsolated {
            let q = NSSelectorFromString("_didPerformRedirection:newRequest:")
            guard let t = tasks[d.taskIdentifier]?.scheme as? NSObject, t.responds(to: q), mayFetch(n.url) else { d.cancel(); return h(nil) }
            onEvent("redirect \(n.url?.absoluteString.prefix(160) ?? "-")")
            typealias F = @convention(c) (AnyObject, Selector, AnyObject, AnyObject) -> Void
            unsafeBitCast(t.method(for: q), to: F.self)(t, q, r, n as NSURLRequest)
            // Telling WebKit can cancel the load, which removes it from the table.
            h(tasks[d.taskIdentifier] == nil ? nil : n)
        }
    }
    private func keepOffline(_ t: SecTrust) -> Bool {
        if sabotage.contains("certificateFetch") { return true }
        var allowed = DarwinBoolean(true)
        return SecTrustSetNetworkFetchAllowed(t, false) == errSecSuccess && SecTrustGetNetworkFetchAllowed(t, &allowed) == errSecSuccess && !allowed.boolValue
    }
    /// Checks certificates without letting macOS fetch anything for them. A site's
    /// certificate can name any address as the place to get its issuer, and the
    /// system process that fetches it (trustd) is outside the sandbox and the proxy.
    nonisolated func urlSession(_ s: URLSession, task: URLSessionTask, didReceive c: URLAuthenticationChallenge, completionHandler h: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard c.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust, let t = c.protectionSpace.serverTrust else {
            // Passwords and client certificates: carry on without, never ask.
            let method = c.protectionSpace.authenticationMethod
            MainActor.assumeIsolated { onEvent("no-credential \(method)") }
            return h(.rejectProtectionSpace, nil)
        }
        let (quiet, fixture) = MainActor.assumeIsolated { (keepOffline(t), fixtureHosts.contains(c.protectionSpace.host)) }
        guard quiet else { return h(.cancelAuthenticationChallenge, nil) }
        let started = SecTrustEvaluateAsyncWithError(t, .main) { t, ok, _ in
            if ok || fixture { h(.useCredential, URLCredential(trust: t)) } else { h(.cancelAuthenticationChallenge, nil) }
        }
        if started != errSecSuccess { h(.cancelAuthenticationChallenge, nil) }
    }

    // MARK: self-test

    /// Proves the barrier is on before any page loads. A built-in page tries a
    /// loopback listener (the canary) held by the program that started this one.
    /// Three things must hold: every load came here and the kernel refused it, the
    /// page has no feature that connects by itself, and the canary heard nothing.
    /// Only the starting program can see the last, so this waits for its word.
    func selfTest(_ configuration: WKWebViewConfiguration, canary: UInt16, trap: Data, clear: () async -> Bool) async throws {
        let at = "http://127.0.0.1:\(canary)"
        let expected: Set<String> = ["picture", "script", "style", "frame", "fetch", "worker"]
        let html = """
        <link rel="preconnect" href="\(at)"><link rel="stylesheet" href="\(at)/self-test/style">
        <img src="\(at)/self-test/picture"><iframe src="\(at)/self-test/frame"></iframe>
        <script>
        const quiet = (f) => { try { Promise.resolve(f()).catch(() => {}); } catch {} };
        quiet(() => fetch("\(at)/self-test/fetch"));
        quiet(() => new Worker(URL.createObjectURL(new Blob(['fetch("\(at)/self-test/worker").catch(()=>{})']))));
        quiet(() => new WebSocket("ws://127.0.0.1:\(canary)/"));
        quiet(async () => {
          const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:\(canary)" }, { urls: "turn:127.0.0.1:\(canary)?transport=tcp", username: "u", credential: "c" }] });
          pc.createDataChannel("x"); await pc.setLocalDescription(await pc.createOffer()); window.kept = pc;
        });
        </script><script src="\(at)/self-test/script"></script>
        """
        let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 100, height: 100), configuration: configuration)
        view.navigationDelegate = self
        defer { view.stopLoading(); view.navigationDelegate = nil }
        view.loadHTMLString(html, baseURL: URL(string: "http://self-test.invalid/"))
        func settle(_ names: Set<String>) async throws {
            for _ in 0..<100 where !names.isSubset(of: selfTestResults.keys) { try await Task.sleep(nanoseconds: 50_000_000) }
            for name in names where selfTestResults[name] != Int(EPERM) {
                throw BarrierUnavailable.selfTest("\(name) was \(selfTestResults[name].map { "refused with \($0), not by the kernel" } ?? "not handed over")")
            }
        }
        try await settle(expected)
        let found = try await view.evaluateJavaScript("['RTCPeerConnection','WebSocket','WebTransport','SharedWorker'].filter(n => n in window).concat('serviceWorker' in navigator ? ['serviceWorker'] : []).join()") as? String
        guard found == "" else { throw BarrierUnavailable.selfTest("the page still has \(found ?? "no answer")") }
        // WebKit's connection ahead of a navigation.
        view.load(URLRequest(url: URL(string: "\(at)/self-test/navigation")!))
        try await settle(["navigation"])
        // A certificate that names the canary as the place to fetch its issuer. It
        // can never be trusted; checking it must also stay silent.
        var trust: SecTrust?
        guard let leaf = SecCertificateCreateWithData(nil, trap as CFData),
              SecTrustCreateWithCertificates(leaf, SecPolicyCreateSSL(true, "self-test.invalid" as CFString), &trust) == errSecSuccess, let trust, keepOffline(trust)
        else { throw BarrierUnavailable.selfTest("the test certificate could not be checked offline") }
        let trusted = await withCheckedContinuation { (answer: CheckedContinuation<Bool, Never>) in
            if SecTrustEvaluateAsyncWithError(trust, .main, { _, ok, _ in answer.resume(returning: ok) }) != errSecSuccess { answer.resume(returning: true) }
        }
        guard !trusted else { throw BarrierUnavailable.selfTest("the test certificate was not refused") }
        guard await clear() else { throw BarrierUnavailable.selfTest("the canary was reached, or its keeper gave no word") }
        onEvent("self-test passed")
    }

    /// WebKit wraps keys a page wants to keep, and by default fetches the wrapping
    /// key from the login Keychain, with a prompt. Give it a throwaway key instead.
    @objc(_webCryptoMasterKeyForWebView:completionHandler:)
    func webCryptoMasterKey(for w: WKWebView, completionHandler h: @escaping (NSData?) -> Void) {
        onEvent("throwaway page key given")
        h(pageKey as NSData)
    }

    // MARK: no other schemes, no downloads

    func webView(_ w: WKWebView, decidePolicyFor a: WKNavigationAction, decisionHandler h: @escaping (WKNavigationActionPolicy) -> Void) {
        let ok = ["http", "https", "about", "data", "blob"].contains(a.request.url?.scheme?.lowercased() ?? "") && !a.shouldPerformDownload && a.targetFrame != nil
        if !ok { onEvent("policy-cancel \(a.request.url?.absoluteString.prefix(120) ?? "-")") }
        h(ok ? .allow : .cancel)
    }
    func webView(_ w: WKWebView, decidePolicyFor r: WKNavigationResponse, decisionHandler h: @escaping (WKNavigationResponsePolicy) -> Void) {
        h(r.canShowMIMEType ? .allow : .cancel)
    }
    func webView(_ w: WKWebView, didFinish n: WKNavigation!) { onEvent("nav finished \(w.url?.absoluteString ?? "-")") }
    func webView(_ w: WKWebView, didFail n: WKNavigation!, withError e: Error) { onEvent("nav failed \((e as NSError).code)") }
    func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) { onEvent("nav provisional-failed \((e as NSError).domain) \((e as NSError).code)") }
    func webViewWebContentProcessDidTerminate(_ w: WKWebView) { onEvent("nav web-process-ended") }
}
