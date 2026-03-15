import Link from "next/link";

export default function BoundaryPage() {
  return (
    <main className="content-shell">
      <Link href="/" className="crumb">
        ESVP
      </Link>
      <h1>Boundary</h1>
      <p className="lede">
        ESVP is the open protocol layer. Entropy Lab remains the private product layer built on top
        of it.
      </p>

      <section className="content-card">
        <h2>Open in this repo</h2>
        <ul className="plain-list">
          <li>Schema, examples, and reference replay logic</li>
          <li>Reference server and public worker implementations</li>
          <li>Portable session metadata, artifacts, and network contract</li>
        </ul>
      </section>

      <section className="content-card">
        <h2>Private elsewhere</h2>
        <ul className="plain-list">
          <li>Entropy Lab workspace and portal</li>
          <li>Operational heuristics and product-specific ranking</li>
          <li>Enterprise auth, private diagnostics, and internal workflows</li>
        </ul>
      </section>
    </main>
  );
}
