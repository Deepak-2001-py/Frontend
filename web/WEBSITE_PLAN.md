# GradeAnt website: audit of GradeAnt_Website_Plan.pdf, and the plan (incl. publications)

Written 2026-12-03 by Fable (read-only audit; nothing built yet). Status: **waiting for "go"**.
The PDF (11 Nov 2026) was written about the old static site (now `extra/old-static-site/`); the React
app in `web/` has done most of it. Every status below was checked by reading the code.

## 1. Audit

### Priority 0: remove claims we can't prove
| # | PDF item | Status | Evidence / what's missing |
|---|---|---|---|
| A1 | "Maria Johnson" testimonial | DONE | no match in `web/src` |
| A2 | "thousands of educators" | DONE | no match |
| A3 | "99.x" accuracy figure | DONE | `Home.tsx:10-14`, `Research.tsx:8-13` explain why |
| A4 | LMS answer → "in progress" | DONE | `Contact.tsx:17` |
| A5 | FERPA line linked to Security | DONE | `Contact.tsx:21-22`, `Security.tsx:14-18` |
| A6 | GradeFlow™ keep TM, drop "unmatched" | DONE | `Home.tsx:373-374` |
| A7 | Only math and physics | DONE | `Home.tsx:20,83` |
| A8 | "GradeAnt" spelled one way | DONE | – |

### Priority 0: fix what is broken
| # | PDF item | Status | Evidence / what's missing |
|---|---|---|---|
| B1 | Backslash links | DONE | `LandingKit.tsx:24-30,190-238` |
| B2 | Old URLs → clean routes, with Netlify redirects | PARTIAL | 301s only in `web/nginx.conf:17-48`; `web/netlify.toml` has only the SPA catch-all, so `/resoures/*.html`, `/quick_links/*.html`, `/legal/*.html` show 404 on Netlify |
| B3 | LinkedIn; remove X and GitHub | DONE | unused social icons still in `web/public/img` (cleanup) |
| B4 | contact@ address + test email | PARTIAL | no evidence of test; sender defaults to `no-reply@gradeant.io` (`backend/src/config/index.js:237`) |
| B5 | Contact form must actually send | **PARTIAL, broken in production** | hybrid `email: log` (`config/app.yaml` ~238), `render.yaml` sets no `MAIL_DRIVER`: the visitor sees "sent" but the message only goes to the server log |
| B6 | Office hours in Central time | DONE | `site.ts:5-6` |
| B7 | Footer © year by script | DONE | `LandingKit.tsx:22,255` |
| B8 | sitemap.xml, robots.txt | DONE | `lastmod` hard-coded 2026-11-14 |

### Hero, product, copy and style
| # | PDF item | Status | Evidence / what's missing |
|---|---|---|---|
| C1–C3 | Headline, subline, two buttons | DONE | `Home.tsx:141-157` |
| C4 | Hero right: real screenshot / 5 s clip | PARTIAL | drawn `HeroSplit`, `MEDIA.hero = null` (`site.ts:48`); asset needed |
| C5 | Remove cropped-logo background | DONE | `landing-brand.css:22-24` |
| D1 | Real screenshots instead of pitch images | PARTIAL | drawn screens; all `MEDIA.*` null |
| D2 | 60 s captioned demo video | NOT DONE | slot ready (`Home.tsx:334-341`); MP4 + poster + WebVTT needed |
| D3 | Before / after | PARTIAL | drawn; real cropped screenshot needed |
| E1 | One line-icon set | DONE | Font Awesome still loads on public pages (see H6) |
| E2 | Two colours | DONE | – |
| E3 | One typeface, white space | DONE | Poppins + JetBrains Mono still downloaded on public pages |
| E4 | "Built on research" strip | DONE | `LandingKit.tsx:408-428` |
| E5 | Only "Log in" in nav | DONE | Login still links "Create an account" → `/signup` (see J1) |
| E6 | Phone check; menu/hero don't overlap | PARTIAL | no phone pass on record; closed mobile menu still keyboard-focusable |

