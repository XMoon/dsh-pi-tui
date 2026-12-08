import assert from 'node:assert/strict'
import { test } from 'vitest'
import { convertAnsiToHtml } from '../../scripts/tmux/ansi2html.mjs'

test('SGR foreground and background colors render as real CSS', () => {
  for (const [sgr, property, color] of [
    ['31', 'color', '#CD0000'],
    ['47', 'background-color', '#E5E5E5'],
    ['92', 'color', '#00FF00'],
    ['97', 'color', '#FFFFFF'],
    ['100', 'background-color', '#7F7F7F'],
    ['107', 'background-color', '#FFFFFF'],
    ['38;2;1;2;3', 'color', 'rgb(1,2,3)'],
  ]) {
    assert.equal(convertAnsiToHtml('\x1b[' + sgr + 'mtext'),
      '<span style="' + property + ':' + color + '">text</span>')
  }
})

test('indexed colors render the ANSI palette, xterm cube and grey ramp', () => {
  for (const [index, color] of [
    [0, '#000000'], [15, '#FFFFFF'], [16, 'rgb(0,0,0)'],
    [87, 'rgb(95,255,255)'], [231, 'rgb(255,255,255)'],
    [232, 'rgb(8,8,8)'], [255, 'rgb(238,238,238)'],
  ]) {
    assert.equal(convertAnsiToHtml('\x1b[38;5;' + index + 'mtext'),
      '<span style="color:' + color + '">text</span>')
  }
})

test('SGR 22 clears both bold and dim in the rendered text', () => {
  const html = convertAnsiToHtml('\x1b[1;2mstyled\x1b[22mplain')
  assert.match(html, /<span style="[^"]*font-weight:bold[^"]*opacity:[^"]*">styled<\/span>plain$/)
})

test('underline and strike render as one combined decoration', () => {
  assert.equal(convertAnsiToHtml('\x1b[4;9mtext'),
    '<span style="text-decoration:underline line-through">text</span>')
})

test('background survives wrapped rows without empty spans at blank lines or EOF', () => {
  const html = convertAnsiToHtml('\x1b[48;2;44;44;47mrow\n\n  continuation\n')
  assert.equal(html,
    '<span style="background-color:rgb(44,44,47)">row</span>\n\n' +
    '<span style="background-color:rgb(44,44,47)">  continuation</span>\n')
})
