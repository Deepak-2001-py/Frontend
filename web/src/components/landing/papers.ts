/**
 * The team's papers: the Research page's Publications list, the LinAlg-Bench deep-dive, the home
 * "Built on research" strip and the page's structured data all read this one list.
 *
 * Rules (GradeAnt_Website_Plan.pdf: every claim must be true and checkable):
 * - Titles, authors and dates are copied from each paper's arXiv page. `authors: null` hides the line;
 *   never guess names.
 * - `summary: null` hides the one-line summary until it is approved. Drafts wait in `draftSummary`
 *   (not shown anywhere); to approve one, move it into `summary`.
 * - Order here is the order on the page: the featured paper first, then newest first.
 */

export type Paper = {
  id: string
  title: string
  shortName?: string
  authors: string | null
  /** Short badge, e.g. "Workshop · NeurIPS 2026". */
  badge: string
  /** Full venue line for the author row and citations. */
  venue: string
  year: number
  /** First arXiv version, 'YYYY-MM-DD', for structured data. */
  datePublished: string
  arxivId: string
  summary: string | null
  draftSummary?: string
  links: { code?: string; dataset?: string; openReview?: string }
  featured?: boolean
}

export const arxivAbs = (id: string) => `https://arxiv.org/abs/${id}`
export const arxivPdf = (id: string) => `https://arxiv.org/pdf/${id}`

/** LinAlg-Bench extras used only by its deep-dive on the Research page. */
export const LINALG_BENCH = {
  name: 'LinAlg-Bench',
  license: 'CC BY 4.0',
  bibtex: `@article{agarwal2026linalgbench,
  title={LinAlg-Bench: A Forensic Benchmark Revealing Structural Failure Modes in LLM Mathematical Reasoning},
  author={Agarwal, Shradha and Rajbhar, Deepak and J, Tariq},
  journal={arXiv preprint arXiv:2605.16675},
  year={2026}
}`,
}

export const PAPERS: Paper[] = [
  {
    id: 'linalg-bench',
    shortName: 'LinAlg-Bench',
    title: 'LinAlg-Bench: A Forensic Benchmark Revealing Structural Failure Modes in LLM Mathematical Reasoning',
    authors: 'Shradha Agarwal, Deepak Rajbhar, Tariq J',
    badge: 'Workshop · NeurIPS 2026',
    venue: 'MATH-AI Workshop at NeurIPS 2026 (short version); arXiv preprint arXiv:2605.16675',
    year: 2026,
    datePublished: '2026-05-15',
    arxivId: '2605.16675',
    summary:
      'Tests 10 frontier language models on linear algebra problems that grow from 3×3 to 5×5 matrices, and classifies every wrong answer by the kind of mistake.',
    links: {
      dataset: 'https://huggingface.co/datasets/LinAlgBench/linalg-bench',
      code: 'https://github.com/linalgbench2026/LinAlgBench',
      openReview: 'https://openreview.net/forum?id=fzVJyQ33Td',
    },
    featured: true,
  },
  {
    id: 'sign-circuit',
    shortName: 'Localization Does Not Imply Steerability',
    title: 'Localization Does Not Imply Steerability: A Mechanistic Study of Sign Errors in LLM Mathematics',
    authors: 'Shradha Agarwal, Tariq J., Deepak Rajbhar',
    badge: 'Preprint · 2026',
    venue: 'arXiv preprint arXiv:2611.07478 (November 2026)',
    year: 2026,
    datePublished: '2026-11-05',
    arxivId: '2611.07478',
    summary: null,
    draftSummary:
      'Shows that finding where a behaviour lives inside a language model does not by itself mean you can steer it.',
    links: { code: 'https://github.com/signcircuits-experiments/sign-circuit-scaling' },
  },
  {
    id: 'pdf-parsing',
    title: 'A Comparative Study of PDF Parsing Tools Across Diverse Document Categories',
    authors: 'Narayan S. Adhikari, Shradha Agarwal',
    badge: 'Preprint · 2024',
    venue: 'arXiv preprint arXiv:2410.09871',
    year: 2024,
    datePublished: '2024-10-13',
    arxivId: '2410.09871',
    summary: null,
    draftSummary:
      'Compares popular PDF parsing tools across different kinds of documents to show which tool works best for which.',
    links: { code: 'https://github.com/shradhautk/pdf-parsing-tools-comparative-study' },
  },
]

export const FEATURED_PAPER = PAPERS.find((p) => p.featured)!

/** schema.org ItemList of ScholarlyArticle for the Research page. Authors only when known. */
export function papersJsonLd() {
  return {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: 'GradeAnt publications',
    itemListElement: PAPERS.map((p, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      item: {
        '@type': 'ScholarlyArticle',
        headline: p.title,
        url: arxivAbs(p.arxivId),
        sameAs: [arxivPdf(p.arxivId), p.links.code, p.links.openReview].filter(Boolean),
        datePublished: p.datePublished,
        ...(p.authors ? { author: p.authors.split(', ').map((name) => ({ '@type': 'Person', name })) } : {}),
        ...(p.summary ? { abstract: p.summary } : {}),
      },
    })),
  }
}
