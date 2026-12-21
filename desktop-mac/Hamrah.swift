import AppKit
import WebKit

@main @MainActor
final class Hamrah: NSObject, NSApplicationDelegate, NSToolbarDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private var window: NSWindow!
    private var web: WKWebView!
    private let controls: [(id: String, image: String, label: String, action: Selector)] = [
        ("back", "chevron.left", "بازگشت", #selector(goBack)),
        ("forward", "chevron.right", "جلو", #selector(goForward)),
        ("refresh", "arrow.clockwise", "بارگذاری دوباره", #selector(refresh)),
        ("home", "house", "خانه", #selector(home))
    ]

    static func main() {
        let application = NSApplication.shared
        let delegate = Hamrah()
        application.setActivationPolicy(.regular)
        application.delegate = delegate
        withExtendedLifetime(delegate) { application.run() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMenus()
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = true
        let frame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1200, height: 850)
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: min(1120, frame.width * 0.9),
            height: min(780, frame.height * 0.86)), styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        window.title = "همراه"
        window.minSize = NSSize(width: 420, height: 500)
        window.isReleasedWhenClosed = false
        window.contentView = web
        let toolbar = NSToolbar(identifier: "Hamrah")
        toolbar.delegate = self
        toolbar.displayMode = .iconOnly
        window.toolbarStyle = .unifiedCompact
        window.toolbar = toolbar
        window.center()
        window.setFrameAutosaveName("HamrahChatWindow")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
        home()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    private func installMenus() {
        let menu = NSMenu()
        func section(_ title: String) -> NSMenu {
            let submenu = NSMenu(title: title)
            let item = NSMenuItem()
            item.submenu = submenu
            menu.addItem(item)
            return submenu
        }
        let app = section("همراه")
        app.addItem(withTitle: "دربارهٔ همراه", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "پنهان کردن همراه", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "خروج از همراه", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let edit = section("ویرایش")
        edit.addItem(withTitle: "واگرد", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "انجام دوباره", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "بریدن", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "کپی", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "چسباندن", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "انتخاب همه", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let view = section("نمایش")
        for (control, key) in zip(controls, ["[", "]", "r", ""]) {
            view.addItem(withTitle: control.label, action: control.action, keyEquivalent: key).target = self
        }
        view.addItem(.separator())
        view.addItem(withTitle: "کوچک کردن پنجره", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        view.addItem(withTitle: "بستن پنجره", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        NSApp.mainMenu = menu
    }

    func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        controls.map { NSToolbarItem.Identifier($0.id) }
    }

    func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        toolbarDefaultItemIdentifiers(toolbar)
    }

    func toolbar(_ toolbar: NSToolbar, itemForItemIdentifier id: NSToolbarItem.Identifier,
                 willBeInsertedIntoToolbar flag: Bool) -> NSToolbarItem? {
        guard let control = controls.first(where: { $0.id == id.rawValue }) else { return nil }
        let item = NSToolbarItem(itemIdentifier: id)
        item.label = control.label
        item.toolTip = control.label
        item.image = NSImage(systemSymbolName: control.image, accessibilityDescription: control.label)
        item.action = control.action
        item.target = self
        return item
    }

    @objc private func goBack() { if web.canGoBack { web.goBack() } }
    @objc private func goForward() { if web.canGoForward { web.goForward() } }
    @objc private func refresh() { if web.url == nil { home() } else { web.reload() } }
    @objc private func home() { web.load(URLRequest(url: Navigation.home)) }

    private func alert(_ text: String, detail: String = "") -> NSAlert {
        let panel = NSAlert()
        panel.messageText = text
        panel.informativeText = detail
        panel.alertStyle = .informational
        return panel
    }

    private func offerBrowser(_ url: URL) {
        guard window.attachedSheet == nil else { return }
        let panel = alert("این پیوند در مرورگر باز شود؟", detail: url.host ?? "")
        panel.addButton(withTitle: "باز کردن")
        panel.addButton(withTitle: "انصراف")
        panel.beginSheetModal(for: window) { answer in
            if answer == .alertFirstButtonReturn { NSWorkspace.shared.open(url) }
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        if action.targetFrame?.isMainFrame == false {
            return decisionHandler(Navigation.embeddedPage(url) ? .allow : .cancel)
        }
        if action.shouldPerformDownload {
            return decisionHandler(action.sourceFrame.isMainFrame && Navigation.downloadable(url) ? .download : .cancel)
        }
        if Navigation.internalPage(url) {
            if action.targetFrame != nil { return decisionHandler(.allow) }
            decisionHandler(.cancel)
            if action.sourceFrame.isMainFrame && action.navigationType == .linkActivated { web.load(action.request) }
            return
        }
        decisionHandler(.cancel)
        // The account-link flow uses location.assign after a button press.
        // No external URL can open without an explicit native confirmation.
        let accountLink = action.navigationType == .other && url.host == "accounts.google.com"
        if action.sourceFrame.isMainFrame && Navigation.secure(url) && action.request.httpMethod == "GET" &&
            (action.navigationType == .linkActivated || accountLink) {
            offerBrowser(url)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard let url = response.response.url else { return decisionHandler(.cancel) }
        if !response.isForMainFrame {
            return decisionHandler(Navigation.embeddedPage(url) ? .allow : .cancel)
        }
        guard Navigation.internalPage(url) else { return decisionHandler(.cancel) }
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")
        let attachment = disposition?.lowercased().hasPrefix("attachment") == true
        decisionHandler(attachment || !response.canShowMIMEType ? .download : .allow)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        window.subtitle = "در حال اتصال…"
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        window.subtitle = Navigation.home.host ?? ""
    }

    private func failed(_ error: Error) {
        let e = error as NSError
        if (e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled) ||
            (e.domain == "WebKitErrorDomain" && e.code == 102) { return }
        window.subtitle = "اتصال برقرار نشد"
        guard window.attachedSheet == nil else { return }
        let panel = alert("صفحه باز نشد", detail: "اتصال اینترنت رو بررسی کن و دوباره تلاش کن.")
        panel.addButton(withTitle: "تلاش دوباره")
        panel.addButton(withTitle: "بستن")
        panel.beginSheetModal(for: window) { [weak self] answer in
            if answer == .alertFirstButtonReturn { self?.home() }
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(error) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed(error) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) { decisionHandler(.deny) }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard frame.isMainFrame, let url = webView.url, Navigation.internalPage(url),
              window.attachedSheet == nil else { return completionHandler(nil) }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = !parameters.allowsDirectories
        panel.beginSheetModal(for: window) { choice in
            completionHandler(choice == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        guard frame.isMainFrame, window.attachedSheet == nil else { return completionHandler() }
        alert("همراه", detail: message).beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard frame.isMainFrame, window.attachedSheet == nil else { return completionHandler(false) }
        let panel = alert("همراه", detail: message)
        panel.addButton(withTitle: "ادامه")
        panel.addButton(withTitle: "انصراف")
        panel.beginSheetModal(for: window) { answer in completionHandler(answer == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, decisionHandler: @escaping (WKDownload.RedirectPolicy) -> Void) {
        decisionHandler(request.url.map(Navigation.internalPage) == true ? .allow : .cancel)
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        guard let url = response.url, Navigation.downloadable(url),
              window.attachedSheet == nil else { return completionHandler(nil) }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = (suggestedFilename as NSString).lastPathComponent
        panel.canCreateDirectories = true
        panel.isExtensionHidden = false
        panel.beginSheetModal(for: window) { choice in
            completionHandler(choice == .OK ? panel.url : nil)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        guard (error as NSError).code != NSURLErrorCancelled, window.attachedSheet == nil else { return }
        alert("ذخیرهٔ فایل انجام نشد", detail: "نام تازه‌ای انتخاب کن و دوباره امتحان کن.").beginSheetModal(for: window)
    }
}
