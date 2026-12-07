"""PDF text with PyMuPDF (fitz). Imported lazily: only the worker layer ships PyMuPDF."""


def text_with_pages(data):
    """Student answer sheets: '--- Page n ---' separators, as excute_jsonifier.extract_text_from_pdf_fallback.
    '' when the PDF can't be read (scans have no text layer)."""
    import fitz
    try:
        doc = fitz.open(stream=data, filetype='pdf')
    except Exception:  # noqa: BLE001 — a broken PDF has no text; the caller decides
        return ''
    text = ''
    try:
        for page_num, page in enumerate(doc):
            try:
                text += f'\n--- Page {page_num + 1} ---\n'
                text += page.get_text('text')
            except Exception:  # noqa: BLE001 — skip an unreadable page, as the original
                continue
    finally:
        doc.close()
    return text.strip()


def plain_text(data):
    """Question papers: pages concatenated, as jsonifier.JsonifierProcessor.extract_text_from_pdf_s3."""
    import fitz
    try:
        doc = fitz.open(stream=data, filetype='pdf')
    except Exception:  # noqa: BLE001
        return ''
    try:
        return ''.join(doc[i].get_text() for i in range(len(doc)))
    finally:
        doc.close()


def split_pages(data):
    """Each page as its own one-page PDF (answer sheets are read page by page, so every page gets the
    model's full output budget). [] when the PDF can't be read."""
    import fitz
    try:
        doc = fitz.open(stream=data, filetype='pdf')
    except Exception:  # noqa: BLE001 — a broken PDF; the caller decides
        return []
    try:
        pages = []
        for i in range(len(doc)):
            one = fitz.open()
            try:
                one.insert_pdf(doc, from_page=i, to_page=i)
                pages.append(one.tobytes(garbage=3, deflate=True))
            finally:
                one.close()
        return pages
    finally:
        doc.close()


def page_text(data, index):
    """The text layer of one page ('' for scans, or when it can't be read)."""
    import fitz
    try:
        doc = fitz.open(stream=data, filetype='pdf')
    except Exception:  # noqa: BLE001
        return ''
    try:
        return doc[index].get_text('text') if 0 <= index < len(doc) else ''
    except Exception:  # noqa: BLE001
        return ''
    finally:
        doc.close()
