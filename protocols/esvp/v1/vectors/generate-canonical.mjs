// Builds canonical-json/cases.json: for each input object, the bytes each canonical form
// produces.
//
//   foundation : Swift JSONSerialization parse, then data(withJSONObject:options:
//                [.sortedKeys, .withoutEscapingSlashes])  (kelvin-node writer + verifier)
//   serde      : serde_json 1.0.154 from_str::<Value>, then to_vec  (kelvin-cli verifier;
//                its writer skips the parse but produces the same bytes for its own values)
//   rfc8785    : RFC 8785 JCS as implemented by ../reference/esvp-v1.mjs
//
// foundation and serde outputs are recorded by the probes (probes/run.sh) into
// probes/results/; this script only joins them with the rfc8785 output.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJson, jcs } from "../reference/esvp-v1.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (n) => readFileSync(join(here, "probes", "results", n), "utf8");
const inputs = read("canonical-inputs.jsonl").split("\n").filter(Boolean);
const swift = read("canonical-swift.jsonl").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const rust = read("canonical-rust.jsonl").split("\n").filter(Boolean).map((l) => JSON.parse(l));
if (swift.length !== inputs.length || rust.length !== inputs.length) throw new Error("probe results out of date: run probes/run.sh");

const sha = (b) => createHash("sha256").update(b).digest("hex");
const fromProbe = (r) => (r.ok ? { ok: true, output: Buffer.from(r.b64, "base64").toString("utf8"), sha256: r.sha } : { ok: false, error: r.err });

const cases = inputs.map((input, i) => {
  let rfc8785;
  try {
    const out = jcs(parseJson(input));
    rfc8785 = { ok: true, output: out, sha256: sha(Buffer.from(out, "utf8")) };
  } catch (e) {
    rfc8785 = { ok: false, error: e.code };
  }
  const foundation = fromProbe(swift[i]);
  const serde = fromProbe(rust[i]);
  const same = (a, b) => a.ok === b.ok && (!a.ok || a.sha256 === b.sha256);
  return {
    id: `c${String(i).padStart(3, "0")}`,
    input,
    foundation,
    serde,
    rfc8785,
    agree: { foundation_serde: same(foundation, serde), foundation_rfc8785: same(foundation, rfc8785), serde_rfc8785: same(serde, rfc8785) },
  };
});

const summary = {
  total: cases.length,
  foundation_vs_serde_differ: cases.filter((c) => !c.agree.foundation_serde).length,
  foundation_vs_rfc8785_differ: cases.filter((c) => !c.agree.foundation_rfc8785).length,
  serde_vs_rfc8785_differ: cases.filter((c) => !c.agree.serde_rfc8785).length,
};
mkdirSync(join(here, "canonical-json"), { recursive: true });
writeFileSync(
  join(here, "canonical-json", "cases.json"),
  JSON.stringify({ note: "Outputs are UTF-8 text of the canonical bytes; sha256 is over those bytes. Inputs are single JSON objects.", summary, cases }, null, 2) + "\n",
);
console.log(summary);
