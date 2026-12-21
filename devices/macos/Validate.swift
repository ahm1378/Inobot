// Pure validation and geometry tests. Does not link or launch the GUI helper.
import Foundation

@main
struct Validate {
    static func main() throws {
        func parse(_ raw: String) throws -> Action { try Action.parse(Data(raw.utf8)) }
        let area = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let drag = try parse(#"{"kind":"drag","x":0,"y":0,"endX":1,"endY":1}"#)
        precondition(drag.point(in: area) == .zero)
        precondition(drag.point(in: area, end: true) == CGPoint(x: 1439, y: 899))
        for kind in ["move", "click", "doubleClick"] {
            let item = try parse(#"{"kind":"\#(kind)","x":0.5,"y":0.5}"#)
            precondition(item.point(in: area) == CGPoint(x: 720, y: 450))
        }
        let scroll = try parse(#"{"kind":"scroll","x":0.5,"y":0.5,"delta":-1200}"#)
        precondition(scroll.delta == -1200)
        let text = try parse(#"{"kind":"text","text":"سلام: پیام‌های \"تازه\""}"#)
        precondition(text.description(in: area).contains("پیام‌های"))
        let uppercase = try parse(#"{"kind":"key","key":"A"}"#)
        precondition(uppercase.flags == .maskShift)
        let select = try parse(#"{"kind":"key","key":"A","modifiers":["command"]}"#)
        precondition(select.flags == .maskCommand)
        let bad = [
            #"{"kind":"run","command":"example"}"#,
            #"{"kind":"click","x":-0.1,"y":0}"#,
            #"{"kind":"click","x":0,"y":true}"#,
            #"{"kind":"click","x":0,"y":2}"#,
            #"{"kind":"click","x":0,"x":1,"y":0}"#,
            #"{"kind":"click","x":0,"\u0078":1,"y":0}"#,
            #"{"kind":"click","x":0,"y":0,"key":null}"#,
            #"{"kind":"click","x":0,"y":0,"extra":false}"#,
            #"{"kind":"drag","x":0,"y":0}"#,
            #"{"kind":"move","x":0.3}"#,
            #"{"kind":"scroll","delta":0,"x":0,"y":0}"#,
            #"{"kind":"scroll","delta":1201,"x":0,"y":0}"#,
            #"{"kind":"text","text":" "}"#,
            #"{"kind":"text","text":"abc\nnext"}"#,
            #"{"kind":"text","text":"abc\u202Eexample"}"#,
            #"{"kind":"text","text":"\#(String(repeating: "A", count: 501))"}"#,
            #"{"kind":"key","key":"return","modifiers":["option","option"]}"#,
            #"{"kind":"key","key":"v","modifiers":["command"]}"#,
            #"{"kind":"key","key":"space","modifiers":["command"]}"#,
            #"{"kind":"key","key":"A","modifiers":["fn"]}"#,
            #"{"kind":"key","key":"unknown"}"#
        ]
        for value in bad {
            do {
                _ = try parse(value)
                fatalError("unexpected valid action")
            } catch Refusal.invalidAction {}
        }
        print("Validated 8 allowed actions and \(bad.count) refusals without screen access or input.")
    }
}
