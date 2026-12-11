import Foundation
for tok in CommandLine.arguments.dropFirst() {
    let o = try! JSONSerialization.jsonObject(with: Data("{\"v\":\(tok)}".utf8)) as! [String: Any]
    let n = o["v"] as! NSNumber
    let out = String(data: try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]), encoding: .utf8)!
    print(tok, String(describing: type(of: n)), String(cString: n.objCType), out)
}
