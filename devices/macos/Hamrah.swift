import AppKit
import ApplicationServices
import Carbon.HIToolbox
import ScreenCaptureKit
import Vision

@main @MainActor
enum Hamrah {
    // This state lives only inside the helper that displayed the consent sheet.
    // No command, environment variable or network response can create a grant.
    struct Grant {
        let parent: pid_t
        let deadline: ContinuousClock.Instant
        let until: Double
        let apps: [NSRunningApplication]
        func check() throws {
            guard getppid() == parent, ContinuousClock.now < deadline,
                  Date().timeIntervalSince1970 * 1000 < until else { throw Refusal.sharingOff }
        }
        func includes(_ app: NSRunningApplication) -> Bool {
            apps.contains {
                !$0.isTerminated && $0.processIdentifier == app.processIdentifier &&
                $0.bundleIdentifier == app.bundleIdentifier && $0.launchDate == app.launchDate
            }
        }
    }
    private static var grant: Grant?
    static let blocked = ["terminal", "iterm", "ghostty", "warp", "alacritty", "loginwindow", "securityagent",
                          "authorization", "authentication", "systempreferences", "systemsettings", "password",
                          "keychain", "spotlight", "hamrah.local", "coreauth", "securityui", "screenlock"]

    static func canDelegate(_ app: NSRunningApplication) -> Bool {
        guard app.activationPolicy == .regular, let id = app.bundleIdentifier?.lowercased(),
              id.range(of: #"\A[a-z0-9._-]{1,160}\z"#, options: .regularExpression) != nil,
              app.processIdentifier != getpid(), !app.isTerminated, app.launchDate != nil,
              let name = label(app), validLabel(name) else { return false }
        let sensitive = blocked + ["hamrah", "settings", "login", "keeper", "bitwarden", "keepass", "dashlane",
                                   "wallet", "scripteditor", "automator", "shortcuts", "xcode", "vscode", "cursor",
                                   "jetbrains", "console", "remote", "wezterm", "kitty", "tmux", "antigravity"]
        return !sensitive.contains(where: id.contains)
    }

    static func label(_ app: NSRunningApplication) -> String? {
        app.localizedName?.precomposedStringWithCanonicalMapping
    }

    static func validLabel(_ value: String) -> Bool {
        value.utf16.count <= 80 && !value.contains("..") && !value.hasSuffix(" ") &&
            value.range(of: #"\A[\p{L}\p{N}][\p{L}\p{N}\p{M} ._+-]{0,79}\z"#, options: .regularExpression) != nil
    }

    static func focus(_ name: String) async throws -> Bool {
        guard validLabel(name), let grant else { return false }
        let matches = grant.apps.filter {
            label($0)?.lowercased() == name.lowercased() && grant.includes($0) && canDelegate($0)
        }
        guard matches.count == 1, let app = matches.first else { return false }
        if !app.isActive {
            guard app.activate(options: []) else { return false }
            try await Task.sleep(for: .milliseconds(300))
        }
        try sharing(action: true)
        return app.isActive && grant.includes(app)
    }

    static func json(_ data: [String: Any]) throws {
        FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: data))
    }

    static func status() throws {
        try json(["screen": CGPreflightScreenCaptureAccess(), "accessibility": AXIsProcessTrusted()])
    }

    static func console() throws {
        // A foreground terminal group is required even with stdin/stdout piped
        // to the local interactive client. Reject launch agents and SSH jobs.
        let tty = open("/dev/tty", O_RDONLY | O_NONBLOCK | O_CLOEXEC)
        guard tty >= 0 else { throw Refusal.inactiveConsole }
        defer { close(tty) }
        let env = ProcessInfo.processInfo.environment
        guard env["SSH_CONNECTION"] == nil, env["SSH_TTY"] == nil, env["SSH_CLIENT"] == nil
        else { throw Refusal.inactiveConsole }
        guard geteuid() != 0, getppid() > 1, tcgetpgrp(tty) == getpgrp(),
              let session = CGSessionCopyCurrentDictionary() as? [String: Any],
              (session[kCGSessionUserIDKey] as? NSNumber)?.uint32Value == getuid(),
              session[kCGSessionOnConsoleKey] as? Bool == true,
              session[kCGSessionLoginDoneKey] as? Bool == true,
              session["CGSSessionScreenIsLocked"] as? Bool != true,
              CGDisplayIsActive(CGMainDisplayID()) != 0, CGDisplayIsAsleep(CGMainDisplayID()) == 0,
              let bundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier,
              !["com.apple.loginwindow", "com.apple.ScreenSaver.Engine", "com.apple.SecurityAgent"].contains(bundle)
        else { throw Refusal.inactiveConsole }
        guard !IsSecureEventInputEnabled() else { throw Refusal.secureInput }
    }

