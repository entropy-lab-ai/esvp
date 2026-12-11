import Foundation
import CryptoKit
// Usage: probe <inputs.jsonl>. Emits one JSON line per input: {"i":n,"ok":bool,"b64":...,"sha":...,"err":...}
let path = CommandLine.arguments[1]
let strip = CommandLine.arguments.contains("--strip")
let chain = ["schemaVersion", "id", "sequence", "previousHash", "payloadHash"]
let raw = try! Data(contentsOf: URL(fileURLWithPath: path))
let text = String(data: raw, encoding: .utf8)!
var out = FileHandle.standardOutput
for (i, line) in text.split(separator: "\n", omittingEmptySubsequences: true).enumerated() {
    var rec: [String: Any] = ["i": i]
    do {
        guard var obj = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else {
            throw NSError(domain: "probe", code: 1, userInfo: [NSLocalizedDescriptionKey: "not an object"])
        }
        if strip { for k in chain { obj.removeValue(forKey: k) } }
        let bytes = try JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .withoutEscapingSlashes])
        rec["ok"] = true
        rec["b64"] = bytes.base64EncodedString()
        rec["sha"] = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    } catch {
        rec["ok"] = false
        rec["err"] = "\(error.localizedDescription)"
    }
    let line = try! JSONSerialization.data(withJSONObject: rec, options: [.sortedKeys])
    out.write(line); out.write(Data([0x0a]))
}
