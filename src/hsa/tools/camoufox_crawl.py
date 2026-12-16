import io
import json
import re
import sys
from urllib.parse import urlparse

from camoufox.sync_api import Camoufox
from pypdf import PdfReader

MAX_MAIN_CHARS = 16000
MAX_SUB_CHARS = 5000
MAX_TOTAL_CHARS = 24000

HIGH_KW = re.compile(
    r"\b(rulebook|guidebook|juknis|buku[\s_-]*panduan|panduan|pedoman|booklet|syarat|ketentuan|timeline|jadwal|pendaftaran|registrasi)\b|\.pdf($|\?)",
    re.I,
)
MED_KW = re.compile(
    r"\b(info|detail|lomba|kompetisi|competition|faq|hackathon|olimpiade)\b|drive\.google\.com/file|docs\.google\.com",
    re.I,
)
SKIP_HOST = re.compile(r"(wa\.me|whatsapp\.com|twitter\.com|x\.com|facebook\.com|instagram\.com|t\.me|youtube\.com|youtu\.be|tiktok\.com)$", re.I)


def extract_pdf(data: bytes) -> str:
    if not data.lstrip().startswith(b"%PDF"):
        return ""
    try:
        reader = PdfReader(io.BytesIO(data))
        parts = []
        total = 0
        for page in reader.pages[:12]:
            txt = (page.extract_text() or "").strip()
            if not txt:
                continue
            parts.append(txt)
            total += len(txt)
            if total >= MAX_SUB_CHARS:
                break
        return re.sub(r"\s+", " ", "\n".join(parts)).strip()[:MAX_SUB_CHARS]
    except Exception:
        return ""


def drive_download_url(url: str) -> str | None:
    m = re.search(r"drive\.google\.com/file/d/([a-zA-Z0-9_-]+)", url)
    return f"https://drive.google.com/uc?export=download&id={m.group(1)}" if m else None


def score_link(href: str, text: str, base_host: str) -> int:
    try:
        u = urlparse(href)
    except Exception:
        return -1
    if u.scheme != "https" or not u.netloc:
        return -1
    host = u.netloc.lower()
    if SKIP_HOST.search(host) and "drive.google.com" not in host:
        return -1
    combined = f"{text} {href}"
    score = 0
    if HIGH_KW.search(combined):
        score += 10
    elif MED_KW.search(combined):
        score += 4
    if host == base_host and score > 0:
        score += 3
    return score


def fetch_doc(page, url: str) -> tuple[str, str, str, list[dict]]:
    dl = drive_download_url(url)
    if dl or url.lower().split("?")[0].endswith(".pdf"):
        try:
            resp = page.request.get(dl or url, timeout=20000)
            ct = (resp.headers.get("content-type") or "").lower()
            if "pdf" in ct or url.lower().split("?")[0].endswith(".pdf"):
                return url, "PDF Document", extract_pdf(resp.body()), []
        except Exception:
            pass

    resp = page.goto(url, wait_until="domcontentloaded", timeout=25000)
    if resp and "pdf" in (resp.headers.get("content-type") or "").lower():
        return page.url, "PDF Document", extract_pdf(resp.body()), []

    try:
        page.wait_for_load_state("networkidle", timeout=3000)
    except Exception:
        pass

    data = page.evaluate(
        """() => {
            const title = (document.title || '').trim();
            const text = (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').trim();
            const links = Array.from(document.querySelectorAll('a[href]')).map(a => ({
                href: a.href || '',
                text: (a.innerText || a.getAttribute('aria-label') || a.getAttribute('title') || '').replace(/\\s+/g, ' ').trim()
            }));
            return { title, text, links };
        }"""
    )
    return page.url, data["title"], data["text"], data["links"]


def main():
    if len(sys.argv) < 2:
        sys.exit(2)
    target = sys.argv[1]
    with Camoufox(headless=True, i_know_what_im_doing=True) as browser:
        page = browser.new_page()
        final_url, title, main_text, links = fetch_doc(page, target)
        base_host = urlparse(final_url).netloc.lower()

        seen = {final_url.split("#")[0], target.split("#")[0]}
        scored = []
        for l in links:
            href = l["href"].split("#")[0]
            if not href or href in seen:
                continue
            seen.add(href)
            sc = score_link(href, l["text"], base_host)
            if sc >= 4:
                scored.append((sc, href, l["text"]))
        scored.sort(key=lambda x: -x[0])

        sections = [f"=== HALAMAN UTAMA ===\n{main_text[:MAX_MAIN_CHARS]}"]
        guidebook_url = None
        for sc, href, label in scored[:2]:
            try:
                sub_url, sub_title, sub_text, _ = fetch_doc(page, href)
                if not sub_text or len(sub_text) < 40:
                    continue
                if not guidebook_url and HIGH_KW.search(f"{label} {href}"):
                    guidebook_url = href
                sections.append(f"=== {label or sub_title or 'DETAIL'} ({sub_url}) ===\n{sub_text[:MAX_SUB_CHARS]}")
            except Exception:
                continue

        if scored:
            link_lines = [f"- {label or 'link'}: {href}" for _, href, label in scored[:20]]
            sections.append("=== DAFTAR LINK ===\n" + "\n".join(link_lines))

        combined = "\n\n".join(sections)[:MAX_TOTAL_CHARS]
        print(json.dumps({"url": final_url, "title": title, "text": combined, "guidebookUrl": guidebook_url}, ensure_ascii=False))


if __name__ == "__main__":
    main()
