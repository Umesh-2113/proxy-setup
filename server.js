const express = require('express');
const { createServer } = require('http');
const path = require('path');
const fs = require('fs');
const https = require('https');
const http = require('http');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { HttpProxyAgent } = require('http-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');

const app = express();
const server = createServer(app);

app.use(express.json({ limit: '2mb' }));

const SITE_URL = (process.env.SITE_URL || '').replace(/\/$/, '');
const INDEX_PATH = path.join(__dirname, 'index.html');

function getBaseUrl(req) {
  if (SITE_URL) return SITE_URL;
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.get('host') || 'localhost';
  return `${proto}://${host}`.replace(/\/$/, '');
}

function serveIndex(req, res) {
  let html = fs.readFileSync(INDEX_PATH, 'utf8');
  html = html.replace(/__SITE_URL__/g, getBaseUrl(req));
  res.type('html').send(html);
}

app.get('/', serveIndex);
app.get('/index.html', serveIndex);

app.get('/robots.txt', (req, res) => {
  const base = getBaseUrl(req);
  res.type('text/plain').send(
    `User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${base}/sitemap.xml\n`
  );
});

app.get('/sitemap.xml', (req, res) => {
  const base = getBaseUrl(req);
  const today = new Date().toISOString().split('T')[0];
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${base}/</loc>
    <lastmod>${today}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
  </url>
</urlset>`);
});

app.use(express.static(path.join(__dirname)));

const IP_API_URL = 'http://ip-api.com/json/?fields=status,message,country,countryCode,region,regionName,city,timezone,isp,org,as,query,proxy,hosting';
const TIMEOUT_MS = 20000;
const MAX_BULK = 500;
const CONCURRENCY = 15;

const PRESET_WEBSITES = [
  { id: 'irctc', name: 'IRCTC', url: 'http://www.irctc.co.in', icon: '🚂' },
  { id: 'irctc-main', name: 'IRCTC (HTTPS)', url: 'https://www.irctc.co.in', icon: '🚂' },
  { id: 'google', name: 'Google', url: 'https://www.google.com', icon: '🔍' },
  { id: 'youtube', name: 'YouTube', url: 'https://www.youtube.com', icon: '▶️' },
  { id: 'facebook', name: 'Facebook', url: 'https://www.facebook.com', icon: '📘' },
  { id: 'instagram', name: 'Instagram', url: 'https://www.instagram.com', icon: '📷' },
  { id: 'amazon', name: 'Amazon India', url: 'https://www.amazon.in', icon: '🛒' },
  { id: 'flipkart', name: 'Flipkart', url: 'https://www.flipkart.com', icon: '🛍️' },
  { id: 'paytm', name: 'Paytm', url: 'https://paytm.com', icon: '💳' },
  { id: 'bookmyshow', name: 'BookMyShow', url: 'https://in.bookmyshow.com', icon: '🎬' },
];

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-IN,en;q=0.9,hi;q=0.8',
  Referer: 'https://www.irctc.co.in/',
  Connection: 'keep-alive',
};

function toHttpUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:') {
      u.protocol = 'http:';
      return u.href;
    }
  } catch { /* ignore */ }
  return null;
}

function requestThroughProxy(url, agent, parseJson = false) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(
      url,
      { agent, timeout: TIMEOUT_MS, headers: BROWSER_HEADERS, rejectUnauthorized: false },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          if (body.length < 8192) body += chunk;
        });
        res.on('end', () => {
          if (parseJson) {
            if (res.statusCode >= 200 && res.statusCode < 400) {
              try {
                resolve({ statusCode: res.statusCode, data: JSON.parse(body), body });
              } catch {
                reject(new Error('Invalid JSON response'));
              }
            } else {
              reject(new Error(`HTTP ${res.statusCode}`));
            }
            return;
          }
          resolve({ statusCode: res.statusCode, bodyLength: body.length, body });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Timeout'));
    });
  });
}

async function fetchWebsiteStatus(url, agent) {
  let result = await requestThroughProxy(url, agent, false);

  const isSquidError = result.body && /Squid Software Foundation|ERR_CONNECT_FAIL|Unable to reach/i.test(result.body);
  const shouldTryHttp = url.startsWith('https') && (result.statusCode >= 500 || isSquidError);

  if (shouldTryHttp) {
    const httpUrl = toHttpUrl(url);
    if (httpUrl) {
      try {
        const httpResult = await requestThroughProxy(httpUrl, agent, false);
        if (httpResult.statusCode >= 200 && httpResult.statusCode < 500) {
          return { ...httpResult, checkedUrl: httpUrl, fallback: true };
        }
      } catch { /* keep original result */ }
    }
  }

  return { ...result, checkedUrl: url, fallback: false };
}

function mapIpData(data) {
  if (!data || data.status === 'fail') return null;
  const region = data.regionName
    ? `${data.regionName}${data.countryCode ? `, ${data.countryCode}` : ''}`
    : data.region || '';
  return {
    exitIp: data.query,
    city: data.city || '',
    region,
    country: data.countryCode || '',
    countryName: data.country || '',
    timezone: data.timezone || '',
    organization: data.as || data.org || data.isp || '',
    isp: data.isp || '',
    anonymous: !data.proxy && !data.hosting,
    isProxy: !!data.proxy,
    isHosting: !!data.hosting,
  };
}

async function fetchIpDetails(agent) {
  const { data } = await requestThroughProxy(IP_API_URL, agent, true);
  return mapIpData(data);
}

function attachIpFields(result, ipInfo) {
  if (!ipInfo) return result;
  return {
    ...result,
    ip: ipInfo.exitIp,
    city: ipInfo.city,
    region: ipInfo.region,
    country: ipInfo.countryName || ipInfo.country,
    countryCode: ipInfo.country,
    timezone: ipInfo.timezone,
    organization: ipInfo.organization,
    isp: ipInfo.isp,
    anonymous: ipInfo.anonymous,
    isProxy: ipInfo.isProxy,
    isHosting: ipInfo.isHosting,
  };
}

function isProxySideFailure(statusCode, body = '') {
  const text = String(body || '');
  const squidErr = /Squid Software Foundation|X-Squid-Error|ERR_CONNECT_FAIL|Unable to reach|Authentication required|cache access denied|DENIED|CONNECT tunnel failed/i.test(text);
  const proxyCodes = [407, 502, 504];
  return squidErr || proxyCodes.includes(statusCode) || statusCode >= 500;
}

function proxyErrorMessage(statusCode, body = '') {
  const text = String(body || '');
  if (statusCode === 407 || /authentication required|access denied/i.test(text)) {
    return 'Wrong username or password';
  }
  if (statusCode === 502 || /ERR_CONNECT_FAIL|Unable to reach/i.test(text)) {
    return 'Proxy cannot connect to target';
  }
  if (statusCode === 504) return 'Proxy timed out';
  if (statusCode >= 500) return `Proxy error (HTTP ${statusCode})`;
  if (/Squid Software Foundation|X-Squid-Error/i.test(text)) return 'Proxy server rejected the request';
  return 'Proxy is not working';
}

function classifyWebsiteStatus(statusCode, body = '') {
  if (isProxySideFailure(statusCode, body)) {
    return {
      status: 'dead',
      siteResult: 'dead',
      label: 'Not Working',
      error: proxyErrorMessage(statusCode, body),
    };
  }

  if (statusCode >= 200 && statusCode < 400) {
    return { status: 'live', siteResult: 'working', label: 'Working' };
  }

  if ([401, 403, 429, 503].includes(statusCode)) {
    return { status: 'blocked', siteResult: 'blocked', label: 'Blocked on Site' };
  }

  if (statusCode >= 400 && statusCode < 500) {
    return {
      status: 'dead',
      siteResult: 'dead',
      label: 'Not Working',
      error: proxyErrorMessage(statusCode, body),
    };
  }

  return { status: 'dead', siteResult: 'error', label: 'Not Working', error: 'Proxy is not working' };
}

function parseProxyLine(line, defaultProtocol) {
  let raw = line.trim();
  if (!raw || raw.startsWith('#')) return null;

  let protocol = defaultProtocol || 'http';
  const protoMatch = raw.match(/^(https?|socks4|socks5):\/\//i);
  if (protoMatch) {
    protocol = protoMatch[1].toLowerCase();
    raw = raw.slice(protoMatch[0].length);
  }

  let host, port, username, password;

  const atIdx = raw.lastIndexOf('@');
  if (atIdx !== -1) {
    const auth = raw.slice(0, atIdx);
    const hostPart = raw.slice(atIdx + 1);
    const colonAuth = auth.indexOf(':');
    if (colonAuth !== -1) {
      username = auth.slice(0, colonAuth);
      password = auth.slice(colonAuth + 1);
    } else {
      username = auth;
    }
    raw = hostPart;
  }

  const parts = raw.split(':');
  if (parts.length >= 4 && !username) {
    host = parts[0];
    port = parts[1];
    username = parts[2];
    password = parts.slice(3).join(':');
  } else if (parts.length >= 2) {
    host = parts[0];
    port = parts[1];
  } else {
    return null;
  }

  port = parseInt(port, 10);
  if (!host || !port || port < 1 || port > 65535) return null;

  return { host, port, username, password, protocol };
}

function buildProxyUrl(parsed) {
  const { host, port, username, password, protocol } = parsed;
  let auth = '';
  if (username) {
    auth = `${encodeURIComponent(username)}:${encodeURIComponent(password || '')}@`;
  }
  const proto = protocol.startsWith('socks') ? protocol : 'http';
  return `${proto}://${auth}${host}:${port}`;
}

function getAgent(proxyUrl, protocol) {
  if (protocol === 'socks4' || protocol === 'socks5') {
    return new SocksProxyAgent(proxyUrl);
  }
  if (protocol === 'https') {
    return new HttpsProxyAgent(proxyUrl);
  }
  return new HttpProxyAgent(proxyUrl);
}

function isPrivateHost(hostname) {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local')) return true;
  if (h === '127.0.0.1' || h.startsWith('127.')) return true;
  if (h.startsWith('10.') || h.startsWith('192.168.') || h.startsWith('169.254.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (h === '::1' || h === '[::1]') return true;
  return false;
}

function validateTargetUrl(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  let url;
  try {
    url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }

  if (!['http:', 'https:'].includes(url.protocol)) return null;
  if (isPrivateHost(url.hostname)) return null;

  return url.href;
}

function resolveTargetUrl(body) {
  const { checkMode = 'website', targetUrl, websiteId } = body;

  if (checkMode === 'basic') {
    return { url: IP_API_URL, mode: 'basic', siteName: 'IP Lookup (ip-api.com)' };
  }

  if (websiteId) {
    const preset = PRESET_WEBSITES.find((w) => w.id === websiteId);
    if (preset) {
      return { url: preset.url, mode: 'website', siteName: preset.name, siteId: preset.id };
    }
  }

  const validated = validateTargetUrl(targetUrl);
  if (!validated) return null;

  let siteName = validated;
  try {
    siteName = new URL(validated).hostname;
  } catch { /* keep full url */ }

  return { url: validated, mode: 'website', siteName, siteId: 'custom' };
}

async function checkProxy(parsed, originalLine, target) {
  const start = Date.now();
  const proxyUrl = buildProxyUrl(parsed);

  try {
    const agent = getAgent(proxyUrl, parsed.protocol);

    if (target.mode === 'basic') {
      const { data } = await requestThroughProxy(target.url, agent, true);
      const elapsed = Date.now() - start;

      if (data.status === 'fail') {
        return {
          proxy: originalLine,
          status: 'dead',
          responseTime: elapsed,
          checkMode: 'basic',
          targetSite: target.siteName,
          error: data.message || 'Lookup failed',
        };
      }

      return attachIpFields({
        proxy: originalLine,
        status: 'live',
        responseTime: elapsed,
        checkMode: 'basic',
        targetSite: target.siteName,
        httpStatus: 200,
        siteResult: 'working',
        siteLabel: 'Working',
      }, mapIpData(data));
    }

    const [websiteSettled, ipSettled] = await Promise.allSettled([
      fetchWebsiteStatus(target.url, agent),
      fetchIpDetails(agent),
    ]);

    const elapsed = Date.now() - start;

    if (websiteSettled.status === 'rejected') {
      throw websiteSettled.reason;
    }

    const { statusCode, checkedUrl, fallback, body } = websiteSettled.value;
    const classified = classifyWebsiteStatus(statusCode, body);
    const ipInfo = ipSettled.status === 'fulfilled' ? ipSettled.value : null;

    return attachIpFields({
      proxy: originalLine,
      status: classified.status,
      responseTime: elapsed,
      checkMode: 'website',
      targetSite: target.siteName,
      targetUrl: checkedUrl || target.url,
      httpStatus: statusCode,
      siteResult: classified.siteResult,
      siteLabel: classified.label,
      error: classified.error,
      usedHttpFallback: fallback || undefined,
    }, classified.status === 'live' || classified.status === 'blocked' ? ipInfo : null);
  } catch (err) {
    return {
      proxy: originalLine,
      status: 'dead',
      responseTime: Date.now() - start,
      checkMode: target.mode,
      targetSite: target.siteName,
      targetUrl: target.url,
      siteResult: 'dead',
      siteLabel: 'Not Working',
      error: err.message || 'Connection failed',
    };
  }
}

async function runWithConcurrency(items, fn, limit) {
  const results = new Array(items.length);
  let idx = 0;

  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i], i);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function buildSummary(results) {
  const live = results.filter((r) => r.status === 'live').length;
  const blocked = results.filter((r) => r.status === 'blocked').length;
  const dead = results.filter((r) => r.status === 'dead').length;
  const working = live;
  const okResults = results.filter((r) => r.status === 'live' || r.status === 'blocked');
  const avgSpeed = okResults.length
    ? Math.round(okResults.reduce((s, r) => s + r.responseTime, 0) / okResults.length)
    : 0;

  return { total: results.length, live, blocked, dead, working, avgSpeed };
}

app.get('/api/websites', (_req, res) => {
  res.json({ websites: PRESET_WEBSITES });
});

app.post('/api/check', async (req, res) => {
  const { proxy, protocol = 'http' } = req.body;
  if (!proxy || typeof proxy !== 'string') {
    return res.status(400).json({ error: 'Proxy string required' });
  }

  const parsed = parseProxyLine(proxy, protocol);
  if (!parsed) {
    return res.status(400).json({ error: 'Invalid proxy format' });
  }

  const target = resolveTargetUrl(req.body);
  if (!target) {
    return res.status(400).json({ error: 'Valid target website URL required' });
  }

  const result = await checkProxy(parsed, proxy.trim(), target);
  res.json(result);
});

app.post('/api/check-bulk', async (req, res) => {
  const { proxies, protocol = 'http' } = req.body;
  if (!Array.isArray(proxies) || proxies.length === 0) {
    return res.status(400).json({ error: 'Proxies array required' });
  }
  if (proxies.length > MAX_BULK) {
    return res.status(400).json({ error: `Maximum ${MAX_BULK} proxies per request` });
  }

  const target = resolveTargetUrl(req.body);
  if (!target) {
    return res.status(400).json({ error: 'Valid target website URL required' });
  }

  const items = [];
  for (const line of proxies) {
    const trimmed = String(line).trim();
    if (!trimmed) continue;
    const parsed = parseProxyLine(trimmed, protocol);
    if (parsed) items.push({ parsed, original: trimmed });
  }

  const results = await runWithConcurrency(
    items,
    (item) => checkProxy(item.parsed, item.original, target),
    CONCURRENCY
  );

  res.json({
    results,
    target,
    summary: buildSummary(results),
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Proxy Checker running on http://localhost:${PORT}`);
  if (SITE_URL) console.log(`SEO canonical URL: ${SITE_URL}`);
  else console.log('Tip: Set SITE_URL=https://yourdomain.com for production SEO');
});
