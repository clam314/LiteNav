// 字符串记录: strings worth keeping for later (a decryption key, an extraction
// code), kept by the toolbox in this browser only. They are no part of the
// configuration, so neither 云同步 nor a backup carries them. Pure: the page
// reads and writes the storage, and passes the clock and new ids in.

export const NOTE_NAME_LIMIT = 80;
export const NOTE_VALUE_LIMIT = 20_000;
export const NOTES_LIMIT = 500;

/** What is stored, newest first; null when it cannot be read, so that nothing writes over it. */
export function readNotes(text) {
  if (!text) return [];
  let list;
  try { list = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(list)) return null;
  return list.filter((note) => note && typeof note.id === 'string' && typeof note.value === 'string' && note.value)
    .map((note) => ({ ...note, name: typeof note.name === 'string' ? note.name : '' }));
}

// The value stays exactly as typed: a space at either end may be part of a key.
function checked({ name = '', value = '' }) {
  if (!value.trim()) throw new Error('请填写要记录的内容');
  if (value.length > NOTE_VALUE_LIMIT) throw new Error('内容太长，最多 ' + NOTE_VALUE_LIMIT.toLocaleString('zh-CN') + ' 个字符');
  return { name: name.trim().slice(0, NOTE_NAME_LIMIT), value };
}

export function addNote(notes, fields, { id, now }) {
  const note = checked(fields);
  if (notes.some((item) => item.value === note.value && item.name === note.name)) throw new Error('已经记录过一样的内容了');
  if (notes.length >= NOTES_LIMIT) throw new Error('最多记录 ' + NOTES_LIMIT + ' 条，请先删除不用的');
  return [{ id, ...note, createdAt: now }, ...notes];
}

export function editNote(notes, id, fields, { now }) {
  const note = checked(fields);
  if (!notes.some((item) => item.id === id)) throw new Error('这条记录已经在别的页面删除了');
  return notes.map((item) => (item.id === id ? { ...item, ...note, editedAt: now } : item));
}

/** Notes holding every word of the search, in the name or the content. */
export function findNotes(notes, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return notes.filter((note) => {
    const text = (note.name + '\n' + note.value).toLowerCase();
    return words.every((word) => text.includes(word));
  });
}
