import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { crc32 as zlibCrc32 } from 'node:zlib';
import {
  DECODE_FORMATS, ENCODE_FORMATS, autoDecode, convertRadix, decodeJwt, decodeText, describeUnknown, encodeText, findLinks, hashText,
} from '../public/codec-tools.js';
import { ToolError } from '../public/tools-core.js';
import { TOOLS, resolveTool, toolsMarkup } from '../public/tools.js';

const b64 = (text) => Buffer.from(text).toString('base64');
const LINK = 'https://pan.example.com/s/1AbCdEf?pwd=ab12';
const labels = (text) => autoDecode(text).steps.map((step) => step.label);

test('every encoding decodes back to the original', () => {
  const text = 'Hi, 你好 👋 <a&b>';
  for (const [format] of ENCODE_FORMATS) {
    const from = format === 'base64url' ? 'base64' : format;
    const source = format === 'morse' ? 'SOS 你好' : text;
    assert.deepEqual(decodeText(encodeText(source, format), from), { text: source, invalid: false }, format);
  }
  assert.ok(DECODE_FORMATS.some(([key]) => key === 'auto'));
});

test('encodings match known values', () => {
  assert.equal(encodeText('你好', 'base64'), '5L2g5aW9');
  assert.equal(encodeText('foobar', 'base32'), 'MZXW6YTBOI======');
  assert.equal(encodeText('Hello World!', 'base58'), '2NEpo7TZRRrLZSi2U');
  assert.equal(encodeText('SOS', 'morse'), '... --- ...');
  assert.equal(encodeText('http://a.com/b', 'thunder'), 'thunder://' + b64('AAhttp://a.com/bZZ'));
  assert.equal(encodeText('你a', 'unicode'), '\\u4f60a');
  // Both ways of writing A–F as 核心价值观.
  assert.equal(decodeText('平等法治平等友善自由', 'values').text, 'WZ');
  assert.equal(decodeText('平等法治平等诚信富强', 'values').text, 'WZ');
});

test('a chosen format says when the input is not in it, or not in that charset', () => {
  assert.throws(() => decodeText('你好', 'base64'), ToolError);
  assert.throws(() => decodeText('abc', 'hex'), /不是有效的十六进制/);
  assert.throws(() => decodeText('富强abcd', 'values'), ToolError);
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]).toString('base64');
  assert.equal(decodeText(gbk, 'base64').invalid, true);
  assert.equal(decodeText(gbk, 'base64', 'gbk').text, '中文');
});

test('automatic decoding recognizes each format', () => {
  for (const format of ['base64', 'base64url', 'base32', 'base58', 'hex', 'binary', 'decimal', 'values', 'thunder', 'rot13', 'reverse']) {
    assert.equal(autoDecode(encodeText(LINK, format)).text, LINK, format);
  }
  assert.equal(autoDecode(encodeText('你好，世界', 'unicode')).text, '你好，世界');
  assert.equal(autoDecode(encodeText('你好，世界', 'html')).text, '你好，世界');
  assert.equal(autoDecode('\\xe4\\xbd\\xa0\\xe5\\xa5\\xbd').text, '你好');
  assert.equal(autoDecode('... --- ...').text, 'SOS');
  assert.equal(autoDecode('data:text/plain;base64,' + b64('你好')).text, '你好');
  assert.equal(autoDecode('flashget://' + b64('[FLASHGET]' + LINK + '[FLASHGET]')).text, LINK);
  assert.equal(autoDecode('qqdl://' + b64(LINK)).text, LINK);
  assert.equal(autoDecode(b64(LINK).replace(/=+$/, '')).text, LINK);
});

