import Link from "next/link";

const endpoints = [
  "POST /sessions",
  "GET /sessions",
  "POST /sessions/:id/actions",
  "POST /sessions/:id/replay-run",
  "GET /sessions/:id/transcript",
  "GET /devices/adb",
  "GET /devices/ios-sim",
];

export default function ServerPage() {
  return (
    <main className="content-shell">
      <Link href="/" className="crumb">
        ESVP
      </Link>
      <h1>Reference Server</h1>
      <p className="lede">
        The public HTTP surface lives in <code>esvp-server-reference/</code> and is the intended
        integration target for OSS clients.
      </p>

      <section className="content-card">
        <h2>Run locally</h2>
        <pre className="code-block">
          <code>npm run server:reference</code>
        </pre>
      </section>

      <section className="content-card">
        <h2>Key endpoints</h2>
        <ul className="plain-list">
          {endpoints.map((endpoint) => (
            <li key={endpoint}>
              <code>{endpoint}</code>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
