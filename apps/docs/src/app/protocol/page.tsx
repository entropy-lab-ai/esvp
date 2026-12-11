import Link from "next/link";

const sessionEvents = [
  "session_started",
  "action",
  "checkpoint",
  "artifact",
  "session_finished",
];

const kelvinEvents = [
  "screen",
  "action_selected",
  "action_observed",
  "action_failed",
  "stale_discard",
  "finish_refused",
  "answer_proposed",
  "decision",
  "decision_config",
];

const chainMembers = ["schemaVersion", "id", "sequence", "previousHash", "payloadHash", "canonicalization"];

export default function ProtocolPage() {
  return (
    <main className="content-shell">
      <Link href="/" className="crumb">
        ESVP
      </Link>
      <h1>Protocol</h1>
      <p className="lede">
        ESVP, the Entropy Session Virtualization Protocol, is centered on a JSONL transcript with
        an open event vocabulary, a per-line SHA-256 hash chain (v1) and portable replay semantics.
      </p>

      <section className="content-card">
        <h2>v1 hash chain</h2>
        <p>
          Every v1 line carries chain members next to its payload. <code>payloadHash</code> is the
          SHA-256 of the payload bytes (RFC 8785 JSON for lines tagged{" "}
          <code>&quot;canonicalization&quot;:&quot;rfc8785&quot;</code>, the line&apos;s own tokens for legacy
          lines), and <code>previousHash</code> links each line to the one before it. A sealed
          capsule (<code>capsule.json</code> + Ed25519 <code>capsule.sig</code>) binds the whole
          transcript. v0 transcripts carry no chain and are still accepted.
        </p>
        <ul className="plain-list">
          {chainMembers.map((item) => (
            <li key={item}>
              <code>{item}</code>
            </li>
          ))}
        </ul>
      </section>

      <section className="content-card">
        <h2>Session event kinds (v0 and v1)</h2>
        <ul className="plain-list">
          {sessionEvents.map((item) => (
            <li key={item}>
              <code>{item}</code>
            </li>
          ))}
        </ul>
      </section>

      <section className="content-card">
        <h2>Kelvin event kinds (v1)</h2>
        <ul className="plain-list">
          {kelvinEvents.map((item) => (
            <li key={item}>
              <code>{item}</code>
            </li>
          ))}
        </ul>
      </section>

      <section className="content-card">
        <h2>Reference material</h2>
        <ul className="plain-list">
          <li>
            <code>protocols/esvp/v1/README.md</code>
          </li>
          <li>
            <code>protocols/esvp/v1/schema.json</code>
          </li>
          <li>
            <code>protocols/esvp/v1/vectors/</code>
          </li>
          <li>
            <code>protocols/esvp/v0/schema.json</code>
          </li>
          <li>
            <code>docs/reference/esvp-public-integration-contract.md</code>
          </li>
          <li>
            <code>docs/reference/esvp-bundle-v0.md</code>
          </li>
        </ul>
      </section>
    </main>
  );
}
