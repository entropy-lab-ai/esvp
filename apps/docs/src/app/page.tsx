import Link from "next/link";
import { ArrowRight, Blocks, FileJson2, Github, Server, ShieldCheck } from "lucide-react";

const sections = [
  {
    title: "Protocol",
    description: "Canonical transcript schema, examples, and portable bundle conventions.",
    href: "/protocol",
    icon: FileJson2,
  },
  {
    title: "Reference Server",
    description: "Public HTTP surface for sessions, replay, artifacts, and device inventory.",
    href: "/server",
    icon: Server,
  },
  {
    title: "Boundary",
    description: "What stays open in ESVP and what remains private to the Entropy Lab product.",
    href: "/boundary",
    icon: ShieldCheck,
  },
];

export default function HomePage() {
  return (
    <main className="page-shell">
      <section className="hero">
        <div className="hero-copy">
          <p className="eyebrow">Entropy Lab Open Protocol</p>
          <h1>ESVP is the public protocol layer behind Entropy Lab.</h1>
          <p className="hero-text">
            Use this repository to understand the transcript contract, run the reference server, and
            integrate open clients without coupling to private product code.
          </p>
          <div className="hero-actions">
            <Link href="/protocol" className="primary-link">
              Read the protocol
              <ArrowRight size={16} />
            </Link>
            <Link href="/server" className="secondary-link">
              Run the server
            </Link>
          </div>
        </div>
        <div className="hero-card">
          <div className="hero-card-header">
            <Blocks size={18} />
            <span>Reference surface</span>
          </div>
          <ul className="signal-list">
            <li>Transcript schema and examples</li>
            <li>Replay and validation helpers</li>
            <li>Public workers for Android and iOS simulator flows</li>
            <li>HTTP reference server for local and hosted integrations</li>
          </ul>
        </div>
      </section>

      <section className="section-grid">
        {sections.map(({ title, description, href, icon: Icon }) => (
          <Link href={href} key={title} className="section-card">
            <div className="section-icon">
              <Icon size={18} />
            </div>
            <h2>{title}</h2>
            <p>{description}</p>
            <span className="section-link">
              Open section
              <ArrowRight size={16} />
            </span>
          </Link>
        ))}
      </section>

      <section className="detail-grid">
        <article className="detail-card">
          <p className="detail-label">Repo boundary</p>
          <h3>Open by design</h3>
          <p>
            This repo is for the protocol and the public reference implementation. The Entropy Lab
            workspace, product operations, and private heuristics stay out of tree.
          </p>
        </article>
        <article className="detail-card">
          <p className="detail-label">
            <Github size={14} style={{ verticalAlign: "-2px", marginRight: "6px" }} />
            GitHub
          </p>
          <h3>entropy-lab-ai/esvp</h3>
          <p>
            The open-source repository on GitHub hosts the protocol, reference server, and public
            worker implementations.
          </p>
        </article>
      </section>
    </main>
  );
}
