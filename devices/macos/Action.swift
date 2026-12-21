import Foundation
import CoreGraphics
import Carbon.HIToolbox

enum Refusal: String, Error {
    case usage, invalidAction, inactiveConsole, secureInput, sharingOff, noPermission
    case denied, changedTarget, blockedTarget, eventUnavailable, captureFailed
}

struct Action: Decodable {
    enum Kind: String, Decodable { case click, doubleClick, scroll, text, key, move, drag }
    let kind: Kind
    let x, y, endX, endY: Double?
    let delta: Int?
    let text, key: String?
    let modifiers: [String]?

    static let modifierFlags: [String: CGEventFlags] = [
        "command": .maskCommand, "option": .maskAlternate, "shift": .maskShift, "control": .maskControl
    ]
    static let keyCodes: [String: Int] = [
        "enter": kVK_Return, "return": kVK_Return, "tab": kVK_Tab, "escape": kVK_Escape,
        "space": kVK_Space, "delete": kVK_Delete, "backspace": kVK_Delete, "forwardDelete": kVK_ForwardDelete,
        "left": kVK_LeftArrow, "right": kVK_RightArrow, "up": kVK_UpArrow, "down": kVK_DownArrow,
        "home": kVK_Home, "end": kVK_End, "pageUp": kVK_PageUp, "pageDown": kVK_PageDown,
        "a": kVK_ANSI_A, "b": kVK_ANSI_B, "c": kVK_ANSI_C, "d": kVK_ANSI_D, "e": kVK_ANSI_E,
        "f": kVK_ANSI_F, "g": kVK_ANSI_G, "h": kVK_ANSI_H, "i": kVK_ANSI_I, "j": kVK_ANSI_J,
        "k": kVK_ANSI_K, "l": kVK_ANSI_L, "m": kVK_ANSI_M, "n": kVK_ANSI_N, "o": kVK_ANSI_O,
        "p": kVK_ANSI_P, "q": kVK_ANSI_Q, "r": kVK_ANSI_R, "s": kVK_ANSI_S, "t": kVK_ANSI_T,
        "u": kVK_ANSI_U, "v": kVK_ANSI_V, "w": kVK_ANSI_W, "x": kVK_ANSI_X, "y": kVK_ANSI_Y,
        "z": kVK_ANSI_Z, "0": kVK_ANSI_0, "1": kVK_ANSI_1, "2": kVK_ANSI_2, "3": kVK_ANSI_3,
        "4": kVK_ANSI_4, "5": kVK_ANSI_5, "6": kVK_ANSI_6, "7": kVK_ANSI_7, "8": kVK_ANSI_8,
        "9": kVK_ANSI_9
    ]

    var keyName: String {
        guard let key else { return "" }
        return key.utf8.count == 1 ? key.lowercased() : key
    }
    var flags: CGEventFlags {
        var result = (modifiers ?? []).reduce(CGEventFlags()) { $0.union(Self.modifierFlags[$1] ?? []) }
        if result.isEmpty, key != keyName, kind == .key { result.insert(.maskShift) }
        return result
    }

    static func parse(_ data: Data) throws -> Action {
        guard data.count <= 8192, let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              !object.values.contains(where: { $0 is NSNull }),
              let a = try? JSONDecoder().decode(Action.self, from: data) else { throw Refusal.invalidAction }
        // No nested objects are accepted. Count unquoted separators to reject
        // duplicate names even when two JSON keys have different escape spellings.
        var string = false, escaped = false, fields = 0
        for byte in data {
            if escaped { escaped = false }
            else if string && byte == 92 { escaped = true }
            else if byte == 34 { string.toggle() }
            else if !string && byte == 58 { fields += 1 }
        }
        guard fields == object.count else { throw Refusal.invalidAction }
        var required: Set<String> = ["kind"]
        switch a.kind {
        case .click, .doubleClick, .move, .scroll, .drag:
            required.formUnion(["x", "y"])
            if a.kind == .drag { required.formUnion(["endX", "endY"]) }
            if a.kind == .scroll {
                required.insert("delta")
                guard let delta = a.delta, delta != 0, (-1200...1200).contains(delta) else { throw Refusal.invalidAction }
            }
            guard [a.x, a.y, a.endX, a.endY].compactMap({ $0 }).allSatisfy({ (0...1).contains($0) }) else {
                throw Refusal.invalidAction
            }
        case .text:
            required.insert("text")
            guard let text = a.text, (1...500).contains(text.utf16.count),
                  !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  text.unicodeScalars.allSatisfy({ scalar in
                      switch scalar.properties.generalCategory {
                      case .control, .lineSeparator, .paragraphSeparator: return false
                      case .format: return scalar.value == 0x200C || scalar.value == 0x200D
                      default: return true
                      }
                  }),
                  text.range(of: #"(?i)sk-[a-z0-9_-]{20,}|-----BEGIN .*PRIVATE KEY|Bearer\s+\S+"#, options: .regularExpression) == nil
            else { throw Refusal.invalidAction }
        case .key:
            required.insert("key")
            let mods = a.modifiers ?? []
            if a.modifiers != nil { required.insert("modifiers") }
            guard keyCodes[a.keyName] != nil, mods.count == Set(mods).count,
                  mods.allSatisfy({ modifierFlags[$0] != nil }) else { throw Refusal.invalidAction }
            // Never paste or open the system launcher using a remote shortcut.
            if mods.contains("command") && ["v", "space"].contains(a.keyName) { throw Refusal.invalidAction }
        }
        guard Set(object.keys) == required else { throw Refusal.invalidAction }
        return a
    }

    func point(in frame: CGRect, end: Bool = false) -> CGPoint {
        let xx = end ? endX : x, yy = end ? endY : y
        return CGPoint(x: frame.minX + ((xx ?? 0) * (frame.width - 1)).rounded(),
                       y: frame.minY + ((yy ?? 0) * (frame.height - 1)).rounded())
    }

    func description(in frame: CGRect) -> String {
        func coordinates(_ end: Bool = false) -> String {
            let p = point(in: frame, end: end)
            return "(\(Int(p.x)), \(Int(p.y)))"
        }
        switch kind {
        case .click: return "Click  " + coordinates()
        case .doubleClick: return "Double-click  " + coordinates()
        case .move: return "Move pointer to  " + coordinates()
        case .drag: return "Drag  " + coordinates() + "  →  " + coordinates(true)
        case .scroll: return "Scroll  \(delta ?? 0) px  at  " + coordinates()
        case .key:
            let names = ["command", "control", "option", "shift"].filter { flags.contains(Self.modifierFlags[$0]!) }
            return "Press  " + (names + [keyName]).joined(separator: " + ")
        case .text: return "Type exactly\n«" + (text ?? "") + "»"
        }
    }
}
