// Containment probe: opens one page in WKWebView, optionally through a proxy,
// waits a fixed time, then prints what the page saw. The verdict comes from the
// private service's log, not from this output.
import AppKit
import Network
import WebKit

@available(macOS 14.0, *)
@MainActor
final class Probe: NSObject, WKNavigationDelegate, WKUIDelegate {
    // Printed at once, with the time, so the harness can tell a load in progress.
    func say(_ event: String) { print("nav \(event) at=\(Int(Date().timeIntervalSince1970 * 1000))") }
    let trustHosts: Set<String> = ["article.fixture.example", "localhost"]
    func webView(_ w: WKWebView, didCommit n: WKNavigation!) { say("arriving \(w.url?.absoluteString ?? "-")") }
    func webView(_ w: WKWebView, didFinish n: WKNavigation!) { say("finished \(w.url?.absoluteString ?? "-")") }
    func webView(_ w: WKWebView, didFail n: WKNavigation!, withError e: Error) { say("failed \((e as NSError).domain) \((e as NSError).code)") }
    func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) {
        say("provisional-failed \((e as NSError).domain) \((e as NSError).code) \(e.localizedDescription)")
    }
    // Accept the harness's own self-signed certificate for the fixture host only.
    func webView(_ w: WKWebView, didReceive c: URLAuthenticationChallenge,
                 completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        if trustHosts.contains(c.protectionSpace.host), let t = c.protectionSpace.serverTrust {
            completionHandler(.useCredential, URLCredential(trust: t))
        } else { completionHandler(.performDefaultHandling, nil) }
    }
}

/// Turns on a WebKit feature that is off by default, so a control can show it.
func turnOn(_ key: String, _ p: WKPreferences) {
    let all = (WKPreferences.self as AnyObject).perform(NSSelectorFromString("_features"))?.takeUnretainedValue() as? [NSObject] ?? []
    guard let f = all.first(where: { $0.value(forKey: "key") as? String == key }) else { print("feature-missing \(key)"); exit(4) }
    let q = NSSelectorFromString("_setEnabled:forFeature:")
    typealias F = @convention(c) (AnyObject, Selector, Bool, AnyObject) -> Void
    unsafeBitCast(p.method(for: q), to: F.self)(p, q, true, f)
}

func pidOf(_ o: NSObject, _ name: String) -> Int32 {
    let s = NSSelectorFromString(name)
    guard o.responds(to: s), let m = o.method(for: s) else { return -1 }
    typealias F = @convention(c) (AnyObject, Selector) -> Int32
    return unsafeBitCast(m, to: F.self)(o, s)
}

@main
struct Main {
    @MainActor static func main() {
        guard #available(macOS 14.0, *) else { print("macOS 14 or later required"); exit(2) }
        let a = CommandLine.arguments
        guard a.count >= 4, let url = URL(string: a[2]), let seconds = Double(a[3]) else {
            print("usage: probe PROXY_PORT|none URL SECONDS [mitigate] [features]"); exit(2)
        }
        setvbuf(stdout, nil, _IOLBF, 0)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let store = WKWebsiteDataStore.nonPersistent()
        if a[1] != "none" {
            var p = ProxyConfiguration(httpCONNECTProxy: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(a[1])!))
            p.allowFailover = false
            store.proxyConfigurations = [p]
        }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = store
        config.mediaTypesRequiringUserActionForPlayback = []
        if a.contains("features") { for key in ["DNSPrefetchingEnabled", "EnumeratingAllNetworkInterfacesEnabled"] { turnOn(key, config.preferences) } }
        let frame = NSRect(x: 0, y: 0, width: 800, height: 900)
        let view = WKWebView(frame: frame, configuration: config)
        let window = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.contentView = view
        window.orderFront(nil)
        let d = Probe()
        view.navigationDelegate = d
        view.uiDelegate = d
        let load = { _ = view.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)) }
        if a.contains("mitigate") {
            // Trial only: refuse IP-literal and local-name URLs in WebKit itself and turn WebRTC off.
            let off = NSSelectorFromString("_setPeerConnectionEnabled:")
            if config.preferences.responds(to: off), let m = config.preferences.method(for: off) {
                typealias F = @convention(c) (AnyObject, Selector, Bool) -> Void
                unsafeBitCast(m, to: F.self)(config.preferences, off, false)
            } else { print("webrtc-switch-missing") }
            let hosts = ["[0-9.]+", "\\\\[.*", "localhost\\\\.?", ".*\\\\.localhost\\\\.?", ".*\\\\.local\\\\.?"]
            let rules = hosts.flatMap { h in ["[:/]", "$"].map { end in
                "{\"trigger\":{\"url-filter\":\"^[a-z]+://\(h)\(end)\"},\"action\":{\"type\":\"block\"}}" } }
            WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "vera-873-trial", encodedContentRuleList: "[\(rules.joined(separator: ","))]") { list, error in
                guard let list else { print("rules-failed \(String(describing: error))"); exit(4) }
                view.configuration.userContentController.add(list); load()
            }
        } else { load() }
        var shown = ""
        Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
            MainActor.assumeIsolated {
                let now = "pids \(pidOf(store, "_networkProcessIdentifier")) \(pidOf(view, "_webProcessIdentifier")) \(pidOf(view, "_gpuProcessIdentifier"))"
                if now != shown { shown = now; print(now) }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) {
            let js = "JSON.stringify({title:document.title,secure:isSecureContext,sw:('serviceWorker' in navigator),rtc:(typeof RTCPeerConnection),wt:(typeof WebTransport),bytes:document.documentElement.outerHTML.length,images:[...document.images].filter(i=>i.naturalWidth>0).length,seen:window.__seen||null,text:(document.body?document.body.innerText:'').slice(0,160)})"
            view.evaluateJavaScript(js) { r, e in
                print("page \(r ?? e?.localizedDescription ?? "nil")")
                exit(0)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds + 5) { print("page no-answer"); exit(3) }
        withExtendedLifetime((window, view, d)) { app.run() }
    }
}
