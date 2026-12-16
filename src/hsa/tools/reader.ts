import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PageReader } from '../../vsa/opps/importer.ts';
import { assertResolvesPublic, checkUrl, htmlToText, parseFeed, safeFetch } from './web.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CRAWL_SCRIPT = join(HERE, 'camoufox_crawl.py');
const PYTHON_BIN = process.env.CAMOUFOX_PYTHON ?? '/home/user-df69ce/.venvs/camoufox/bin/python';
const CRAWL_TIMEOUT_MS = 45_000;

interface CrawlResult {
  url: string;
  title: string;
  text: string;
  guidebookUrl?: string | null;
}

function runCamoufox(url: string): Promise<CrawlResult | null> {
  if (!existsSync(PYTHON_BIN) || !existsSync(CRAWL_SCRIPT)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = spawn(PYTHON_BIN, [CRAWL_SCRIPT, url], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let settled = false;
    const finish = (v: CrawlResult | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(null);
    }, CRAWL_TIMEOUT_MS);
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      if (code !== 0) return finish(null);
      try {
        const parsed = JSON.parse(Buffer.concat(out).toString('utf8')) as CrawlResult;
        if (!parsed?.text || parsed.text.length < 30) return finish(null);
        finish(parsed);
      } catch {
        finish(null);
      }
    });
  });
}

/** PageReader nyata: cek SSRF dulu, coba Camoufox deep-crawl (JS + guidebook/PDF), fallback ke safeFetch. */
export const webReader: PageReader = {
  async page(url) {
    const parsed = checkUrl(url);
    await assertResolvesPublic(parsed.hostname.replace(/^\[|\]$/g, ''));
    const crawled = await runCamoufox(parsed.toString());
    if (crawled) {
      return {
        url: crawled.url || parsed.toString(),
        title: crawled.title || '',
        text: crawled.text,
        guidebookUrl: crawled.guidebookUrl ?? null,
      };
    }
    const p = await safeFetch(url);
    const { title, text } = htmlToText(p.body);
    return { url: p.url, title, text };
  },
  async feed(url) {
    const p = await safeFetch(url);
    return parseFeed(p.body).map((i) => ({ title: i.title, link: i.link, summary: i.summary }));
  },
};
