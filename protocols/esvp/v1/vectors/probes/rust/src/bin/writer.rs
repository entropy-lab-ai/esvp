// Emulates the Rust transcript writer (kelvin-seal: cli/src/run.rs, Record::event) byte for
// byte, for test vectors only. Input: a JSONL file of payload objects carrying their own `t`;
// optional `"_id"` member gives the event id (removed before sealing). Output on stdout.
// Difference from the real writer: `t` comes from the input instead of the run clock, and
// numbers come from parsing text instead of native f64 values (identical for the short
// decimals used in the vectors).
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io::Write;

fn strip_bom(value: &mut Value) {
    match value {
        Value::String(text) if text.starts_with('\u{feff}') => *text = text.trim_start_matches('\u{feff}').to_owned(),
        Value::Array(items) => items.iter_mut().for_each(strip_bom),
        Value::Object(fields) => fields.values_mut().for_each(strip_bom),
        _ => {}
    }
}

fn main() {
    let path = std::env::args().nth(1).expect("payload file");
    let text = std::fs::read_to_string(path).unwrap();
    let mut previous = "0".repeat(64);
    let mut out = std::io::stdout().lock();
    for (sequence, line) in text.lines().filter(|l| !l.is_empty()).enumerate() {
        let mut e: Value = serde_json::from_str(line).unwrap();
        let id = e.as_object_mut().unwrap().remove("_id").and_then(|v| v.as_str().map(str::to_owned)).unwrap();
        strip_bom(&mut e);
        let payload = serde_json::to_vec(&e).unwrap();
        let hash = format!("{:x}", Sha256::digest(&payload));
        e["id"] = json!(id);
        e["schemaVersion"] = json!(1);
        e["sequence"] = json!(sequence as u64);
        e["previousHash"] = json!(previous);
        e["payloadHash"] = json!(hash);
        writeln!(out, "{e}").unwrap();
        previous = hash;
    }
}
