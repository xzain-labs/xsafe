import http from 'node:http';

// What can a page script actually do to navigate the top frame, and which of
// those can a shim intercept?
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><title>nav probe</title><body>probe</body>');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const { default: puppeteer } = await import('puppeteer-core');
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const page = await browser.newPage();
await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });

const report = await page.evaluate(() => {
  const out = {};
  const desc = (obj, key) => {
    const d = Object.getOwnPropertyDescriptor(obj, key);
    return d ? { configurable: d.configurable, hasSet: Boolean(d.set), hasGet: Boolean(d.get) } : null;
  };
  out.instanceHref = desc(location, 'href');
  out.instanceAssign = desc(location, 'assign');
  try {
    Object.defineProperty(location, 'href', { configurable: true, get: () => 'x', set: () => { window.__instPatched = true; } });
    out.instanceHrefPatched = true;
  } catch (error) {
    out.instanceHrefPatched = String(error).slice(0, 60);
  }
  out.locationProtoHref = desc(Location.prototype, 'href');
  out.locationProtoAssign = desc(Location.prototype, 'assign');
  out.locationProtoReplace = desc(Location.prototype, 'replace');
  out.windowLocation = desc(window, 'location');
  out.documentLocation = desc(Document.prototype, 'location');

  // Can the prototype setter be replaced?
  try {
    const original = Object.getOwnPropertyDescriptor(Location.prototype, 'href');
    Object.defineProperty(Location.prototype, 'href', {
      configurable: true,
      get: original.get,
      set: function () {
        window.__hrefPatched = true;
      },
    });
    out.hrefPatched = true;
  } catch (error) {
    out.hrefPatched = String(error).slice(0, 80);
  }
  try {
    Location.prototype.assign = function () {
      window.__assignPatched = true;
    };
    location.assign('#probe');
    out.assignPatched = Boolean(window.__assignPatched);
  } catch (error) {
    out.assignPatched = String(error).slice(0, 80);
  }
  // Does an assignment to window.location itself reach the prototype setter?
  try {
    window.location = '#hash-only';
    out.windowLocationAssignment = 'accepted';
  } catch (error) {
    out.windowLocationAssignment = String(error).slice(0, 80);
  }
  return out;
});
console.log(JSON.stringify(report, null, 1));
await browser.close();
server.close();
