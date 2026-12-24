// Opens one page for the #877 route run, then prints what the page saw. The
// verdict comes from the private service's log, never from this output.
//   probe MODE PROXY_PORT|none URL SECONDS [html=FILE] [on=Feature]...
//         [leave-on=SWITCH] [canary=PORT trap=CERTIFICATE]
// MODE: open (WebKit as is), rules (WebKit's own controls), barrier (the choice)
import AppKit
import Network
import WebKit

@available(macOS 14.0, *)
@MainActor
final class Events: NSObject, WKNavigationDelegate {
    func webView(_ w: WKWebView, didFinish n: WKNavigation!) { print("nav finished \(w.url?.absoluteString ?? "-")") }
    func webView(_ w: WKWebView, didFail n: WKNavigation!, withError e: Error) { print("nav failed \((e as NSError).code)") }
    func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) { print("nav provisional-failed \((e as NSError).domain) \((e as NSError).code)") }
    func webView(_ w: WKWebView, didReceive c: URLAuthenticationChallenge, completionHandler h: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        if fixtures.contains(c.protectionSpace.host), let t = c.protectionSpace.serverTrust { h(.useCredential, URLCredential(trust: t)) } else { h(.performDefaultHandling, nil) }
    }
}
let fixtures: Set<String> = ["article.fixture.example", "localhost", "mtls.fixture.example"]

nonisolated(unsafe) var cleared = false