    static func sharing(action: Bool = false) throws {
        if let grant {
            try grant.check()
        } else {
            let env = ProcessInfo.processInfo.environment
            let now = Date().timeIntervalSince1970 * 1000
            guard env["HAMRAH_SCREEN_SHARING"] == "1", let raw = env["HAMRAH_SHARING_UNTIL"],
                  let until = Double(raw), until > now, until <= now + 900_000 else { throw Refusal.sharingOff }
        }
        try console()
        guard CGPreflightScreenCaptureAccess(), !action || AXIsProcessTrusted() else { throw Refusal.noPermission }
        if AXIsProcessTrusted() {
            var focused: CFTypeRef?
            let system = AXUIElementCreateSystemWide()
            if AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
               let focused, CFGetTypeID(focused) == AXUIElementGetTypeID() {
                try checkSecure(focused as! AXUIElement)
            }
        }
    }

    static func checkSecure(_ element: AXUIElement) throws {
        var subrole: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, kAXSubroleAttribute as CFString, &subrole) == .success,
           subrole as? String == kAXSecureTextFieldSubrole { throw Refusal.secureInput }
    }

    static func confirm(_ title: String, _ details: String, allow: String, exact: String? = nil,
                        accessory: NSView? = nil) throws {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = title
        alert.informativeText = details + "\n\nاین درخواست بعد از ۳۵ ثانیه لغو می‌شود."
        alert.accessoryView = accessory
        if let exact {
            let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 460, height: 154))
            scroll.hasVerticalScroller = true
            scroll.borderType = .bezelBorder
            let view = NSTextView(frame: scroll.contentView.bounds)
            view.isEditable = false
            view.isRichText = false
            view.font = .monospacedSystemFont(ofSize: 15, weight: .regular)
            view.textContainerInset = NSSize(width: 8, height: 8)
            view.textContainer?.widthTracksTextView = true
            view.isVerticallyResizable = true
            view.string = exact
            scroll.documentView = view
            alert.accessoryView = scroll
        }
        let cancel = alert.addButton(withTitle: "لغو")
        cancel.keyEquivalent = "\r"
        alert.addButton(withTitle: allow).keyEquivalent = ""
        alert.window.defaultButtonCell = cancel.cell as? NSButtonCell
        let limit = ProcessInfo.processInfo.systemUptime + 35
        let timer = Timer(fire: Date(timeIntervalSinceNow: 35), interval: 0, repeats: false) { _ in
            MainActor.assumeIsolated { NSApp.abortModal() }
        }
        RunLoop.main.add(timer, forMode: .modalPanel)
        defer { timer.invalidate(); alert.window.orderOut(nil) }
        app.activate()
        alert.window.makeKeyAndOrderFront(nil)
        guard alert.runModal() == .alertSecondButtonReturn, ProcessInfo.processInfo.systemUptime < limit
        else { throw Refusal.denied }
    }

    static func restore(_ target: NSRunningApplication) async throws {
        guard !target.isTerminated else { throw Refusal.changedTarget }
        if !target.isActive {
            guard NSApp.isActive else { throw Refusal.changedTarget }
            NSApp.yieldActivation(to: target)
            guard target.activate(options: []) else { throw Refusal.changedTarget }
        }
        try await Task.sleep(for: .milliseconds(260))
        guard target.isActive else { throw Refusal.changedTarget }
    }

    static func screenshot(only app: NSRunningApplication? = nil) async throws -> CGImage {
        try sharing()
        let main = CGMainDisplayID()
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let display = content.displays.first(where: { $0.displayID == main }) else { throw Refusal.captureFailed }
        let filter: SCContentFilter
        if let app {
            guard app.isActive, grant?.includes(app) == true,
                  let source = content.applications.first(where: { $0.processID == app.processIdentifier && $0.bundleIdentifier == app.bundleIdentifier })
            else { throw Refusal.changedTarget }
            filter = SCContentFilter(display: display, including: [source], exceptingWindows: [])
        } else {
            filter = SCContentFilter(display: display, excludingWindows: [])
        }
        let config = SCStreamConfiguration()
        let ratio = min(1.0, 1280.0 / Double(max(display.width, display.height)))
        config.width = Int(Double(display.width) * ratio)
        config.height = Int(Double(display.height) * ratio)
        config.showsCursor = true
        config.capturesAudio = false
        try sharing()
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        try sharing()
        guard CGMainDisplayID() == main, max(image.width, image.height) <= 1280 else { throw Refusal.captureFailed }
        return image
    }

    static func observe(only selected: NSRunningApplication? = nil) async throws {
        try sharing()
        guard let app = NSWorkspace.shared.frontmostApplication else { throw Refusal.inactiveConsole }
        if let selected {
            guard app.processIdentifier == selected.processIdentifier, grant?.includes(app) == true else { throw Refusal.changedTarget }
        } else {
            try confirm("متن صفحه با مدل به اشتراک گذاشته شود؟",
                    "همراه از نمایشگر اصلی یک تصویر می‌گیرد و نوشته‌ها را روی همین مک می‌خواند. نام برنامه، حداکثر ۵۰ قطعه متن و محل آن‌ها به گفت‌وگوی متصل در app.inobot.example و مدل هوش مصنوعی فرستاده می‌شود. اگر اطلاعات خصوصی می‌بینی، لغو کن.",
                    allow: "اشتراک متن این بار")
            try await restore(app)
        }
        let image = try await screenshot(only: selected)
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.automaticallyDetectsLanguage = true
        try VNImageRequestHandler(cgImage: image).perform([request])
        var items: [[String: Any]] = []
        for result in request.results ?? [] {
            guard let raw = result.topCandidates(1).first?.string,
                  !raw.isEmpty,
                  raw.range(of: #"(?i)sk-[a-z0-9_-]{20,}|-----BEGIN .*PRIVATE KEY|Bearer\s+\S+|AIz[a-zA-Z0-9_-]{25,}|password|api[_ -]?key|رمز عبور"#, options: .regularExpression) == nil
            else { continue }
            let box = result.boundingBox
            let text = String(decoding: raw.utf16.prefix(150), as: UTF16.self)
            items.append(["text": text, "x": max(0, min(1, box.midX)), "y": max(0, min(1, 1 - box.midY))])
            if items.count == 50 { break }
        }
        try sharing()
        guard app.isActive else { throw Refusal.changedTarget }
        try json(["app": String((app.localizedName ?? "").prefix(80)), "items": items, "ok": true])
    }

    static func pointerApp(at point: CGPoint) throws -> NSRunningApplication {
        var target: AXUIElement?
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &target) == .success,
              let target else { throw Refusal.blockedTarget }
        try checkSecure(target)
        var pid: pid_t = 0
        guard AXUIElementGetPid(target, &pid) == .success,
              let app = NSRunningApplication(processIdentifier: pid) else { throw Refusal.blockedTarget }
        return app
    }

    static func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
        return value
    }

    static func normalWindow(_ app: NSRunningApplication) -> AXUIElement? {
        guard app.isActive, grant?.includes(app) == true, canDelegate(app),
              let window = attribute(AXUIElementCreateApplication(app.processIdentifier), kAXFocusedWindowAttribute),
              CFGetTypeID(window) == AXUIElementGetTypeID() else { return nil }
        let w = window as! AXUIElement
        guard attribute(w, kAXSubroleAttribute) as? String == kAXStandardWindowSubrole,
            attribute(w, kAXModalAttribute) as? Bool != true,
            (attribute(w, kAXChildrenAttribute) as? [AXUIElement] ?? []).allSatisfy({
                attribute($0, kAXRoleAttribute) as? String != kAXSheetRole
            }) else { return nil }
        return w
    }

    // Unknown or consequential controls always take the per-action path. Check
    // the actual AX element locally, independent of the model's description.
    static func routine(_ item: Action, _ app: NSRunningApplication, _ observed: AXUIElement) -> Bool {
        guard let current = normalWindow(app), CFEqual(current, observed), item.flags.isEmpty else { return false }
        var hit: AXUIElement?
        if item.x != nil {
            let point = item.point(in: CGDisplayBounds(CGMainDisplayID()))
            guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success
            else { return false }
        } else if let value = attribute(AXUIElementCreateSystemWide(), kAXFocusedUIElementAttribute),
                  CFGetTypeID(value) == AXUIElementGetTypeID() { hit = (value as! AXUIElement) }
        var pid: pid_t = 0
        guard let element = hit, AXUIElementGetPid(element, &pid) == .success, pid == app.processIdentifier,
              let role = attribute(element, kAXRoleAttribute) as? String,
              let window = attribute(element, kAXWindowAttribute),
              CFEqual(window, observed), (try? checkSecure(element)) != nil else { return false }
        if item.kind == .move || item.kind == .scroll { return true }
        if item.kind == .key {
            return ["left","right","up","down","pageUp","pageDown","home","end"].contains(item.keyName)
                && [kAXTextAreaRole, kAXTextFieldRole, kAXScrollAreaRole, kAXStaticTextRole].contains(role)
        }
        guard [kAXTextAreaRole, kAXTextFieldRole].contains(role),
              attribute(element, kAXEnabledAttribute) as? Bool == true else { return false }
        if item.kind == .click { return true }
        guard item.kind == .text, let selection = attribute(element, kAXSelectedTextRangeAttribute),
              CFGetTypeID(selection) == AXValueGetTypeID() else { return false }
        var range = CFRange()
        return AXValueGetValue(selection as! AXValue, .cfRange, &range) && range.length == 0
    }

    static func action(_ item: Action, observed: AXUIElement? = nil) async throws {
        try sharing(action: true)
        let display = CGMainDisplayID()
        let frame = CGDisplayBounds(display)
        let p = item.point(in: frame)
        guard let front = NSWorkspace.shared.frontmostApplication else { throw Refusal.changedTarget }
        let target = try item.x == nil ? front : pointerApp(at: p)
        guard let bundle = target.bundleIdentifier, !blocked.contains(where: { bundle.lowercased().contains($0) })
        else { throw Refusal.blockedTarget }
        if item.kind == .drag, try pointerApp(at: item.point(in: frame, end: true)).processIdentifier != target.processIdentifier {
            throw Refusal.blockedTarget
        }
        if let observed {
            guard routine(item, target, observed) else { throw Refusal.changedTarget }
        } else {
            try confirm("این حرکت یک بار روی مک انجام شود؟",
                    "برنامهٔ مقصد \(bundle) است. مختصات از گوشهٔ بالا سمت چپ نمایشگر اصلی محاسبه می‌شوند. متن و میان‌بر را پیش از تأیید بررسی کن.",
                    allow: "انجام همین حرکت", exact: item.description(in: frame))
            try await restore(front)
        }
        try sharing(action: true)
        guard CGMainDisplayID() == display, CGDisplayBounds(display) == frame, !target.isTerminated,
              NSEvent.pressedMouseButtons == 0, NSEvent.modifierFlags.intersection([.command, .control, .option, .shift]).isEmpty
        else { throw Refusal.changedTarget }
        if item.x != nil, try pointerApp(at: p).processIdentifier != target.processIdentifier { throw Refusal.changedTarget }
        if item.kind == .drag, try pointerApp(at: item.point(in: frame, end: true)).processIdentifier != target.processIdentifier {
            throw Refusal.changedTarget
        }
        guard let source = CGEventSource(stateID: .privateState) else { throw Refusal.eventUnavailable }
        func mouse(_ type: CGEventType, _ point: CGPoint, count: Int64 = 1) throws {
            guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: .left)
            else { throw Refusal.eventUnavailable }
            event.setIntegerValueField(.mouseEventClickState, value: count)
            event.post(tap: .cghidEventTap)
        }
        func press(_ code: CGKeyCode, text: String? = nil) throws {
            if let observed, !routine(item, target, observed) { throw Refusal.changedTarget }
            guard target.isActive, !IsSecureEventInputEnabled(),
                  let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
                  let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
            else { throw Refusal.eventUnavailable }
            for event in [down, up] {
                event.flags = item.flags
                if let text {
                    let chars = Array(text.utf16)
                    event.keyboardSetUnicodeString(stringLength: chars.count, unicodeString: chars)
                }
                event.postToPid(target.processIdentifier)
            }
        }
        switch item.kind {
        case .move: try mouse(.mouseMoved, p)
        case .click, .doubleClick:
            for index in 1...(item.kind == .click ? 1 : 2) {
                if index > 1 {
                    try await Task.sleep(for: .milliseconds(70))
                    try sharing(action: true)
                    guard try pointerApp(at: p).processIdentifier == target.processIdentifier else { throw Refusal.changedTarget }
                }
                try mouse(.leftMouseDown, p, count: Int64(index))
                try mouse(.leftMouseUp, p, count: Int64(index))
            }
        case .drag:
            let end = item.point(in: frame, end: true)
            try mouse(.leftMouseDown, p)
            var cursor = p
            defer { try? mouse(.leftMouseUp, cursor) }
            for n in 1...15 {
                try await Task.sleep(for: .milliseconds(16))
                try sharing(action: true)
                let t = CGFloat(n) / 15
                cursor = CGPoint(x: p.x + (end.x - p.x) * t, y: p.y + (end.y - p.y) * t)
                try mouse(.leftMouseDragged, cursor)
            }
        case .scroll:
            guard let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 1,
                                      wheel1: Int32(item.delta!), wheel2: 0, wheel3: 0) else { throw Refusal.eventUnavailable }
            event.location = p
            event.post(tap: .cghidEventTap)
        case .key: try press(CGKeyCode(Action.keyCodes[item.keyName]!))
        case .text:
            var piece = ""
            for scalar in item.text!.unicodeScalars {
                if piece.utf16.count + scalar.utf16.count > 16 {
                    try sharing(action: true)
                    try press(0, text: piece)
                    piece = ""
                    try await Task.sleep(for: .milliseconds(12))
                }
                piece.unicodeScalars.append(scalar)
            }
            try sharing(action: true)
            try press(0, text: piece)
        }
    }

    static func session() async throws {
        try console()
        let parent = getppid()
        _ = NSApplication.shared
        let eligible = NSWorkspace.shared.runningApplications.filter(canDelegate).sorted {
            ($0.localizedName ?? "") < ($1.localizedName ?? "")
        }
        let rows = eligible.map { app in
            NSButton(checkboxWithTitle: "\(app.localizedName ?? "")   (\(app.bundleIdentifier ?? ""))",
                     target: nil, action: nil)
        }
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 440, height: min(max(CGFloat(rows.count) * 28, 28), 172)))
        scroll.hasVerticalScroller = true
        let stack = NSStackView(views: rows)
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 6
        stack.setFrameSize(stack.fittingSize)
        scroll.documentView = stack
        try confirm("اشتراک نمایشگر اصلی مک برای ۱۵ دقیقه",
                    "تصویر کامل نمایشگر و اعلان‌ها برای حساب متصل با کد در app.inobot.example ارسال می‌شود. فقط برای حساب خودت ادامه بده.\n\nبرای تأیید تک‌تک مراحل، برنامه‌ای انتخاب نکن. می‌توانی تا ۱۶ برنامه انتخاب کنی. نام آن‌ها و متن پنجره‌های برنامهٔ انتخابیِ فعال برای حساب و مدل ارسال می‌شود. همراه می‌تواند بین این برنامه‌ها جابه‌جا شود، پیمایش کند، روی کادر متن کلیک کند و تایپ کند. بقیهٔ کارها تأیید جدا می‌خواهند یا مسدودند. برای توقف در ترمینال Ctrl+C بزن.",
                    allow: "شروع اشتراک صفحه", accessory: rows.isEmpty ? nil : scroll)
        let selected = zip(eligible, rows).compactMap { app, row in
            row.state == .on && canDelegate(app) ? app : nil
        }
        let names = selected.compactMap(label)
        guard selected.count == rows.filter({ $0.state == .on }).count, names.count == selected.count,
              names.count <= 16, Set(names.map { $0.lowercased() }).count == names.count
        else { throw Refusal.changedTarget }
        NSApp.hide(nil)
        try console()
        guard getppid() == parent else { throw Refusal.inactiveConsole }
        let until = floor(Date().timeIntervalSince1970 * 1000) + 900_000
        if !selected.isEmpty {
            grant = Grant(parent: parent, deadline: .now + .seconds(900), until: until, apps: selected)
            try sharing(action: true)
        }
        try json(["ok": true, "delegation": grant != nil, "until": until, "apps": names])
        FileHandle.standardOutput.write(Data([10]))
        guard grant != nil else { return }
        // Lock, user switch, parent loss, secure input or expiry ends this
        // process. A fresh consent sheet is required to start another grant.
        let watchdog = Task { @MainActor in
            while !Task.isCancelled {
                try await Task.sleep(for: .milliseconds(700))
                do { try grant?.check(); try console() } catch { exit(1) }
            }
        }
        defer { watchdog.cancel(); grant = nil }
        var observed: (pid: pid_t, window: AXUIElement, at: ContinuousClock.Instant)?
        for try await line in FileHandle.standardInput.bytes.lines {
            try sharing(action: true)
            guard line.utf8.count <= 8192 else { throw Refusal.invalidAction }
            let previous = observed
            observed = nil
            if line == "clear" {
                try json(["ok": true])
            } else if line == "observe" {
                if let app = NSWorkspace.shared.frontmostApplication, let window = normalWindow(app) {
                    try await observe(only: app)
                    if let current = normalWindow(app), CFEqual(current, window) {
                        observed = (app.processIdentifier, window, .now)
                    }
                } else {
                    try json(["manual": true])
                }
            } else if line.hasPrefix("focus ") {
                try json(["ok": try await focus(String(line.dropFirst(6)))])
            } else {
                let item = try Action.parse(Data(line.utf8))
                if let previous, ContinuousClock.now < previous.at + .seconds(30),
                   let app = NSWorkspace.shared.frontmostApplication, app.processIdentifier == previous.pid,
                   routine(item, app, previous.window) {
                    try await action(item, observed: previous.window)
                    try json(["ok": true])
                } else {
                    try json(["manual": true])
                }
            }
            FileHandle.standardOutput.write(Data([10]))
        }
    }

    static func run() async throws {
        guard CommandLine.arguments.count == 2 else { throw Refusal.usage }
        switch CommandLine.arguments[1] {
        case "status": try status()
        case "session": try await session()
        case "permissions":
            try console()
            NSApplication.shared.setActivationPolicy(.regular)
            if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
            if !AXIsProcessTrusted() {
                _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
            }
            try status()
        case "consent":
            try console()
            try confirm("نمایشگر اصلی این مک را به اشتراک بگذاری؟",
                        "تصاویر JPEG نمایشگر اصلی، از جمله پنجره‌ها و اعلان‌ها، برای حساب گفت‌وگویی که با کد به app.inobot.example وصل کرده‌ای فرستاده می‌شوند. فقط در صورت اطمینان از مالکیت آن حساب ادامه بده.\n\nاین نشست فقط هنگام اجرای برنامه در ترمینال و حداکثر ۱۵ دقیقه فعال می‌ماند. برای توقف در ترمینال Ctrl+C بزن. هر حرکت موس، ورودی صفحه‌کلید و اشتراک متن صفحه با مدل، تأیید جداگانه روی این مک می‌خواهد.",
                        allow: "شروع اشتراک صفحه")
            try console()
            try json(["ok": true])
        case "capture":
            let image = try await screenshot()
            guard let data = NSBitmapImageRep(cgImage: image).representation(using: .jpeg, properties: [.compressionFactor: 0.67])
            else { throw Refusal.captureFailed }
            try sharing()
            FileHandle.standardOutput.write(data)
        case "observe": try await observe()
        case "action":
            var data = Data()
            while data.count <= 8192, let part = try FileHandle.standardInput.read(upToCount: 8193 - data.count), !part.isEmpty {
                data.append(part)
            }
            try await action(Action.parse(data))
            try json(["ok": true])
        default: throw Refusal.usage
        }
    }

    static func main() async {
        do { try await run() }
        catch {
            let code = (error as? Refusal)?.rawValue ?? "unavailable"
            FileHandle.standardError.write(Data((code + "\n").utf8))
            exit(1)
        }
    }
}