test('automatic decoding opens nested layers and encoded parts of a message', () => {
  assert.deepEqual(labels(b64(b64(encodeText(LINK, 'hex')))), ['Base64', 'Base64', '十六进制']);
  const message = autoDecode('链接：' + b64(LINK) + ' 提取码：ab12');
  assert.equal(message.text, '链接：' + LINK + ' 提取码：ab12');
  assert.deepEqual(message.links, [LINK]);
  assert.equal(autoDecode('下载 ' + encodeText(LINK, 'thunder') + ' 速度').text, '下载 ' + LINK + ' 速度');
  const body = b64(LINK);
  assert.equal(autoDecode(body.slice(0, 13) + '删掉汉字' + body.slice(13)).text, LINK);
});

test('encoded parts are found however the message around them is written', () => {
  const thunder = encodeText(LINK, 'thunder');
  const other = 'https://b.example.com/second';
  for (const [source, expected] of [
    ['链接:' + b64(LINK) + ' 提取码:ab12', '链接:' + LINK + ' 提取码:ab12'],
    ['看 ' + b64(LINK) + '. 谢谢', '看 ' + LINK + '. 谢谢'],
    [thunder + ' 提取码 ab12', LINK + ' 提取码 ab12'],
    [thunder + '\n' + encodeText(other, 'thunder'), LINK + '\n' + other],
    [thunder.replace(/=/g, '%3D'), LINK],
    [b64(LINK) + '\n' + b64(other), LINK + '\n' + other],
    [b64('https://a.example.com/abc12') + '\n' + b64('https://b.example.com/abc12'), 'https://a.example.com/abc12\nhttps://b.example.com/abc12'],
  ]) assert.equal(autoDecode(source).text, expected, source);
  // One value wrapped at a fixed width stays one value.
  const long = 'hello world, this is a long text. '.repeat(8).trim();
  const wrapped = b64(long).replace(/.{76}/g, '$&\n');
  assert.equal(autoDecode(wrapped).text, long);
  assert.equal(decodeText(wrapped, 'base64').text, long);
  assert.equal(decodeText(b64('a') + '\n' + b64('b'), 'base64').text, 'a\nb');
});

test('Morse keeps words apart and refuses signs it does not have', () => {
  assert.equal(decodeText(encodeText('A B', 'morse'), 'morse').text, 'A B');
  assert.equal(decodeText('.../---/...', 'morse').text, 'SOS');
  assert.throws(() => encodeText('50%', 'morse'), /「%」/);
});

test('ordinary text is left alone', () => {
  for (const text of [
    '你好，今晚八点开会', 'password', 'HelloWorld', 'internationalization', 'README', '13812345678', '2026-03-09 12:00:00', '20260309120000', '1773028800123',
    '---', '......', '- - -', 'https://github.com/clam314/LiteNav', 'const toolsMarkup = getElementById', '10 20 30 40', '192.168.1.10',
    'd41d8cd98f00b204e9800998ecf8427e', '富强民主文明和谐', '550e8400-e29b-41d4-a716-446655440000', 'a & b < c', '50% off', '',
    '自由平等公正法治', '富强、民主、文明、和谐', '72 85 90 100 88', '65 70 80 90', '4567 3456 7234 5678', 'BEETMISTER', 'Cloudily', 'Deadlily',
  ]) assert.deepEqual(autoDecode(text).steps, [], text);
  assert.match(describeUnknown('d41d8cd98f00b204e9800998ecf8427e'), /MD5/);
  assert.equal(describeUnknown('你好'), '');
});

test('links end at Chinese text and keep their percent-escapes', () => {
  assert.deepEqual(findLinks('看 https://a.com/x?y=1，或者https://b.com/z。再见'), ['https://a.com/x?y=1', 'https://b.com/z']);
  assert.deepEqual(findLinks('javascript:alert(1)'), []);
  assert.deepEqual(findLinks('[x](https://a.com/b) (https://c.com/d), https://w.org/a_(b)'), ['https://a.com/b', 'https://c.com/d', 'https://w.org/a_(b)']);
  const hash = 'a'.repeat(40);
  assert.deepEqual(findLinks(hash), ['magnet:?xt=urn:btih:' + hash]);
  const escaped = 'https://a.com/%E8%BD%BB%20x';
  const result = autoDecode(b64(escaped));
  assert.equal(result.text, 'https://a.com/轻 x');
  assert.deepEqual(result.links, [escaped]);
  assert.deepEqual(autoDecode('https%3A%2F%2Fa.com%2Fb').links, ['https://a.com/b']);
});

