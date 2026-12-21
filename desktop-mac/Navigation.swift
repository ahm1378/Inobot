import Foundation

enum Navigation {
    private static let origin = URL(string: "https://app.inobot.example/")!
    static let home = origin.appending(queryItems: [URLQueryItem(name: "app", value: "1")])

    static func secure(_ url: URL) -> Bool {
        url.scheme?.lowercased() == "https" && !(url.host ?? "").isEmpty &&
        url.user == nil && url.password == nil && (1...65535).contains(url.port ?? 443)
    }

    static func internalPage(_ url: URL) -> Bool {
        secure(url) && url.host?.lowercased() == origin.host && (url.port ?? 443) == 443
    }

    // The remote computer viewer is embedded only in its dedicated frame.
    static func embeddedPage(_ url: URL) -> Bool {
        if internalPage(url) || url.absoluteString == "about:blank" { return true }
        return secure(url) && url.host?.lowercased() == origin.host && url.port == 8443 &&
            url.path(percentEncoded: true) == "/hamrah-view/"
    }

    static func downloadable(_ url: URL) -> Bool {
        internalPage(url) || url.absoluteString.hasPrefix("blob:" + origin.absoluteString)
    }
}
