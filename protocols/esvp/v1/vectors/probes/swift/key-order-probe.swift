import Foundation
let keys = ["i","I","ı","İ","j","ä","a","z","b","ch","c","d","h","a-b","ab","a_b","a.b","a b","aB","x1","x2","x10","y1","session_id","sessionID","sessionid","😀","\u{ffff}","\u{e000}","é","e","f","A","B","Z","_","0","a0","a_","é","e\u{301}","ﬁ","fi","Å","Å"]
print("locale:", Locale.current.identifier, (NSLocale.system as NSLocale).localeIdentifier)
var d: [String: Int] = [:]; for (i,k) in keys.enumerated() { d[k] = i }
let data = try! JSONSerialization.data(withJSONObject: d, options: [.sortedKeys])
let obj = String(data: data, encoding: .utf8)!
// recover order of keys as emitted
let emitted = try! JSONSerialization.jsonObject(with: data) as! [String: Int]
_ = emitted
// parse order via scanning: rely on unique values
var order: [String] = []
let scanner = obj
print("emitted:", scanner)
func test(_ name: String, _ cmp: (String, String) -> Bool) {
    let s = d.keys.sorted(by: cmp)
    let enc = "{" + s.map { k -> String in
        let kd = try! JSONSerialization.data(withJSONObject: [k], options: [])
        let ks = String(data: kd, encoding: .utf8)!.dropFirst().dropLast()
        return "\(ks):\(d[k]!)" }.joined(separator: ",") + "}"
    print(name, enc == obj ? "MATCH" : "differs")
}
test("bytewise") { Array($0.utf8).lexicographicallyPrecedes(Array($1.utf8)) }
test("utf16") { Array($0.utf16).lexicographicallyPrecedes(Array($1.utf16)) }
test("compare:") { ($0 as NSString).compare($1) == .orderedAscending }
let o1: NSString.CompareOptions = [.numeric, .caseInsensitive, .widthInsensitive, .forcedOrdering]
test("num+ci+wi+fo nil locale") { $0.compare($1, options: o1, range: nil, locale: nil) == .orderedAscending }
test("num+ci+wi+fo system locale") { ($0 as NSString).compare($1, options: o1, range: NSRange(location: 0, length: ($0 as NSString).length), locale: NSLocale.system) == .orderedAscending }
test("num+ci+wi+fo current locale") { ($0 as NSString).compare($1, options: o1, range: NSRange(location: 0, length: ($0 as NSString).length), locale: Locale.current) == .orderedAscending }
test("localizedStandardCompare") { $0.localizedStandardCompare($1) == .orderedAscending }
