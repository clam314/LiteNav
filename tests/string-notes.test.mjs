import test from 'node:test';
import assert from 'node:assert/strict';
import { readNotes, addNote, editNote, findNotes, NOTES_LIMIT, NOTE_VALUE_LIMIT } from '../public/string-notes.js';
import { TOOLS, resolveTool, toolsMarkup } from '../public/tools.js';

const add = (notes, name, value, now = 1) => addNote(notes, { name, value }, { id: 'n' + notes.length, now });

test('a note keeps its content exactly, newest first', () => {
  let notes = add([], ' 压缩包密码 ', '  p@ss word\n第二行 ');
  notes = add(notes, '', 'ab12', 2);
  assert.deepEqual(notes, [
    { id: 'n1', name: '', value: 'ab12', createdAt: 2 },
    { id: 'n0', name: '压缩包密码', value: '  p@ss word\n第二行 ', createdAt: 1 },
  ]);
  assert.deepEqual(readNotes(JSON.stringify(notes)), notes);
});

test('empty, repeated, oversized and too many notes are refused', () => {
  const notes = add([], '提取码', 'ab12');
  assert.throws(() => add(notes, '空', ' \n '), /请填写/);
  assert.throws(() => add(notes, '提取码 ', 'ab12'), /已经记录过/);
  assert.equal(add(notes, '另一个', 'ab12').length, 2, 'the same value may serve two purposes');
  assert.throws(() => add(notes, '', 'x'.repeat(NOTE_VALUE_LIMIT + 1)), /内容太长/);
  const full = Array.from({ length: NOTES_LIMIT }, (_, index) => ({ id: String(index), name: '', value: 'v' + index }));
  assert.throws(() => add(full, '', 'new'), /最多记录/);
});

test('editing changes one note and keeps its place', () => {
  const notes = add(add([], 'a', '1'), 'b', '2');
  const next = editNote(notes, 'n0', { name: 'A', value: '1!' }, { now: 9 });
  assert.deepEqual(next, [notes[0], { id: 'n0', name: 'A', value: '1!', createdAt: 1, editedAt: 9 }]);
  assert.throws(() => editNote(notes, 'n0', { name: 'A', value: '' }, { now: 9 }), /请填写/);
  assert.throws(() => editNote(notes, 'gone', { name: '', value: 'x' }, { now: 9 }), /已经在别的页面删除/);
});

test('search looks for every word in the name and the content', () => {
  const notes = add(add([], 'NAS 备份', 'Key-123'), '网盘提取码', 'ab12');
  assert.deepEqual(findNotes(notes, 'nas key').map((note) => note.id), ['n0']);
  assert.deepEqual(findNotes(notes, ' 12 ').map((note) => note.id), ['n1', 'n0']);
  assert.equal(findNotes(notes, '').length, 2);
});

test('storage that cannot be read is told apart from an empty one, so it is not written over', () => {
  assert.deepEqual(readNotes(null), []);
  assert.equal(readNotes('[{"id":'), null);
  assert.equal(readNotes('{"id":"x"}'), null);
  assert.deepEqual(readNotes('[null,{"id":"a"},{"id":"b","value":"x"}]'), [{ id: 'b', value: 'x', name: '' }]);
});

test('字符串记录 is a tool in 实用工具', () => {
  assert.ok(TOOLS.some((tool) => tool.id === 'strings' && tool.group === 'util'));
  assert.equal(resolveTool('strings'), 'strings');
  const html = toolsMarkup('strings');
  assert.match(html, /data-note-form=""/);
  assert.match(html, /data-note-list/);
  assert.match(html, /<textarea[^>]*spellcheck="false"/);
});
