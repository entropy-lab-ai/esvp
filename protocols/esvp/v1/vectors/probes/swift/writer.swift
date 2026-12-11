import CryptoKit
import Foundation

// Emulates the Swift transcript writer (kelvin: Sources/KelvinCore/EvidenceSession.swift,
// EvidenceTranscript.chainSealedLine) byte for byte, for test vectors only.
// Input: a JSONL file of payload objects; optional `"_id"` member gives the event id
// (removed before sealing). Output: the chained transcript on stdout.
// The real writer first encodes a Codable value with JSONEncoder and then parses it with
// JSONSerialization; parsing the payload text here is that same round-trip step.
let path = CommandLine.arguments[1]
let text = String(data: try Data(contentsOf: URL(fileURLWithPath: path)), encoding: .utf8)!
var previousHash = String(repeating: "0", count: 64)
var sequence = 0
let out = FileHandle.standardOutput
for raw in text.split(separator: "\n", omittingEmptySubsequences: true) {
    guard var object = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any] else {
        fatalError("payload is not an object")
    }
    let id = (object.removeValue(forKey: "_id") as? String) ?? UUID().uuidString.lowercased()
    let canonicalPayload = try JSONSerialization.data(
        withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])
    let payloadHash = SHA256.hash(data: canonicalPayload).map { String(format: "%02x", $0) }.joined()
    var enriched = object
    enriched["schemaVersion"] = 1
    enriched["id"] = id
    enriched["sequence"] = sequence
    enriched["previousHash"] = previousHash
    enriched["payloadHash"] = payloadHash
    let line = try JSONSerialization.data(
        withJSONObject: enriched, options: [.sortedKeys, .withoutEscapingSlashes])
    out.write(line)
    out.write(Data([0x0a]))
    previousHash = payloadHash
    sequence += 1
}
