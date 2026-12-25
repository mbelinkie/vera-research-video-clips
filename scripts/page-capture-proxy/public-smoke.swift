// Public HTTPS smoke only. This is not a containment or fail-closed proof.
import AppKit
import Network
import WebKit

@available(macOS 14.0, *)
@MainActor
final class PublicSmoke: NSObject, WKNavigationDelegate {
    private var finished = false
    var status: Int?

    func finish(_ success: Bool) {
        guard !finished else { return }
        finished = true
        print(success ? "public-navigation-finished" : "public-navigation-failed")
        exit(success ? 0 : 1)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        finish(status.map { (200..<300).contains($0) } ?? false)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        finish(false)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        finish(false)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        finish(false)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if response.isForMainFrame { status = (response.response as? HTTPURLResponse)?.statusCode }
        decisionHandler(.allow)
    }
}

@main
struct SmokeMain {
    @MainActor static func main() {
        guard #available(macOS 14.0, *) else { print("macOS 14 or later required"); exit(2) }
        guard CommandLine.arguments.count == 2,
              let number = UInt16(CommandLine.arguments[1]), number > 0,
              let port = NWEndpoint.Port(rawValue: number) else {
            print("usage: public-smoke LOOPBACK_PROXY_PORT"); exit(2)
        }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let store = WKWebsiteDataStore.nonPersistent()
        let endpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: port)
        var proxy = ProxyConfiguration(httpCONNECTProxy: endpoint)
        proxy.allowFailover = false
        store.proxyConfigurations = [proxy]
        let config = WKWebViewConfiguration()
        config.websiteDataStore = store
        let frame = NSRect(x: 0, y: 0, width: 640, height: 480)
        let view = WKWebView(frame: frame, configuration: config)
        let window = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.contentView = view
        window.orderFront(nil)
        let delegate = PublicSmoke()
        view.navigationDelegate = delegate
        let url = URL(string: "https://example.com/")!
        view.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) { delegate.finish(false) }
        withExtendedLifetime((window, view, delegate)) { app.run() }
    }
}
