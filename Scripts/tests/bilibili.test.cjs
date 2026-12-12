const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const source = fs.readFileSync(path.join(__dirname, '..', '..', 'Bilibili_remove_ads.sgmodule'), 'utf8');
const defaults = Object.fromEntries(source.match(/^#!arguments=(.+)$/m)[1].split(',').map(pair => pair.split(':')));
const grpc = 'https://grpc.biliapi.net/bilibili.';
const progress = grpc + 'app.viewunite.v1.View/ViewProgress';
const view = grpc + 'app.viewunite.v1.View/View';
const regex = pattern => new RegExp(pattern.replace(/^\(\?i\)/, ''), 'i');

function scripts(overrides = {}) {
  const values = { ...defaults, ...overrides };
  const config = source.replace(/\{\{\{(\w+)\}\}\}/g, (_, key) => {
    assert.ok(Object.hasOwn(values, key), key);
    return values[key];
  });
  const active = config.split('\n').filter(line => !line.startsWith('#') && line.includes(' = type=http-'));
  return (phase, url) => {
    const matches = active.filter(line => line.includes('type=http-' + phase + ',') &&
      regex(line.match(/pattern=([^,]+)/)[1]).test(url));
    assert.ok(matches.length <= 1, 'Conflicting scripts for ' + url);
    if (!matches.length) return undefined;
    return JSON.parse(matches[0].match(/argument="(.*)"$/)[1]);
  };
}

test('SponsorBlock and CDN optimization are enabled by default', () => {
  const lookup = scripts();
  assert.equal(lookup('request', progress).bsbHost, 'bsb.prts.cc');
  assert.equal(lookup('request', progress).bsbPolicy, 'DIRECT');
  assert.equal(lookup('response', progress).bsb, 'on');
  assert.equal(lookup('request', view).optimizeCdn, 'on');
  assert.equal(lookup('response', view).optimizeCdn, 'on');
  assert.equal(lookup('response', view).cdnHost, 'upos-sz-mirrorcos.bilivideo.com');
  assert.equal(lookup('request', view).purifyComment, true);
  assert.doesNotMatch(source, /^DOMAIN,bsbsb\.top,/m);
});

test('Turning off SponsorBlock disables both phases and leaves CDN optimization on', () => {
  const lookup = scripts({ sponsorBlock: '#' });
  assert.equal(lookup('request', progress), undefined);
  assert.equal(lookup('request', grpc + 'community.service.dm.v1.DM/DmSegMobile'), undefined);
  assert.equal(lookup('response', progress).bsb, '#');
  assert.equal(lookup('response', view).optimizeCdn, 'on');
});

test('SponsorBlock passes the configured host and policy to the request script', () => {
  const enabled = scripts({ sponsorBlockPolicy: '视频 代理', optimizeRequest: '#' });
  assert.equal(enabled('request', view), undefined);
  assert.equal(enabled('request', progress).bsbHost, 'bsb.prts.cc');
  assert.equal(enabled('request', progress).bsbPolicy, '视频 代理');
  assert.equal(enabled('response', progress).bsb, 'on');
  const custom = scripts({ sponsorBlockHost: 'segments.example.org' });
  assert.equal(custom('request', grpc + 'community.service.dm.v1.DM/DmSegMobile').bsbHost, 'segments.example.org');
});

test('CDN settings reach playback, feeds, dynamic pages and history without overlapping scripts', () => {
  const cdnHost = 'cdn.example.org';
  const enabled = scripts({ cdnHost });
  const disabled = scripts({ optimizeCdn: '#' });
  assert.equal(disabled('request', view).optimizeCdn, '#');
  assert.equal(disabled('response', view).optimizeCdn, '#');
  assert.equal(disabled('response', progress).bsb, 'on');
  assert.equal(disabled('request', progress).bsbHost, 'bsb.prts.cc');
  for (const args of [enabled('request', view), enabled('response', view),
    enabled('response', grpc + 'app.playerunite.v1.Player/PlayViewUnite'),
    enabled('response', grpc + 'app.dynamic.v2.Dynamic/DynAll')]) {
    assert.equal(args.optimizeCdn, 'on');
    assert.equal(args.cdnHost, cdnHost);
  }
  for (const url of ['https://app.bilibili.com/x/v2/feed/index?a=1',
    'https://app.bilibili.com/x/v2/feed/index/story?a=1', grpc + 'app.interface.v1.History/CursorV2',
    ...['AllPersonal', 'Video', 'VideoPersonal'].map(suffix => grpc + 'app.dynamic.v2.Dynamic/Dyn' + suffix)]) {
    assert.equal(disabled('response', url), undefined);
    assert.equal(enabled('response', url).cdnHost, cdnHost);
  }
  assert.equal(enabled('response', grpc + 'app.dynamic.v2.Dynamic/DynVideoExtra'), undefined);
  assert.equal(enabled('response', grpc + 'app.interface.v1.History/CursorV2/extra'), undefined);
});

test('Channel and iPad pages drop paid prompts and ad banners while retaining ordinary items', () => {
  const rules = [...source.matchAll(/^http-response-jq (\S+) '(.*)'$/gm)];
  const banner = { type: 'BANNER', module_data: { items: [{ url: 'bilibili://video/1' }, {}, null] } };
  const promo = { url: 'https://www.bilibili.com/blackboard/era/example.html' };
  const keep = [{ type: 'NORMAL' }, { type: 'BANNER' }, null, { type: 'TIP_OTHER' }];
  const body = { data: { modules: [{ type: 'TIP' }, ...keep, { type: 'TIP_V2' },
    { type: 'BANNER', module_data: { items: [promo, ...banner.module_data.items] } }] } };
  for (const endpoint of ['pgc/page/channel', 'ogv/page/v2/bangumi', 'ogv/page/v2/cinema']) {
    const matches = rules.filter(([, pattern]) => regex(pattern).test('https://api.bilibili.com/' + endpoint + '?a=1'));
    assert.equal(matches.length, 1);
    const inputs = [body, {}, { data: null }, { data: { modules: {} } }];
    const result = spawnSync('jq', ['-c', 'map(' + matches[0][2] + ')'], {
      input: JSON.stringify(inputs), encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [{ data: { modules: [...keep, banner] } }, ...inputs.slice(1)]);
  }
});