### Photos and visuals
| # | PDF item | Status | Evidence / what's missing |
|---|---|---|---|
| F2 | Hero background plain | DONE | – |
| F3 | 4 how-it-works screenshots in browser frame | PARTIAL | frame exists; screenshots needed |
| F6 | About: real group photo + headshots | PARTIAL | headshots done; `group.webp` is a collage |
| F7 | Research chart by matrix size | DONE | `FailureChart.tsx` |
| F9 | Images < 300 KB, WebP, alt, consent | PARTIAL | alt OK; used non-WebP: logo PNG, `student.jpg`, `teacher-avatar.jpg`; unused big files still deployed (2.2 MB `ChatGPT Image…png` etc.) |

### New pages
| # | PDF item | Status | Evidence / what's missing |
|---|---|---|---|
| G0 | Nav: Product · Research · About · Careers · Contact · Log in · Request a pilot | DONE | – |
| G1 | Research: LinAlg-Bench, later BluffBench + sign-circuit | PARTIAL | LinAlg-Bench done; **sign-circuit + PDF-parsing papers (new request)**, no publications list |
| G2 | About + Team (founded 2024, seven people, updated bios) | PARTIAL | bios look old; Shradha's bio vs role/subject inconsistent (`About.tsx:13`) |
| G3 | Backed by: S&T, IGI, CSTS, State of Missouri | NOT DONE | `FUNDERS = []`; needs OKs, full names, logos |
| G4 | Careers | DONE | content only |
| G5 | Security & privacy page | PARTIAL | says DynamoDB + S3 on AWS; live is Supabase + Render (Frankfurt) + pipeline in Stockholm; needs rewrite + compliance sign-off |
| G6 | Request a pilot form | DONE | delivery blocked by B5 |

### Technical
| # | PDF item | Status | Evidence / what's missing |
|---|---|---|---|
| H1 | og:title/description/image | PARTIAL | per-page tags set only by JS; LinkedIn/Slack previews all show the home page |
| H2 | Meta description, sitemap, robots | DONE | same JS caveat |
| H3 | Favicon | DONE | manifest theme colour `#ffffff` vs `#14213D` |
| H4 | Plausible analytics | PARTIAL | off until `VITE_PLAUSIBLE_DOMAIN` set in Netlify |
| H5 | API off `/dev`; data location with S&T | PARTIAL | stale `urls.production` → `/dev` (`config/app.yaml:45-47`); compliance confirmation |
| H6 | Speed | PARTIAL | see F9; render-blocking icon fonts + Poppins on public pages |
| H7 | Accessibility | PARTIAL | menu: no `aria-controls`, no Escape, hidden links focusable; contrast not measured |

Open questions from the PDF: **J1** sign-up open to anyone or pilots only? **J2** full names of IGI and CSTS.

**Counts:** 28 DONE · 16 PARTIAL · 2 NOT DONE · 2 open questions, plus the new papers request.
Code-only gaps: B2, B5, G5, papers, H1, H6, H7. The rest wait on content/assets/people.

## 2. Plan (check-in after each group)

### G1: Trust fixes still live
1. **Forms really send email (B5, B4).** `config/app.yaml` hybrid `email`, `render.yaml` (`MAIL_DRIVER`, `CONTACT_SENDER_EMAIL`, AWS keys `sync:false`), maybe `backend/src/aws/ses.js`. *Why:* visitors are told "sent" while nothing arrives. Never return "sent" from the log driver in production. *Check:* backend tests; both forms on staging reach contact@ with the right Reply-To.
2. **Netlify 301s (B2).** Port the nginx list into `web/netlify.toml` before the SPA catch-all. *Why:* old bookmarks/LinkedIn links hit 404. *Check:* deploy preview + `curl -I` on ~10 old URLs.
3. **Security page matches reality (G5).** `Security.tsx:20-26`. *Why:* "every claim must be true". *Check:* wording approved by you + Shradha (+ S&T compliance).
4. **Sign-up link (E5/J1)** per D3. `Login.tsx:130-135`, `App.tsx:90`, `robots.txt`.

