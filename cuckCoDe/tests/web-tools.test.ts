import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isReadTierTool } from '../src/main/agent/security';
import { executeTool, getToolSchemas, isMutatingCall } from '../src/main/agent/tools';
import {
  DEFAULT_MAX_CHARS,
  HARD_MAX_CHARS,
  MAX_RAW_BYTES,
  WEB_UNTRUSTED_END,
  WEB_UNTRUSTED_MARKER,
  SEARCH_CACHE_MAX_ENTRIES,
  SEARCH_CACHE_TTL_MS,
  clearWebSearchCache,
  decodeEntities,
  githubBlobToRaw,
  htmlToMarkdown,
  isTechnicalQuery,
  wantsStackOverflow,
  webSearchCacheSize,
  filterAndRankResults,
  isAdOrTrackingUrl,
  isPrivateIp,
  isSearchChallengePage,
  parseDuckDuckGoHtml,
  parseRssItems,
  runWebFetch,
  runWebSearch,
  scoreSearchResult,
  stripHtml,
  tightenSearchQuery,
  validatePublicUrl,
  type LookupRecord,
} from '../src/main/agent/web-tools';

const origWebMock = process.env.CUCK_WEB_MOCK;

afterEach(() => {
  if (origWebMock === undefined) delete process.env.CUCK_WEB_MOCK;
  else process.env.CUCK_WEB_MOCK = origWebMock;
});

function makeResponse(body: string, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(body, {
    status: init.status ?? 200,
    headers: init.headers ?? { 'content-type': 'text/html; charset=utf-8' },
  });
}

describe('SSRF protection: isPrivateIp (IPv4 + IPv6)', () => {
  it('blocks private, loopback, CGNAT, link-local, metadata, multicast, reserved and test IPv4 addresses', () => {
    const blocked = [
      '0.0.0.0',
      '0.1.2.3',
      '10.0.0.1',
      '10.255.255.254',
      '100.64.0.1',
      '100.127.255.254',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.1',
      '192.0.2.1',
      '192.168.0.1',
      '192.168.1.100',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.5',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
    ];
    for (const ip of blocked) expect(isPrivateIp(ip), `should block ${ip}`).toBe(true);
  });

  it('allows public IPv4 addresses', () => {
    for (const ip of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '140.82.121.4', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1']) {
      expect(isPrivateIp(ip), `should allow ${ip}`).toBe(false);
    }
  });

  it('blocks private, loopback, ULA, link-local, site-local, multicast, doc, IPv4-mapped & NAT64 private IPv6', () => {
    const blocked = [
      '::',
      '::1',
      '0:0:0:0:0:0:0:1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'fe80::1%eth0',
      'fec0::1',
      'ff02::1',
      '2001:db8::1',
      '100::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.5',
      '::ffff:169.254.169.254',
      '::ffff:192.168.1.1',
      '::ffff:7f00:1',
      '::127.0.0.1',
      '64:ff9b::10.0.0.1',
    ];
    for (const ip of blocked) expect(isPrivateIp(ip), `should block ${ip}`).toBe(true);
  });

  it('allows public IPv6 addresses (including public AAAA records)', () => {
    const allowed = [
      '2606:2800:220:1:248:1893:25c8:1946',
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
      '2a00:1450:4001:800::200e',
      '::ffff:93.184.216.34',
    ];
    for (const ip of allowed) expect(isPrivateIp(ip), `should allow ${ip}`).toBe(false);
  });

  it('rejects empty or invalid IP strings', () => {
    expect(isPrivateIp('')).toBe(true);
    expect(isPrivateIp('not-an-ip')).toBe(true);
    expect(isPrivateIp('999.999.999.999')).toBe(true);
  });
});

