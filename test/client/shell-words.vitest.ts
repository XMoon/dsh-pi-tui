import assert from 'node:assert/strict'
import { test } from 'vitest'
import { parseShellWords } from '../../src/client/shell/words.ts'

test('plain commands split on whitespace', () => {
  assert.deepEqual(parseShellWords('vi'), ['vi'])
  assert.deepEqual(parseShellWords('code --wait'), ['code', '--wait'])
  assert.deepEqual(parseShellWords('  vim\t-f\n'), ['vim', '-f'])
  assert.deepEqual(parseShellWords('editor ""'), ['editor', ''])
})

test('quoted arguments with spaces stay one word', () => {
  assert.deepEqual(parseShellWords('"/Applications/Visual Studio Code.app/Contents/MacOS/Code" --wait'), [
    '/Applications/Visual Studio Code.app/Contents/MacOS/Code',
    '--wait',
  ])
  assert.deepEqual(parseShellWords("'my editor' -f"), ['my editor', '-f'])
  assert.deepEqual(parseShellWords('editor "file with spaces.md"'), ['editor', 'file with spaces.md'])
})

test('single quotes are fully literal; double quotes honor backslash escapes', () => {
  assert.deepEqual(parseShellWords("echo 'a\\b'"), ['echo', 'a\\b'])
  assert.deepEqual(parseShellWords('echo "a\\"b"'), ['echo', 'a"b'])
  assert.deepEqual(parseShellWords('echo "a\\\\b"'), ['echo', 'a\\b'])
  // A backslash before a non-special char inside double quotes stays.
  assert.deepEqual(parseShellWords('echo "a\\nb"'), ['echo', 'a\\nb'])
})

test('backslash escapes outside quotes drop the backslash; trailing one is kept', () => {
  assert.deepEqual(parseShellWords('echo a\\ b'), ['echo', 'a b'])
  assert.deepEqual(parseShellWords('echo foo\\'), ['echo', 'foo\\'])
})

test('an unfinished word remains literal and an empty command has no executable', () => {
  assert.deepEqual(parseShellWords("editor 'oops"), ['editor', 'oops'])
  assert.deepEqual(parseShellWords(''), [])
})