func setFeature(_ p: WKPreferences, _ key: String, _ on: Bool) {
    let all = (WKPreferences.self as AnyObject).perform(NSSelectorFromString("_features"))?.takeUnretainedValue() as? [NSObject] ?? []
    guard let f = all.first(where: { $0.value(forKey: "key") as? String == key }) else { print("feature-missing \(key)"); exit(4) }
    let q = NSSelectorFromString("_setEnabled:forFeature:")
    typealias F = @convention(c) (AnyObject, Selector, Bool, AnyObject) -> Void
    unsafeBitCast(p.method(for: q), to: F.self)(p, q, on, f)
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
        // probe reach none ADDRESS...: the errno of connecting a socket to each.
        // A UDP connect sends nothing; "tcp:" makes a real connection to port 80.
        if a.count >= 4, a[1] == "reach" {
            for address in a.dropFirst(3) {
                let tcp = address.hasPrefix("tcp:")
                var hints = addrinfo(), found: UnsafeMutablePointer<addrinfo>?
                hints.ai_flags = AI_NUMERICHOST; hints.ai_socktype = tcp ? SOCK_STREAM : SOCK_DGRAM
                guard getaddrinfo(String(address.dropFirst(tcp ? 4 : 0)), "80", &hints, &found) == 0, let to = found?.pointee else { print("reach \(address) unreadable"); continue }
                let s = socket(to.ai_family, to.ai_socktype, 0)
                print("reach \(address) \(connect(s, to.ai_addr, to.ai_addrlen) == 0 ? 0 : errno)")
                close(s); freeaddrinfo(found)
            }
            exit(0)
        }
        guard a.count >= 5, let url = URL(string: a[3]), let seconds = Double(a[4]) else { print("usage: probe MODE PORT|none URL SECONDS"); exit(2) }
        setvbuf(stdout, nil, _IOLBF, 0)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let events = Events()
        var barrier: CaptureBarrier?
        let config: WKWebViewConfiguration
        if a[1] == "barrier" {
            do {
                let b = try CaptureBarrier(proxyPort: UInt16(a[2])!)
                b.onEvent = { print($0) }
                b.fixtureHosts = fixtures
                b.sabotage = Set(a.compactMap { $0.hasPrefix("leave-on=") ? String($0.dropFirst(9)) : nil })
                config = try b.makeConfiguration()
                barrier = b
            } catch { print("barrier-unavailable \(error)"); exit(5) }
        } else {
            config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            if a[2] != "none" {
                var p = ProxyConfiguration(httpCONNECTProxy: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(a[2])!))
                p.allowFailover = false
                config.websiteDataStore.proxyConfigurations = [p]
            }
            if a[1] == "rules" { for k in ["PeerConnectionEnabled", "LinkPreconnect", "LinkPreconnectEarlyHintsEnabled"] { setFeature(config.preferences, k, false) } }
            for f in a.dropFirst(5) where f.hasPrefix("on=") { setFeature(config.preferences, String(f.dropFirst(3)), true) }
        }
        config.mediaTypesRequiringUserActionForPlayback = []
        let store = config.websiteDataStore
        let frame = NSRect(x: 0, y: 0, width: 640, height: 480)
        let view = WKWebView(frame: frame, configuration: config)
        let window = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopWindow)) - 1) // behind the desktop
        window.contentView = view
        window.orderFront(nil)
        view.navigationDelegate = barrier ?? events
        var shown = ""
        Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
            MainActor.assumeIsolated {
                let now = "pids \(pidOf(store, "_networkProcessIdentifier")) \(pidOf(view, "_webProcessIdentifier")) \(pidOf(view, "_gpuProcessIdentifier"))"
                if now != shown { shown = now; print(now) }
            }
        }
        let load = {
            if let f = a.first(where: { $0.hasPrefix("html=") }) { _ = view.loadHTMLString(try! String(contentsOfFile: String(f.dropFirst(5)), encoding: .utf8), baseURL: url) }
            else { _ = view.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)) }
        }
        let begin = {
        if a[1] == "rules" {
            let hosts = ["[0-9.]+", "\\\\[.*", "localhost\\\\.?", ".*\\\\.localhost\\\\.?", ".*\\\\.local\\\\.?"]
            let rules = hosts.flatMap { h in ["[:/]", "$"].map { "{\"trigger\":{\"url-filter\":\"^[a-z]+://\(h)\($0)\"},\"action\":{\"type\":\"block\"}}" } }
            WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "vera-877-trial", encodedContentRuleList: "[\(rules.joined(separator: ","))]") { list, error in
                guard let list else { print("rules-failed \(String(describing: error))"); exit(4) }
                view.configuration.userContentController.add(list); load()
            }
        } else { load() }
        if let shot = a.first(where: { $0.hasPrefix("shot=") }) {
            DispatchQueue.main.asyncAfter(deadline: .now() + seconds - 2) {
                view.takeSnapshot(with: nil) { image, _ in
                    if let d = image?.tiffRepresentation, let png = NSBitmapImageRep(data: d)?.representation(using: .png, properties: [:]) { try? png.write(to: URL(fileURLWithPath: String(shot.dropFirst(5)))) }
                }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) {
            let js = "JSON.stringify({url:location.href.slice(0,90),title:document.title,secure:isSecureContext,rtc:typeof RTCPeerConnection,ws:typeof WebSocket,sw:('serviceWorker' in navigator),bytes:document.documentElement.outerHTML.length,words:(document.body?document.body.innerText.split(/\\s+/).length:0),height:document.documentElement.scrollHeight,sheets:document.styleSheets.length,fonts:[...document.fonts].filter(f=>f.status=='loaded').length+'/'+document.fonts.size,images:[...document.images].filter(i=>i.naturalWidth>0).length+'/'+document.images.length,frames:document.querySelectorAll('iframe').length,seen:window.__seen||null})"
            view.evaluateJavaScript(js) { r, e in print("page \(r ?? e?.localizedDescription ?? "nil")"); exit(0) }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds + 5) { print("page no-answer"); exit(3) }
        }
        if let barrier {
            Task { @MainActor in
                do {
                    guard let canary = a.compactMap({ $0.hasPrefix("canary=") ? UInt16($0.dropFirst(7)) : nil }).first,
                          let trap = a.compactMap({ $0.hasPrefix("trap=") ? Data(base64Encoded: String($0.dropFirst(5))) : nil }).first else { throw BarrierUnavailable.selfTest("no canary was given") }
                    try await barrier.selfTest(config, canary: canary, trap: trap) {
                        print("self-test ready")
                        return await withCheckedContinuation { answer in
                            DispatchQueue.global().async { answer.resume(returning: readLine() == "clear") }
                            DispatchQueue.main.asyncAfter(deadline: .now() + 10) { if !cleared { print("barrier-unavailable no word from the canary"); exit(6) } }
                        }
                    }
                    cleared = true
                    begin()
                } catch { print("barrier-unavailable \(error)"); exit(6) }
            }
        } else { begin() }
        withExtendedLifetime((window, view, events, barrier)) { app.run() }
    }
}
