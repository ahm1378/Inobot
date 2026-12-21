import Foundation

@main enum NavigationTests {
    static func main() {
        func url(_ value: String) -> URL { URL(string: value)! }
        precondition(Navigation.home == url("https://app.inobot.example/?app=1"))
        precondition(Navigation.internalPage(Navigation.home))
        for value in ["https://app.inobot.example/", "https://app.inobot.example:443/api/documents/download?id=123"] {
            precondition(Navigation.internalPage(url(value)))
            precondition(Navigation.downloadable(url(value)))
        }
        for value in ["http://app.inobot.example/", "javascript:alert(1)", "file:///tmp/item",
                      "data:text/html,test", "https://app.inobot.example@other.example/",
                      "https://member:pw@app.inobot.example/", "https://app.inobot.example:0/"] {
            precondition(!Navigation.secure(url(value)))
            precondition(!Navigation.internalPage(url(value)))
        }
        for value in ["https://app.inobot.example.example.net/", "https://app.inobot.example:8080/",
                      "blob:https://app.inobot.example.example.net/123", "https://other.example/"] {
            precondition(!Navigation.internalPage(url(value)))
            precondition(!Navigation.embeddedPage(url(value)))
            precondition(!Navigation.downloadable(url(value)))
        }
        let frame = url("https://app.inobot.example:8443/hamrah-view/#sample")
        precondition(Navigation.embeddedPage(frame))
        precondition(!Navigation.internalPage(frame))
        precondition(!Navigation.embeddedPage(url("https://app.inobot.example:8443/other/")))
        let file = url("blob:https://app.inobot.example/123")
        precondition(Navigation.downloadable(file))
        precondition(!Navigation.internalPage(file))
        print("Navigation checks passed.")
    }
}