test('JWTs are read with their times and state', () => {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const make = (payload) => part({ alg: 'HS256', typ: 'JWT' }) + '.' + part(payload) + '.c2ln';
  const jwt = decodeJwt('Bearer ' + make({ name: '轻航', iat: 1000, exp: 2000 }), 1_500_000);
  assert.equal(jwt.algorithm, 'HS256');
  assert.equal(jwt.state, 'valid');
  assert.match(jwt.text, /"name": "轻航"/);
  assert.deepEqual(jwt.times.map(({ key, ms }) => [key, ms]), [['iat', 1_000_000], ['exp', 2_000_000]]);
  assert.equal(decodeJwt(make({ exp: 2000 }), 2_000_000).state, 'expired');
  assert.equal(decodeJwt(make({ nbf: 3000, exp: 4000 }), 2_000_000).state, 'pending');
  assert.equal(decodeJwt(make({})).state, 'endless');
  assert.equal(decodeJwt('"' + make({}).replace(/.{20}/, '$&\n') + '",').state, 'endless');
  assert.throws(() => decodeJwt('a.b.c'), ToolError);
  assert.match(describeUnknown(make({})), /JWT/);
});

test('hashes agree with Node at every padding boundary', () => {
  for (const length of [0, 1, 55, 56, 63, 64, 65, 111, 112, 119, 127, 128, 129, 1000, 70_000]) {
    const text = 'a轻'.repeat(length).slice(0, length);
    const { rows } = hashText(text);
    const expected = ['md5', 'sha1', 'sha256', 'sha512'].map((name) => createHash(name).update(text).digest('hex'));
    if (zlibCrc32) expected.push(zlibCrc32(text).toString(16).padStart(8, '0'));
    assert.deepEqual(rows.slice(0, expected.length).map(([, value]) => value), expected, 'length ' + length);
  }
  assert.equal(hashText('123456789').rows[4][1], 'cbf43926');
});

test('an expected hash is compared whatever its case', () => {
  const sha = createHash('sha256').update('x').digest('hex');
  assert.equal(hashText('x', { expected: ' ' + sha.toUpperCase() + ' ' }).match, 'SHA-256');
  assert.equal(hashText('y', { expected: sha }).match, null);
  assert.equal(hashText('x').compared, false);
  assert.equal(hashText('x', { uppercase: true }).rows[2][1], sha.toUpperCase());
});

test('whole numbers convert between bases without losing digits', () => {
  const values = (input, from) => Object.fromEntries(convertRadix(input, from).rows);
  assert.deepEqual(values('255'), { 十进制: '255', 十六进制: 'ff', 二进制: '11111111', 八进制: '377', 三十六进制: '73' });
  assert.equal(values('0xFF').十进制, '255');
  assert.equal(values('0b1010').十进制, '10');
  assert.equal(values('0b1', '16').十进制, '177');
  assert.equal(values('ff').十进制, '255');
  assert.equal(values('１２').十进制, '12');
  assert.equal(values('-1,000').十六进制, '-3e8');
  assert.equal(values('18446744073709551615').十六进制, 'f'.repeat(16));
  assert.throws(() => convertRadix('12', '2'), /二进制/);
  assert.throws(() => convertRadix('1.5'), ToolError);
  assert.throws(() => convertRadix('-'), ToolError);
});

test('the new tools are in the toolbox', () => {
  for (const id of ['codec', 'jwt', 'hash', 'radix']) {
    assert.ok(TOOLS.some((tool) => tool.id === id));
    assert.equal(resolveTool(id), id);
    assert.match(toolsMarkup(id), new RegExp('data-tool="' + id + '"[\\s\\S]*data-input'));
  }
});