describe('SSRF protection: validatePublicUrl', () => {
  const pubLookup = async (): Promise<LookupRecord[]> => [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
  ];

  it('blocks non-http/https schemes and embedded credentials', async () => {
    for (const bad of ['file:///C:/Windows/win.ini', 'ftp://example.com/a', 'javascript:alert(1)', 'data:text/plain,hi', 'gopher://127.0.0.1:70']) {
      await expect(validatePublicUrl(bad, pubLookup)).rejects.toThrow(/http:\/\/ o https:\/\//i);
    }
    await expect(validatePublicUrl('https://user:pass@example.com/', pubLookup)).rejects.toThrow(/credenziali/i);
  });

  it('blocks localhost, *.local, *.internal, and private IP literals', async () => {
    for (const bad of [
      'http://localhost:8080/health',
      'http://sub.localhost/api',
      'http://printer.local/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://127.0.0.1:8080/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]:8080/',
      'http://[fe80::1]/',
      'http://[::ffff:127.0.0.1]/',
    ]) {
      await expect(validatePublicUrl(bad, pubLookup), `should block ${bad}`).rejects.toThrow(/bloccato/i);
    }
  });

  it('blocks hosts when ANY DNS record (A or AAAA) is private, and allows public IPv4 + IPv6', async () => {
    await expect(
      validatePublicUrl('https://rebind.example.com/', async () => [
        { address: '93.184.216.34', family: 4 },
        { address: 'fd00::1', family: 6 },
      ]),
    ).rejects.toThrow(/IP privato bloccato/i);

    await expect(validatePublicUrl('https://nxdomain.example.com/', async () => [])).rejects.toThrow(/non risolvibile/i);

    const ok = await validatePublicUrl('https://example.com/docs', pubLookup);
    expect(ok).toBe('https://example.com/docs');
    expect(await validatePublicUrl('https://[2606:4700:4700::1111]/', pubLookup)).toBe('https://[2606:4700:4700::1111]/');
  });
});

describe('HTML stripping and entity decoding', () => {
  it('decodes named, decimal, and hex entities without double-unescaping &amp;', () => {
    expect(decodeEntities('A&nbsp;&lt;B&gt;&nbsp;&quot;C&quot;&#39;D&#x21;&#63;')).toBe('A <B> "C"\'D!?');
    expect(decodeEntities('&amp;lt;script&amp;gt;')).toBe('&lt;script&gt;');
    expect(decodeEntities('<![CDATA[valore &amp; testo]]>')).toBe('valore & testo');
    // Out-of-range numeric entity must not throw
    expect(decodeEntities('ok &#x99999999; fine')).toBe('ok  fine');
  });

  it('strips script/style/noscript/svg/comments and preserves clean text breaks', () => {
    const html = `
      <html><head><style>body{color:red}</style><script>alert("xss")</script></head>
      <body><!-- comment --><h1>Titolo</h1><p>Uno &nbsp; due</p><noscript>nojs</noscript><p>Tre&#x21;</p></body></html>
    `;
    const clean = stripHtml(html);
    expect(clean).toBe('Titolo\nUno due\nTre!');
    expect(clean).not.toContain('alert');
    expect(clean).not.toContain('color:red');
  });

  it('parses RSS items and DuckDuckGo HTML fallback cleanly', () => {
    const rss = `<rss><channel><item><title><![CDATA[Vitest &amp; Docs]]></title><link>https://vitest.dev</link><description>&lt;b&gt;Fast&lt;/b&gt;&nbsp;runner</description></item></channel></rss>`;
    expect(parseRssItems(rss, 5)).toEqual([{ title: 'Vitest & Docs', url: 'https://vitest.dev', snippet: 'Fast runner' }]);

    const ddg = `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.org%2Fapi">API &amp; Guide</a><a class="result__snippet">Snippet&nbsp;test</a>`;
    expect(parseDuckDuckGoHtml(ddg, 5)).toEqual([{ title: 'API & Guide', url: 'https://docs.example.org/api', snippet: 'Snippet test' }]);
  });
});

describe('runWebSearch & runWebFetch (mocked fetch + SSRF redirect checks)', () => {
  const pubLookup = async (host: string): Promise<LookupRecord[]> => {
    if (host === 'evil-internal.example') return [{ address: '10.0.0.42', family: 4 }];
    return [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ];
  };

  it('web_fetch follows safe redirects and blocks redirects to private IPs or non-http schemes', async () => {
    const fetchRedirectToPrivate: typeof fetch = async (input) => {
      const u = String(input);
      if (u === 'https://public.example/start') {
        return new Response('', { status: 302, headers: { location: 'http://127.0.0.1:8080/secret' } });
      }
      return makeResponse('should never be reached');
    };
    const r1 = await runWebFetch('https://public.example/start', {}, { fetchImpl: fetchRedirectToPrivate, lookupImpl: pubLookup, mock: false });
    expect(r1.ok).toBe(false);
    expect(r1.text).toMatch(/bloccato/i);

    const fetchRedirectToInternalDns: typeof fetch = async (input) => {
      if (String(input) === 'https://public.example/hop') {
        return new Response('', { status: 301, headers: { location: 'https://evil-internal.example/admin' } });
      }
      return makeResponse('should never be reached');
    };
    const r2 = await runWebFetch('https://public.example/hop', {}, { fetchImpl: fetchRedirectToInternalDns, lookupImpl: pubLookup, mock: false });
    expect(r2.ok).toBe(false);
    expect(r2.text).toMatch(/IP privato bloccato/i);

    const fetchSafeRedirect: typeof fetch = async (input) => {
      if (String(input) === 'https://public.example/old') {
        return new Response('', { status: 302, headers: { location: '/new' } });
      }
      return makeResponse('<html><body><h1>Nuova Pagina</h1><p>Contenuto ok.</p></body></html>');
    };
    const r3 = await runWebFetch('https://public.example/old', {}, { fetchImpl: fetchSafeRedirect, lookupImpl: pubLookup, mock: false });
    expect(r3.ok).toBe(true);
    expect(r3.finalUrl).toBe('https://public.example/new');
    expect(r3.text).toContain(WEB_UNTRUSTED_MARKER);
    expect(r3.text).toContain(WEB_UNTRUSTED_END);
    expect(r3.text).toContain('Nuova Pagina');
  });

  it('web_fetch enforces redirect hop cap (max 5), raw 250 KB cap, and max_chars hard cap (14000)', async () => {
    let hops = 0;
    const loopFetch: typeof fetch = async () => {
      hops++;
      return new Response('', { status: 302, headers: { location: `https://public.example/h${hops}` } });
    };
    const rLoop = await runWebFetch('https://public.example/h0', {}, { fetchImpl: loopFetch, lookupImpl: pubLookup, mock: false });
    expect(rLoop.ok).toBe(false);
    expect(rLoop.text).toMatch(/troppi redirect/i);

    const huge = 'x'.repeat(MAX_RAW_BYTES + 50_000);
    const hugeFetch: typeof fetch = async () => makeResponse(huge, { headers: { 'content-type': 'text/plain' } });
    const rHuge = await runWebFetch('https://public.example/big.txt', { maxChars: 99_999 }, { fetchImpl: hugeFetch, lookupImpl: pubLookup, mock: false });
    expect(rHuge.ok).toBe(true);
    expect(rHuge.truncated).toBe(true);
    // Extracted content capped at HARD_MAX_CHARS (plus untrusted wrapper + suffix)
    expect(rHuge.text.length).toBeLessThan(HARD_MAX_CHARS + 300);
    expect(DEFAULT_MAX_CHARS).toBe(10_000);
  });

  it('web_search uses DuckDuckGo HTML primary (never poisoned Bing RSS), supports Wikipedia IT->EN, GitHub, and wraps output as untrusted', async () => {
    const called: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      called.push(u);
      if (u.includes('duckduckgo.com')) {
        return makeResponse('<a class="result__a" href="https://docs.python.org/3/">Python Docs</a><a class="result__snippet">Official python docs</a>');
      }
      if (u.includes('it.wikipedia.org')) return makeResponse(JSON.stringify({ query: { search: [] } }), { headers: { 'content-type': 'application/json' } });
      if (u.includes('en.wikipedia.org')) {
        return makeResponse(JSON.stringify({ query: { search: [{ title: 'TypeScript', snippet: 'Typed <span>JS</span>' }] } }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.includes('api.github.com')) {
        return makeResponse(
          JSON.stringify({ items: [{ full_name: 'vitest-dev/vitest', stargazers_count: 15000, html_url: 'https://github.com/vitest-dev/vitest', description: 'Test framework' }] }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return makeResponse('');
    };

    const rWeb = await runWebSearch('python docs', { source: 'web', maxResults: 3 }, { fetchImpl: mockFetch, mock: false });
    expect(rWeb.ok).toBe(true);
    expect(rWeb.results[0]).toMatchObject({ title: 'Python Docs', url: 'https://docs.python.org/3/' });
    expect(rWeb.text).toContain(WEB_UNTRUSTED_MARKER);
    expect(called.some((u) => u.includes('duckduckgo.com'))).toBe(true);
    expect(called.some((u) => u.includes('bing.com'))).toBe(false);

    const rWiki = await runWebSearch('TypeScript', { source: 'wiki' }, { fetchImpl: mockFetch, mock: false });
    expect(rWiki.results[0]).toMatchObject({ title: 'TypeScript', url: 'https://en.wikipedia.org/wiki/TypeScript', snippet: 'Typed JS' });
    expect(rWiki.text).toContain(WEB_UNTRUSTED_MARKER);

    const rGh = await runWebSearch('vitest', { source: 'github' }, { fetchImpl: mockFetch, mock: false });
    expect(rGh.results[0].title).toContain('vitest-dev/vitest');
    expect(rGh.text).toContain(WEB_UNTRUSTED_MARKER);
  });

  it('web_fetch rejects binary MIME types cleanly instead of stripping binary garbage', async () => {
    const pdfFetch: typeof fetch = async () =>
      makeResponse('%PDF-1.7 binary payload', { status: 200, headers: { 'content-type': 'application/pdf' } });
    const r = await runWebFetch('https://www.dmtf.org/DSP0134.pdf', {}, { fetchImpl: pdfFetch, lookupImpl: pubLookup, mock: false });
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/contenuto binario/i);
    expect(r.text).toContain('application/pdf');
  });

  it('CUCK_WEB_MOCK=1 returns deterministic untrusted-wrapped results while still blocking SSRF in web_fetch', async () => {
    process.env.CUCK_WEB_MOCK = '1';
    const rs = await runWebSearch('electron ipc', { source: 'web', maxResults: 2 });
    expect(rs.ok).toBe(true);
    expect(rs.results).toHaveLength(2);
    expect(rs.text).toContain(WEB_UNTRUSTED_MARKER);

    const rfOk = await runWebFetch('https://docs.example.org/ipc');
    expect(rfOk.ok).toBe(true);
    expect(rfOk.text).toContain(WEB_UNTRUSTED_MARKER);

    const rfBlocked = await runWebFetch('http://127.0.0.1:8080/health');
    expect(rfBlocked.ok).toBe(false);
    expect(rfBlocked.text).toMatch(/bloccato/i);
  });
});

describe('web_search quality hardening: anti-noise, ad filtering, query tightening, challenge fallback', () => {
  it('parseDuckDuckGoHtml skips ads, tracking redirects, challenge pages, and preserves snippet alignment when a result lacks a snippet', () => {
    const html = `
      <div class="result results_links result--ad">
        <a class="result__a" href="//duckduckgo.com/y.js?ad_domain=spam.example&amp;ad_provider=bing">Sponsored Spam</a>
        <a class="result__snippet">Buy now!</a>
      </div>
      <div class="result results_links web-result">
        <h2 class="result__title"><a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Flearn.microsoft.com%2Fen-us%2Fwindows%2Fwin32%2Fapi%2Fsysinfoapi%2Fnf-sysinfoapi-getsystemfirmwaretable" class="result__a">GetSystemFirmwareTable (sysinfoapi.h)</a></h2>
      </div>
      <div class="result results_links web-result">
        <h2 class="result__title"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.dmtf.org%2FDSP0134_3.9.0.pdf">SMBIOS Specification 3.9</a></h2>
        <a class="result__snippet">System Management <b>BIOS</b> specification Type 1 and Type 2 serial number offsets.</a>
      </div>
    `;
    const parsed = parseDuckDuckGoHtml(html, 5);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({
      title: 'GetSystemFirmwareTable (sysinfoapi.h)',
      url: 'https://learn.microsoft.com/en-us/windows/win32/api/sysinfoapi/nf-sysinfoapi-getsystemfirmwaretable',
      snippet: '',
    });
    expect(parsed[1]).toEqual({
      title: 'SMBIOS Specification 3.9',
      url: 'https://www.dmtf.org/DSP0134_3.9.0.pdf',
      snippet: 'System Management BIOS specification Type 1 and Type 2 serial number offsets.',
    });

    expect(isSearchChallengePage('<div class="anomaly-modal">Unfortunately, bots use DuckDuckGo too.</div>', 200)).toBe(true);
    expect(isSearchChallengePage('<html></html>', 202)).toBe(true);
    expect(parseDuckDuckGoHtml('<div class="anomaly-modal"><form id="challenge-form"></form></div>', 5)).toEqual([]);
    expect(isAdOrTrackingUrl('https://duckduckgo.com/y.js?ad_domain=test')).toBe(true);
    expect(isAdOrTrackingUrl('https://www.bing.com/aclick?ld=abc')).toBe(true);
    expect(isAdOrTrackingUrl('https://www.googleadservices.com/pagead/aclk')).toBe(true);
    expect(isAdOrTrackingUrl('https://learn.microsoft.com/en-us/windows/win32/api/sysinfoapi/nf-sysinfoapi-getsystemfirmwaretable')).toBe(false);
  });

  it('rejects real poisoned/unrelated garbage from 0mxgfcceb (taskbar colors & NSFW/forum noise) and ranks authoritative technical docs', () => {
    const qSmbios = 'SMBIOS structure type 1 BIOS serial number offset type 2 baseboard serial number offset spec';
    const qFirmware = 'GetSystemFirmwareTable RSMB raw table header signature parse SMBIOS structures C';

    const poisonedSmbios = [
      {
        title: 'Personalizza i colori in Windows | Microsoft Support',
        url: 'https://support.microsoft.com/it-it/windows/experience/personalization/personalize-your-colors-in-windows',
        snippet: 'Personalizza i colori del menu Start e della barra delle applicazioni.',
      },
      {
        title: 'Come Cambiare il Colore della Barra delle Applicazioni in Windows 11',
        url: 'https://www.wikihow.it/Cambiare-il-colore-della-barra-delle-applicazioni-in-Windows-11',
        snippet: 'Vai su Personalizzazione nel menu Impostazioni.',
      },
    ];
    expect(filterAndRankResults(poisonedSmbios, qSmbios, 6)).toEqual([]);

    const poisonedFirmware = [
      {
        title: 'Getting naked in public! - Reddit',
        url: 'https://www.reddit.com/r/FlashingAndFlaunting/',
        snippet: 'Girls and couples getting naughty in public places.',
      },
      {
        title: 'Se désabonner de xhamster [Résolu]',
        url: 'https://forums.commentcamarche.net/forum/affich-36239263-se-desabonner-de-xhamster',
        snippet: 'Bonjour, je veux me désabonner de xhamster.',
      },
      {
        // Unrelated MS Learn doc matching only generic words ("table"/"header") and zero technical anchors
        title: 'PE Format - Win32 apps',
        url: 'https://learn.microsoft.com/en-us/windows/win32/debug/pe-format',
        snippet: 'Portable Executable header and section table layout.',
      },
    ];
    expect(filterAndRankResults(poisonedFirmware, qFirmware, 6)).toEqual([]);

    // Mixed good + bad + duplicate URL with utm tracking
    const mixed = [
      ...poisonedFirmware,
      {
        title: 'Some random blog about GetSystemFirmwareTable RSMB',
        url: 'https://random-seo-blog.example/post',
        snippet: 'Brief mention of GetSystemFirmwareTable and RSMB SMBIOS.',
      },
      {
        title: 'GetSystemFirmwareTable function (sysinfoapi.h) - Win32 apps',
        url: 'https://learn.microsoft.com/en-us/windows/win32/api/sysinfoapi/nf-sysinfoapi-getsystemfirmwaretable?utm_source=test',
        snippet: 'Retrieves the specified firmware table (RSMB raw SMBIOS table) from the firmware table provider.',
      },
      {
        title: 'GetSystemFirmwareTable function (sysinfoapi.h) - Win32 apps',
        url: 'https://learn.microsoft.com/en-us/windows/win32/api/sysinfoapi/nf-sysinfoapi-getsystemfirmwaretable',
        snippet: 'Short.',
      },
    ];
    const ranked = filterAndRankResults(mixed, qFirmware, 5);
    expect(ranked).toHaveLength(2);
    expect(ranked[0].url).toContain('learn.microsoft.com');
    expect(scoreSearchResult(ranked[0], qFirmware)).toBeGreaterThan(scoreSearchResult(ranked[1], qFirmware));
  });

  it('tightenSearchQuery compacts keyword-stuffed queries while keeping API identifiers & acronyms in order', () => {
    const t1 = tightenSearchQuery('SMBIOS structure type 1 BIOS serial number offset type 2 baseboard serial number offset spec');
    expect(t1.split(' ').length).toBeLessThanOrEqual(6);
    expect(t1).toContain('SMBIOS');
    expect(t1).toContain('BIOS');
    expect(t1).toContain('baseboard');

    const t2 = tightenSearchQuery('GetSystemFirmwareTable RSMB raw table header signature parse SMBIOS structures C');
    expect(t2.split(' ').length).toBeLessThanOrEqual(6);
    expect(t2).toContain('GetSystemFirmwareTable');
    expect(t2).toContain('RSMB');
    expect(t2).toContain('SMBIOS');

    // Already concise queries are preserved untouched
    expect(tightenSearchQuery('vitest mock fetch typescript')).toBe('vitest mock fetch typescript');
  });

  it('auto-tightens long queries when initial DDG search returns 0 hits', async () => {
    const seenQueries: string[] = [];
    const longQ = 'GetSystemFirmwareTable RSMB raw table header signature parse SMBIOS structures C';
    const mockFetch: typeof fetch = async (input) => {
      const u = new URL(String(input));
      if (u.hostname.includes('duckduckgo.com')) {
        const q = u.searchParams.get('q') ?? '';
        seenQueries.push(q);
        if (q.split(' ').length > 7) {
          return makeResponse('<div id="links" class="results"></div>');
        }
        return makeResponse(
          '<div class="result web-result"><a class="result__a" href="https://learn.microsoft.com/en-us/windows/win32/api/sysinfoapi/nf-sysinfoapi-getsystemfirmwaretable">GetSystemFirmwareTable function (sysinfoapi.h)</a><a class="result__snippet">Raw SMBIOS (RSMB) firmware table.</a></div>',
        );
      }
      return makeResponse('', { status: 404 });
    };

    const res = await runWebSearch(longQ, { source: 'web', maxResults: 4 }, { fetchImpl: mockFetch, mock: false });
    expect(res.ok).toBe(true);
    expect(seenQueries).toHaveLength(2);
    expect(seenQueries[0]).toBe(longQ);
    expect(seenQueries[1].split(' ').length).toBeLessThanOrEqual(6);
    expect(res.results).toHaveLength(1);
    expect(res.results[0].url).toContain('nf-sysinfoapi-getsystemfirmwaretable');
  });

  it('falls back to Microsoft Learn / StackOverflow / Wikipedia when DDG returns HTTP 202 CAPTCHA, and reports clearly when all results are irrelevant noise', async () => {
    const q = 'GetSystemFirmwareTable RSMB raw table header signature parse SMBIOS structures C';
    const captchaFallbackFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes('duckduckgo.com')) {
        return makeResponse('<div class="anomaly-modal">bots use DuckDuckGo too</div>', { status: 202 });
      }
      if (u.includes('learn.microsoft.com/api/search')) {
        return makeResponse(
          JSON.stringify({
            results: [
              {
                title: 'Training for Data Engineers',
                url: 'https://learn.microsoft.com/en-us/training/career-paths/data-engineer',
                description: 'Unrelated training page.',
              },
              {
                title: 'GetSystemFirmwareTable function (sysinfoapi.h) - Win32 apps',
                url: 'https://learn.microsoft.com/en-us/windows/win32/api/sysinfoapi/nf-sysinfoapi-getsystemfirmwaretable',
                description: 'Retrieves the raw SMBIOS (RSMB) firmware table.',
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      if (u.includes('api.stackexchange.com')) {
        return makeResponse(JSON.stringify({ items: [] }), { headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('wikipedia.org')) {
        return makeResponse(JSON.stringify({ query: { search: [] } }), { headers: { 'content-type': 'application/json' } });
      }
      return makeResponse('', { status: 404 });
    };

    const resOk = await runWebSearch(q, { source: 'web', maxResults: 5 }, { fetchImpl: captchaFallbackFetch, mock: false });
    expect(resOk.ok).toBe(true);
    expect(resOk.results).toHaveLength(1);
    expect(resOk.results[0].title).toContain('GetSystemFirmwareTable');

    // When every backend returns only irrelevant garbage, report honestly with 0 results
    const allGarbageFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes('duckduckgo.com')) {
        return makeResponse(
          '<div class="result web-result"><a class="result__a" href="https://www.wikihow.it/colori">Cambiare colore barra Windows</a><a class="result__snippet">Personalizzazione colori.</a></div>',
        );
      }
      return makeResponse(JSON.stringify({ results: [], items: [], query: { search: [] } }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const resEmpty = await runWebSearch(q, { source: 'web', maxResults: 5 }, { fetchImpl: allGarbageFetch, mock: false });
    expect(resEmpty.ok).toBe(true);
    expect(resEmpty.results).toEqual([]);
    expect(resEmpty.text).toMatch(/nessun risultato rilevante/i);
    expect(resEmpty.text).toContain(WEB_UNTRUSTED_MARKER);
  });
});

describe('tools.ts & security.ts integration', () => {
  it('classifies web_search and web_fetch as read-tier and exposes them in read-only modes (plan/ask/review/grill)', () => {
    expect(isReadTierTool('web_search')).toBe(true);
    expect(isReadTierTool('web_fetch')).toBe(true);
    expect(isMutatingCall('web_search', { query: 'test' })).toBe(false);
    expect(isMutatingCall('web_fetch', { url: 'https://example.com' })).toBe(false);

    const readOnlyNames = getToolSchemas(true).map((t) => t.function.name);
    expect(readOnlyNames).toContain('web_search');
    expect(readOnlyNames).toContain('web_fetch');
    expect(readOnlyNames).not.toContain('write_file');

    const fullNames = getToolSchemas(false).map((t) => t.function.name);
    expect(fullNames).toContain('web_search');
    expect(fullNames).toContain('web_fetch');
  });

  it('executeTool returns status="blocked" when web_fetch targets a private IP', async () => {
    const res = await executeTool(
      'web_fetch',
      { url: 'http://127.0.0.1:8080/health' },
      {
        root: '',
        mode: 'plan',
        settings: {} as never,
        signal: new AbortController().signal,
        git: {} as never,
        setTodos: () => undefined,
        webDeps: { mock: true },
      },
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe('blocked');
  });
});

// ---------------------------------------------------------------- Pillar 2: coding-grade web grounding
describe('web_fetch: GitHub blob -> raw.githubusercontent.com (SSRF-checked, 404 fallback)', () => {
  const blob = 'https://github.com/acme/drivers/blob/main/inc/ntddndis.h';
  const raw = 'https://raw.githubusercontent.com/acme/drivers/main/inc/ntddndis.h';
  const header = '#define OID_802_3_PERMANENT_ADDRESS 0x01010101\n#define OID_802_3_CURRENT_ADDRESS   0x01010102\n';

  it('githubBlobToRaw rewrites only file blob URLs', () => {
    expect(githubBlobToRaw(blob)).toBe(raw);
    expect(githubBlobToRaw('https://www.github.com/a/b/blob/v1.2/src/x.c#L10-L20')).toBe('https://raw.githubusercontent.com/a/b/v1.2/src/x.c');
    for (const u of ['https://github.com/a/b', 'https://github.com/a/b/tree/main/src', 'https://gist.github.com/a/b/blob/x', raw, 'https://example.com/a/b/blob/main/x.c', 'not a url']) {
      expect(githubBlobToRaw(u)).toBeNull();
    }
  });

  it('reads the pure header from raw.githubusercontent.com after validating its host too', async () => {
    const looked: string[] = [];
    const lookup = async (host: string): Promise<LookupRecord[]> => {
      looked.push(host);
      return [{ address: '185.199.108.133', family: 4 }];
    };
    const called: string[] = [];
    const f: typeof fetch = async (input) => {
      called.push(String(input));
      if (String(input) === raw) return makeResponse(header, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      return makeResponse('<html><body><div id="react-app">250 KB of GitHub UI</div></body></html>');
    };
    const r = await runWebFetch(blob, {}, { fetchImpl: f, lookupImpl: lookup, mock: false });
    expect(r.ok).toBe(true);
    expect(r.finalUrl).toBe(raw);
    expect(r.text).toContain('#define OID_802_3_PERMANENT_ADDRESS 0x01010101');
    expect(r.text).toContain(WEB_UNTRUSTED_MARKER);
    expect(called).toEqual([raw]);
    expect(looked).toEqual(['github.com', 'raw.githubusercontent.com']);
  });

  it('falls back to the original blob URL when the raw file is missing (404)', async () => {
    const f: typeof fetch = async (input) => {
      if (String(input) === raw) return makeResponse('404: Not Found', { status: 404, headers: { 'content-type': 'text/plain' } });
      return makeResponse('<html><body><main><h1>ntddndis.h</h1><p>Pagina GitHub originale con il contenuto del file e abbastanza testo da essere considerata sostanziale per la selezione del main.</p></main></body></html>');
    };
    const r = await runWebFetch(blob, {}, { fetchImpl: f, lookupImpl: async () => [{ address: '140.82.121.4', family: 4 }], mock: false });
    expect(r.ok).toBe(true);
    expect(r.finalUrl).toBe(blob);
    expect(r.text).toContain('# ntddndis.h');
  });

  it('never fetches the raw host when it resolves to a private IP (SSRF), and still serves the public original', async () => {
    const called: string[] = [];
    const lookup = async (host: string): Promise<LookupRecord[]> =>
      host === 'raw.githubusercontent.com' ? [{ address: '10.0.0.5', family: 4 }] : [{ address: '140.82.121.4', family: 4 }];
    const f: typeof fetch = async (input) => {
      called.push(String(input));
      return makeResponse('<html><body><p>originale</p></body></html>');
    };
    const r = await runWebFetch(blob, {}, { fetchImpl: f, lookupImpl: lookup, mock: false });
    expect(called).toEqual([blob]);
    expect(r.finalUrl).toBe(blob);
  });
});

describe('htmlToMarkdown: structured Markdown for docs, specs and code', () => {
  const page = `<!doctype html><html><head><title>GetSystemFirmwareTable function</title><style>.x{}</style></head><body>
    <header class="site"><a href="/">Microsoft Learn</a><nav><a href="/a">Docs</a><a href="/b">Training</a></nav></header>
    <div class="breadcrumbs"><a>Windows</a> / <a>Win32</a></div>
    <aside><h3>In questo articolo</h3><ul><li>Sintassi</li></ul></aside>
    <main id="main">
      <h1>GetSystemFirmwareTable function (sysinfoapi.h)</h1>
      <p>Retrieves the specified firmware table from the <code>firmware table provider</code>. Raw SMBIOS data is returned with the <b>RSMB</b> signature.</p>
      <h2>Syntax</h2>
      <pre><code class="lang-cpp">UINT GetSystemFirmwareTable(
  [in]  DWORD FirmwareTableProviderSignature,
  [out] PVOID pFirmwareTableBuffer,
        DWORD BufferSize
);
#include &lt;windows.h&gt;
if (a &amp;&amp; b) {}</code></pre>
      <h2>Structure</h2>
      <table><thead><tr><th>Offset</th><th>Name</th><th>Type</th></tr></thead>
        <tbody><tr><td>0x00</td><td>Used20CallingMethod</td><td><code>BYTE</code></td></tr>
        <tr><td>0x04</td><td>Length</td><td>DWORD | size</td></tr></tbody></table>
      <div class="feedback"><button>Yes</button><button>No</button> Was this page helpful?</div>
      <script>trackPageView()</script>
    </main>
    <footer>© Microsoft 2026 · Privacy · Terms</footer>
  </body></html>`;

  it('keeps only <main>, drops nav/header/footer/aside/breadcrumbs/scripts/feedback', () => {
    const md = htmlToMarkdown(page);
    for (const noise of ['Training', 'In questo articolo', 'Windows / Win32', 'Privacy', 'trackPageView', 'Was this page helpful', '.x{}']) {
      expect(md).not.toContain(noise);
    }
    expect(md).toContain('# GetSystemFirmwareTable function (sysinfoapi.h)');
    expect(md).toContain('## Syntax');
    expect(md).toContain('## Structure');
    expect(md).toContain('`firmware table provider`');
  });

  it('turns <pre><code> into a fenced block with indentation, newlines and decoded entities intact', () => {
    const md = htmlToMarkdown(page);
    expect(md).toContain(
      '```cpp\nUINT GetSystemFirmwareTable(\n  [in]  DWORD FirmwareTableProviderSignature,\n  [out] PVOID pFirmwareTableBuffer,\n        DWORD BufferSize\n);\n#include <windows.h>\nif (a && b) {}\n```',
    );
  });

  it('converts tables into clean Markdown tables (pipes escaped, inline code kept)', () => {
    const md = htmlToMarkdown(page);
    expect(md).toContain('| Offset | Name | Type |\n| --- | --- | --- |\n| 0x00 | Used20CallingMethod | `BYTE` |\n| 0x04 | Length | DWORD \\| size |');
  });

  it('falls back to <body> when <main> is not substantial, keeps the H1 of an article header, and uses <title> when there is no H1', () => {
    const tinyMain = '<html><body><main><p>Hi</p></main><div><h2>Real content</h2><p>' + 'parole '.repeat(120) + '</p></div></body></html>';
    expect(htmlToMarkdown(tinyMain)).toContain('## Real content');
    const article = '<html><body><article><header><h1>Titolo articolo</h1><span>12 min read · share</span></header><p>' + 'testo '.repeat(100) + '</p></article></body></html>';
    const md = htmlToMarkdown(article);
    expect(md).toContain('# Titolo articolo');
    expect(md).not.toContain('12 min read');
    expect(htmlToMarkdown('<html><head><title>Solo titolo</title></head><body><p>corpo</p></body></html>')).toMatch(/^# Solo titolo\n\ncorpo$/);
  });

  it('web_fetch returns Markdown for text/html pages and raw text for text/plain', async () => {
    const f: typeof fetch = async () => makeResponse(page);
    const r = await runWebFetch('https://learn.microsoft.com/en-us/windows/win32/api/sysinfoapi/nf-sysinfoapi-getsystemfirmwaretable', {}, {
      fetchImpl: f,
      lookupImpl: async () => [{ address: '13.107.246.40', family: 4 }],
      mock: false,
    });
    expect(r.ok).toBe(true);
    expect(r.text).toContain('```cpp');
    expect(r.text).toContain('| Offset | Name | Type |');
    expect(r.text).not.toContain('Training');
  });
});

describe('web_search: parallel technical grounding + LRU cache', () => {
  beforeEach(() => clearWebSearchCache());

  it('classifies technical queries (APIs, macros, headers, WDK/SMBIOS/RFC) and StackOverflow-worthy ones', () => {
    for (const q of [
      'OID_802_3_PERMANENT_ADDRESS OID_802_3_CURRENT_ADDRESS ntddndis.h',
      'SMBIOS structure type 0 type 1 type 2 serial number offset',
      'GetSystemFirmwareTable RSMB Windows WDK',
      'RFC 7231 caching headers',
      'IOCTL_NDIS_QUERY_GLOBAL_STATS example',
    ]) {
      expect(isTechnicalQuery(q)).toBe(true);
    }
    for (const q of ['ricetta pizza napoletana', 'meteo roma domani', 'python docs']) expect(isTechnicalQuery(q)).toBe(false);
    expect(wantsStackOverflow('LNK2019 unresolved external symbol NdisMIndicateStatusEx')).toBe(true);
    expect(wantsStackOverflow('TS2322 error typescript generic')).toBe(true);
    expect(wantsStackOverflow('OID_802_3_PERMANENT_ADDRESS ntddndis.h')).toBe(false);
  });

  it('technical queries hit DuckDuckGo + Microsoft Learn IN PARALLEL, merge, dedupe by canonical URL and rank authority first', async () => {
    const started: Record<string, number> = {};
    const finished: Record<string, number> = {};
    let clock = 0;
    const docUrl = 'https://learn.microsoft.com/en-us/windows-hardware/drivers/network/oid-802-3-permanent-address';
    const f: typeof fetch = async (input) => {
      const u = String(input);
      const key = u.includes('duckduckgo') ? 'ddg' : u.includes('learn.microsoft.com/api/search') ? 'learn' : u.includes('stackexchange') ? 'so' : 'other';
      started[key] = ++clock;
      await new Promise((r) => setTimeout(r, key === 'ddg' ? 40 : 5));
      finished[key] = ++clock;
      if (key === 'ddg') {
        return makeResponse(
          `<div class="result"><a class="result__a" href="${docUrl}?utm_source=ddg">OID_802_3_PERMANENT_ADDRESS - Windows drivers</a><a class="result__snippet">OID_802_3_PERMANENT_ADDRESS returns the permanent MAC address (ntddndis.h).</a></div>` +
            '<div class="result"><a class="result__a" href="https://forum.example.net/t/mac">MAC address change OID_802_3_PERMANENT_ADDRESS forum</a><a class="result__snippet">random forum thread about OID_802_3_PERMANENT_ADDRESS</a></div>',
        );
      }
      if (key === 'learn') {
        return makeResponse(
          JSON.stringify({
            results: [
              { title: 'OID_802_3_PERMANENT_ADDRESS - Windows drivers', url: docUrl, description: 'The OID_802_3_PERMANENT_ADDRESS OID returns the permanent address (ntddndis.h).' },
              { title: 'OID_802_3_CURRENT_ADDRESS - Windows drivers', url: 'https://learn.microsoft.com/en-us/windows-hardware/drivers/network/oid-802-3-current-address', description: 'OID_802_3_CURRENT_ADDRESS current MAC address, ntddndis.h.' },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return makeResponse('', { status: 404 });
    };
    const r = await runWebSearch('OID_802_3_PERMANENT_ADDRESS OID_802_3_CURRENT_ADDRESS ntddndis.h', { source: 'web', maxResults: 5 }, { fetchImpl: f, mock: false });
    expect(r.ok).toBe(true);
    expect(started.learn).toBeLessThan(finished.ddg); // MS Learn started before DuckDuckGo answered: real parallelism
    expect(started.so).toBeUndefined(); // not an error/language query
    const urls = r.results.map((x) => x.url.split('?')[0]);
    expect(urls.filter((u) => u === docUrl)).toHaveLength(1); // deduplicated across backends
    expect(urls).toContain('https://learn.microsoft.com/en-us/windows-hardware/drivers/network/oid-802-3-current-address');
    expect(r.results[0].url).toContain('learn.microsoft.com');
  });

  it('adds StackOverflow in parallel for error-style technical queries; non-technical queries stay DuckDuckGo-only', async () => {
    const called: string[] = [];
    const f: typeof fetch = async (input) => {
      called.push(String(input));
      return makeResponse(JSON.stringify({ results: [], items: [], query: { search: [] } }), { headers: { 'content-type': 'application/json' } });
    };
    await runWebSearch('LNK2019 unresolved external symbol NdisMIndicateStatusEx', { source: 'web' }, { fetchImpl: f, mock: false });
    const firstRound = called.slice(0, 3).join(' ');
    expect(firstRound).toContain('duckduckgo.com');
    expect(firstRound).toContain('learn.microsoft.com/api/search');
    expect(firstRound).toContain('api.stackexchange.com');

    called.length = 0;
    const html: typeof fetch = async (input) => {
      called.push(String(input));
      return makeResponse('<a class="result__a" href="https://www.example.org/pizza">Ricetta pizza napoletana</a><a class="result__snippet">ricetta pizza napoletana originale</a>');
    };
    const r = await runWebSearch('ricetta pizza napoletana', { source: 'web' }, { fetchImpl: html, mock: false });
    expect(r.results.length).toBeGreaterThan(0);
    expect(called.every((u) => u.includes('duckduckgo.com'))).toBe(true);
  });

  it('caches identical searches for 5 minutes (LRU, max 64), never caches empty results, and is bypassed by default with an injected fetch or in mock mode', async () => {
    let calls = 0;
    const f: typeof fetch = async (input) => {
      calls++;
      const q = new URL(String(input)).searchParams.get('q') ?? '';
      return makeResponse(`<a class="result__a" href="https://docs.python.org/3/${encodeURIComponent(q)}">Python ${q}</a><a class="result__snippet">python ${q} official docs</a>`);
    };
    const opts = { fetchImpl: f, mock: false, cache: true };
    const a = await runWebSearch('python asyncio', { source: 'web' }, opts);
    const b = await runWebSearch('Python   ASYNCIO', { source: 'web' }, opts);
    expect(calls).toBe(1);
    expect(b).toEqual(a);
    expect(webSearchCacheSize()).toBe(1);

    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + SEARCH_CACHE_TTL_MS + 1);
    try {
      await runWebSearch('python asyncio', { source: 'web' }, opts);
      expect(calls).toBe(2); // expired entry refetched
    } finally {
      spy.mockRestore();
    }

    clearWebSearchCache();
    for (let i = 0; i < SEARCH_CACHE_MAX_ENTRIES + 1; i++) await runWebSearch(`python topic${i}`, { source: 'web' }, opts);
    expect(webSearchCacheSize()).toBe(SEARCH_CACHE_MAX_ENTRIES);
    const before = calls;
    await runWebSearch('python topic0', { source: 'web' }, opts); // evicted (oldest)
    expect(calls).toBe(before + 1);
    await runWebSearch(`python topic${SEARCH_CACHE_MAX_ENTRIES}`, { source: 'web' }, opts); // still cached
    expect(calls).toBe(before + 1);

    clearWebSearchCache();
    const empty: typeof fetch = async () => makeResponse('<div id="links"></div>');
    await runWebSearch('python nothing here', { source: 'web' }, { fetchImpl: empty, mock: false, cache: true });
    expect(webSearchCacheSize()).toBe(0);
    await runWebSearch('python asyncio', { source: 'web' }, { fetchImpl: f, mock: false });
    expect(webSearchCacheSize()).toBe(0); // injected transport: cache off by default
    await runWebSearch('python asyncio', { source: 'web' }, { mock: true, cache: true });
    expect(webSearchCacheSize()).toBe(0); // mock mode bypasses the cache
  });
});
