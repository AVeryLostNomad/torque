// A fixed Swift program, interpreted by Apple's developer tools. Only stdin
// carries data. AX has no public mapping from a CGWindowID to an AX window;
// fail closed if the system bridge is missing, never match by title/position.
export const mac = String.raw`
import AppKit
import ApplicationServices

struct Node: Codable, Equatable {
    let parent: Int, role: String, name: String, identity: String, actions: [String]
}
struct Tree: Encodable {
    let process: String, truncated: Bool, nodes: [Node]
}
struct Command: Decodable { let index: Int, action: String, text: String? }

let parts = (readLine() ?? "").split(separator: ":")
guard parts.count == 2, let pid = pid_t(parts[0]), let handle = CGWindowID(parts[1]),
      let app = NSRunningApplication(processIdentifier: pid), let launched = app.launchDate,
      let executable = app.executableURL?.lastPathComponent else { exit(42) }
guard AXIsProcessTrusted() else { exit(41) }
guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow") else { exit(44) }
let windowID = unsafeBitCast(symbol, to: (@convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError).self)
let application = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(application, 1.5)
func attr(_ e: AXUIElement, _ key: String) -> CFTypeRef? {
    var v: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(e, key as CFString, &v)
    if status != .success && status != .attributeUnsupported && status != .noValue { exit(42) }
    return v
}
func element(_ e: AXUIElement, _ key: String) -> AXUIElement? {
    guard let v = attr(e, key), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
    return (v as! AXUIElement)
}
func matches(_ e: AXUIElement) -> Bool {
    var found: CGWindowID = 0
    return windowID(e, &found) == .success && found == handle
}
func visible() {
    guard !app.isTerminated,
          let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], handle) as? [[String:Any]],
          list.count == 1, let w = list.first, w[kCGWindowOwnerPID as String] as? pid_t == pid,
          w[kCGWindowNumber as String] as? CGWindowID == handle, w[kCGWindowIsOnscreen as String] as? Bool == true,
          w[kCGWindowLayer as String] as? Int == 0, let sharing = w[kCGWindowSharingState as String] as? Int, sharing > 0 else { exit(42) }
}
visible()
guard let windows = attr(application, "AXWindows") as? [AXUIElement] else { exit(42) }
let exact = windows.filter(matches)
guard exact.count == 1, let root = exact.first else { exit(42) }
func writable(_ e: AXUIElement, _ key: String) -> Bool {
    var yes: DarwinBoolean = false
    return AXUIElementIsAttributeSettable(e, key as CFString, &yes) == .success && yes.boolValue
}
func set(_ e: AXUIElement, _ key: String, _ v: CFTypeRef) {
    guard AXUIElementSetAttributeValue(e, key as CFString, v) == .success else { exit(45) }
}
func perform(_ e: AXUIElement, _ name: String) {
    guard AXUIElementPerformAction(e, name as CFString) == .success else { exit(45) }
}
func describe(_ e: AXUIElement, _ parent: Int) -> Node {
    var owner: pid_t = 0
    guard AXUIElementGetPid(e, &owner) == .success && owner == pid,
          let role = attr(e, "AXRole") as? String else { exit(42) }
    let sub = attr(e, "AXSubrole") as? String ?? ""
    guard !sub.localizedCaseInsensitiveContains("secure"), attr(e, "AXProtectedContent") as? Bool != true else { exit(43) }
    let id = sub + ":" + (attr(e, "AXIdentifier") as? String ?? "")
    var parts: [String] = []
    for key in ["AXTitle", "AXDescription", "AXPlaceholderValue"] {
        if let s = attr(e, key) as? String, !s.isEmpty && !parts.contains(s) { parts.append(s) }
    }
    let label = parts.joined(separator: " / ").components(separatedBy: .newlines).joined(separator: " ").replacingOccurrences(of: "\t", with: " ")
    var actions: [String] = []
    guard role.utf8.count <= 128 else { exit(42) }
    if label.utf8.count > 512 || id.utf8.count > 256 {
        truncated = true
        return Node(parent: parent, role: role, name: "", identity: "", actions: [])
    }
    if parent == -1 { actions.append("focus") }
    else if attr(e, "AXEnabled") as? Bool == true {
        if writable(e, "AXFocused") { actions.append("focus") }
        if ["AXButton", "AXCheckBox", "AXRadioButton", "AXLink", "AXDisclosureTriangle"].contains(role) && !label.isEmpty {
            var raw: CFArray?
            if AXUIElementCopyActionNames(e, &raw) == .success, let names = raw as? [String], names.contains("AXPress") {
                actions.append("press")
            }
        }
        if ["AXTextField", "AXTextArea"].contains(role) && writable(e, "AXValue") {
            actions.append("replace")
            if role == "AXTextField" && writable(e, "AXSelectedTextRange") {
                actions += ["key:Left", "key:Right", "key:Home", "key:End"]
            }
        }
    }
    if role == "AXScrollArea" {
        if let bar = element(e, "AXVerticalScrollBar"), writable(bar, "AXValue") {
            actions += ["scroll:up", "scroll:down"]
        }
        if let bar = element(e, "AXHorizontalScrollBar"), writable(bar, "AXValue") {
            actions += ["scroll:left", "scroll:right"]
        }
        var raw: CFArray?
        if AXUIElementCopyActionNames(e, &raw) == .success, let names = raw as? [String] {
            if names.contains("AXScrollUpByPage") { actions.append("key:PageUp") }
            if names.contains("AXScrollDownByPage") { actions.append("key:PageDown") }
        }
    }
    return Node(parent: parent, role: role, name: label, identity: id, actions: actions)
}
var nodes: [Node] = [], elements: [AXUIElement] = [], truncated = false
func visit(_ e: AXUIElement, _ parent: Int, _ depth: Int) {
    let index = nodes.count
    nodes.append(describe(e, parent)); elements.append(e)
    var count = 0
    let status = AXUIElementGetAttributeValueCount(e, "AXChildren" as CFString, &count)
    if status == .attributeUnsupported || status == .noValue { return }
    guard status == .success else { exit(42) }
    if count == 0 { return }
    if depth == 16 || nodes.count == 192 { truncated = true; return }
    var raw: CFArray?
    guard AXUIElementCopyAttributeValues(e, "AXChildren" as CFString, 0, min(count, 192 - nodes.count), &raw) == .success,
          let children = raw as? [AXUIElement] else { exit(42) }
    if children.count < count { truncated = true }
    for child in children {
        if nodes.count == 192 { truncated = true; break }
        visit(child, index, depth + 1)
    }
}
visit(root, -1, 0)
let tree = Tree(process: executable + ":" + (app.bundleIdentifier ?? "") + ":" + String(launched.timeIntervalSince1970), truncated: truncated, nodes: nodes)
let output = FileHandle.standardOutput
output.write(try JSONEncoder().encode(tree)); output.write(Data([10]))
guard let line = readLine() else { exit(0) }
let command = try JSONDecoder().decode(Command.self, from: Data(line.utf8))
let index = command.index, action = command.action
guard nodes.indices.contains(index), nodes[index].actions.contains(action) else { exit(42) }
let e = elements[index]
func verify(_ item: AXUIElement) {
    var owner: pid_t = 0
    guard AXUIElementGetPid(item, &owner) == .success && owner == pid,
          CFEqual(item, root) || element(item, "AXWindow").map({ CFEqual($0, root) }) == true,
          matches(root) else { exit(42) }
    visible()
}
var i = index
while i >= 0 {
    let node = nodes[i]
    guard describe(elements[i], node.parent) == node else { exit(42) }
    if node.parent >= 0 {
        guard let p = element(elements[i], "AXParent"), CFEqual(p, elements[node.parent]) else { exit(42) }
    }
    i = node.parent
}
switch action {
case "focus":
    verify(root)
    perform(root, "AXRaise")
    if writable(root, "AXMain") { verify(root); set(root, "AXMain", kCFBooleanTrue) }
    verify(root)
    guard app.activate(options: []), let focused = element(application, "AXFocusedWindow"), matches(focused) else { exit(45) }
    if index != 0 { verify(e); set(e, "AXFocused", kCFBooleanTrue) }
case "press":
    verify(e); perform(e, "AXPress")
case "replace":
    guard let text = command.text else { exit(45) }
    verify(e); set(e, "AXValue", text as CFString)
case "key:PageUp", "key:PageDown":
    verify(e); perform(e, action == "key:PageUp" ? "AXScrollUpByPage" : "AXScrollDownByPage")
case "key:Left", "key:Right", "key:Home", "key:End":
    guard let value = attr(e, "AXSelectedTextRange"), CFGetTypeID(value) == AXValueGetTypeID(),
          let count = attr(e, "AXNumberOfCharacters") as? Int else { exit(45) }
    var range = CFRange()
    guard AXValueGetValue(value as! AXValue, .cfRange, &range) else { exit(45) }
    switch action {
    case "key:Home": range.location = 0
    case "key:End": range.location = count
    case "key:Left": range.location = max(0, range.location - (range.length == 0 ? 1 : 0))
    default: range.location = min(count, range.location + max(1, range.length))
    }
    range.length = 0
    guard let selection = AXValueCreate(.cfRange, &range) else { exit(45) }
    verify(e); set(e, "AXSelectedTextRange", selection)
default:
    let horizontal = action == "scroll:left" || action == "scroll:right"
    guard let bar = element(e, horizontal ? "AXHorizontalScrollBar" : "AXVerticalScrollBar"),
          attr(bar, "AXRole") as? String == "AXScrollBar", let position = attr(bar, "AXValue") as? Double,
          let minValue = attr(bar, "AXMinValue") as? Double, let maxValue = attr(bar, "AXMaxValue") as? Double else { exit(45) }
    let step = (maxValue - minValue) * (["scroll:left", "scroll:up"].contains(action) ? -0.1 : 0.1)
    verify(e); verify(bar); set(bar, "AXValue", NSNumber(value: min(maxValue, max(minValue, position + step))))
}
exit(10)
`
