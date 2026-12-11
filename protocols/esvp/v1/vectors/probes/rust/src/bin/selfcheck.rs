// Rust writer -> Rust verifier self-consistency for native f64 payload values:
// hash(to_vec(json!(x))) vs hash(to_vec(from_str(to_vec(json!(x))))).
use serde_json::{Value, json};
fn main() {
    let mut state: u64 = 0x9E3779B97F4A7C15;
    let mut next = || { state ^= state << 13; state ^= state >> 7; state ^= state << 17; state };
    let (mut total, mut bad, mut bad_ms) = (0, 0, 0);
    let mut example = String::new();
    for i in 0..200000u64 {
        // latency-like values: elapsed seconds * 1000 with sub-ms noise, and raw random ratios
        let x: f64 = if i % 2 == 0 { (next() % 5_000_000) as f64 / 1000.0 * 1.0000001 } else { (next() >> 11) as f64 / (1u64 << 53) as f64 };
        let a = serde_json::to_vec(&json!({"v": x})).unwrap();
        let b = serde_json::to_vec(&serde_json::from_slice::<Value>(&a).unwrap()).unwrap();
        total += 1;
        if a != b { bad += 1; if i % 2 == 0 { bad_ms += 1 } if example.is_empty() { example = format!("{} -> {}", String::from_utf8_lossy(&a), String::from_utf8_lossy(&b)); } }
    }
    println!("total {total} non-idempotent {bad} (latency-like {bad_ms}) e.g. {example}");
}
