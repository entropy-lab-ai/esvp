import Link from "next/link";

const artifacts = [
  "session_started",
  "action",
  "checkpoint",
  "artifact",
  "session_finished",
];

export default function ProtocolPage() {
  return (
    <main className="content-shell">
      <Link href="/" className="crumb">
        ESVP
      </Link>
      <h1>Protocol</h1>
      <p className="lede">
        The protocol is centered on a JSONL transcript with stable event kinds and portable replay
        semantics.
      </p>

      <section className="content-card">
        <h2>Current public event kinds</h2>
        <ul className="plain-list">
          {artifacts.map((item) => (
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