### G2: Research and publications (your request)
1. **`web/src/components/landing/papers.ts`**: typed `Paper` list (id, title, authors|null, venue, status, year, date, arxivId, summary, summaryApproved, topics, links{code,dataset,openReview}, featured, bibtex); `arxivAbs/arxivPdf` helpers; move `RESEARCH.linalgBench` out of `site.ts`. Entries:
   - Sign-circuit: "Localization Does Not Imply Steerability", arXiv 2611.07478, preprint Nov 2026, authors TODO
   - LinAlg-Bench: arXiv 2605.16675, MATH-AI Workshop @ NeurIPS 2026, existing links + BibTeX
   - PDF parsing: "A Comparative Study of PDF Parsing Tools Across Diverse Document Categories", arXiv 2410.09871, 2024, code github.com/shradhautk/pdf-parsing-tools-comparative-study, authors TODO
   *Why:* one source feeds the page, home strip, JSON-LD and sitemap.
2. **`PaperCard`**: venue badge, title h3, authors (hidden while null), one-line summary, buttons Abstract / PDF / Code (/ Dataset), new-tab links with screen-reader text, reuses `.lp-paper-card` look + spotlight + Reveal motion. *Why:* matches the redesign.
3. **Research page**: hero covers all three papers; `#publications` section with the cards; LinAlg-Bench deep-dive kept below as "Featured". No new route.
4. **Links**: footer "Publications" → `/research#publications`; optional "+2 more papers" in the home strip; top nav unchanged.
5. **SEO**: title "Research and publications", sitemap lastmod, JSON-LD `ItemList` of `ScholarlyArticle`.
6. **Checks**: build, lint, Playwright at 375/768/1280, keyboard pass, external links return 200, Lighthouse a11y ≥ 95.

### G3: Accessibility and phone pass (E6, H7)
Mobile menu: `aria-controls`, Escape closes, `inert` when closed, close on route change. Then every public page at 360/390/768/1024 px.

### G4: Sharing previews and analytics (H1, H4)
Build-time per-route `dist/<route>/index.html` with that page's meta (small Vite plugin). Turn on Plausible.

### G5: Speed and asset cleanup (F9, H6)
Delete unused images, convert used PNG/JPG to WebP; load app-only icon fonts from the app shell, not `index.html`.

### G6: Real media drop-in (blocked on assets)
Screenshots, demo video + captions, team photo → `MEDIA` in `site.ts`.

### G7: Content and ops (blocked on people)
Funders, bios, roles, BluffBench, data-region sign-off, remove stale `/dev` URLs.

## 3. Open decisions (recommended first)
- **D1** paper data: (a) `components/landing/papers.ts`; (b) new `src/content/`.
- **D2** form email: (a) SES over HTTPS from Render; (b) Resend/Brevo; (c) Netlify Forms.
- **D3** sign-up: (a) pilots only; (b) open.
- **D4** cards: (a) single column ~900 px; (b) 2-column grid.
- **D5** order: (a) LinAlg-Bench featured, then newest first; (b) strictly by date.
- **D6** "why it matters" line: (a) LinAlg-Bench + PDF parsing only; (b) none for new papers; (c) all three.
- **D7** discoverability: (a) footer link + anchor, nav unchanged; (b) rename nav to "Research & papers".
- **D8** unapproved summaries: (a) hide until approved; (b) ship drafts.
- **D9** share previews: (a) build-time per-route HTML; (b) prerender plugin/service.

## 4. Needed from you
- Author lists for the sign-circuit and PDF-parsing papers; confirm LinAlg-Bench authors ("Tariq J" vs "Tariq Jamil").
- Approve the one-line summaries (drafts, from titles only):
  - Sign-circuit: "Shows that finding where a behaviour lives inside a language model does not by itself mean you can steer it."
  - PDF parsing: "Compares popular PDF parsing tools across different kinds of documents to show which tool works best for which."
- PDF-parsing venue: arXiv only, or published elsewhere?
- Email: sender domain, AWS keys on Render, SES out of sandbox.
- Security page hosting wording (data is in Frankfurt + Stockholm, not the US: a compliance question).
- Assets: screenshots, demo video + captions, team photo, funder OKs/logos, IGI/CSTS full names, updated bios.
- `web/` has no test runner: checks are build, lint and Playwright passes unless you want Vitest/Playwright tests added.
