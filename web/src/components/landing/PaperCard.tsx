import { motion } from 'motion/react'
import { fadeUp } from './motion'
import { arxivAbs, arxivPdf, type Paper } from './papers'

/** One publication: venue badge, title, authors and summary (each only when confirmed), and links. */
export default function PaperCard({ paper }: { paper: Paper }) {
  const name = paper.shortName ?? paper.title
  const links = [
    { href: arxivAbs(paper.arxivId), label: 'Abstract', icon: 'article' },
    { href: arxivPdf(paper.arxivId), label: 'PDF', icon: 'picture_as_pdf' },
    paper.links.code && { href: paper.links.code, label: 'Code', icon: 'code' },
    paper.links.dataset && { href: paper.links.dataset, label: 'Dataset', icon: 'dataset' },
  ].filter((l): l is { href: string; label: string; icon: string } => Boolean(l))

  return (
    <motion.article className="lp-paper-card lp-pub-card" variants={fadeUp} aria-labelledby={`paper-${paper.id}`}>
      <span className="lp-pub-badge">{paper.badge}</span>
      <h3 id={`paper-${paper.id}`}>{paper.title}</h3>
      {paper.authors && <p className="lp-paper-meta">{paper.authors}</p>}
      {paper.summary && <p>{paper.summary}</p>}
      <div className="lp-pub-links">
        {links.map((l) => (
          <a key={l.href} href={l.href} target="_blank" rel="noopener noreferrer" className="lp-btn lp-btn-secondary">
            <span className="material-icons" aria-hidden>
              {l.icon}
            </span>
            {l.label}
            <span className="lp-sr-only">
              {' '}
              of {name} (opens in a new tab)
            </span>
          </a>
        ))}
      </div>
    </motion.article>
  )
}
