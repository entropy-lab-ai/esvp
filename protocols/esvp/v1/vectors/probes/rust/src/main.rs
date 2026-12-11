use base64::{Engine, engine::general_purpose::STANDARD as B64};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
// Usage: rprobe <inputs.jsonl>. Mirrors kelvin-seal evidence.rs: str::lines, serde_json::from_str::<Value>, to_vec.
fn main() {
    let path = std::env::args().nth(1).unwrap();
    let text = std::fs::read_to_string(path).unwrap();
    let strip = std::env::args().any(|a| a == "--strip");
    for (i, line) in text.lines().enumerate() {
        let rec = match serde_json::from_str::<Value>(line) {
            Ok(mut v) if v.is_object() => {
                if strip { for k in ["id","schemaVersion","sequence","previousHash","payloadHash"] { v.as_object_mut().unwrap().remove(k); } }
                let bytes = serde_json::to_vec(&v).unwrap();
                json!({"i":i,"ok":true,"b64":B64.encode(&bytes),"sha":format!("{:x}", Sha256::digest(&bytes))})
            }
            Ok(_) => json!({"i":i,"ok":false,"err":"not an object"}),
            Err(e) => json!({"i":i,"ok":false,"err":e.to_string()}),
        };
        println!("{rec}");
    }
}
