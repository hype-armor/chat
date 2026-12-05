import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MessageText } from './MessageText'

const render = (text: string) => renderToStaticMarkup(createElement(MessageText, { text }))

describe('MessageText', () => {
  it('renders the supported Markdown formatting', () => {
    const html = render('**bold** and *italic* and ~~old~~ with `code`\n\n> A quote\n\n- first\n- second\n\n```\nconst answer = 42\n```')

    expect(html).toContain('<strong>bold</strong>')
    expect(html).toContain('<em>italic</em>')
    expect(html).toContain('<del>old</del>')
    expect(html).toContain('<code>code</code>')
    expect(html).toContain('<blockquote><span class="message-paragraph">A quote</span></blockquote>')
    expect(html).toContain('<ul><li>first</li><li>second</li></ul>')
    expect(html).toContain('<pre><code>const answer = 42</code></pre>')
  })

  it('preserves each line break from a sent message', () => {
    expect(render('first line\nsecond line')).toContain('<div class="text message-text">first line<br/>second line</div>')
    expect(render('first line\n\n\nsecond line')).toContain('<div class="text message-text">first line<br/><br/><br/>second line</div>')
  })

  it('uses safe explicit links, preserves formatting in labels, and leaves unsafe links as text', () => {
    const html = render('[**safe** link](https://example.test/path) [unsafe](javascript:alert(1)) [secret](https://user:pass@example.test)')

    expect(html).toContain('<a href="https://example.test/path"')
    expect(html).toContain('<strong>safe</strong> link</a>')
    expect(html).toContain('[unsafe](javascript:alert(1))')
    expect(html).toContain('[secret](https://user:pass@example.test)')
    expect(html).not.toContain('href="javascript:')
    expect(html).not.toContain('href="https://user:pass@example.test"')
  })

  it('renders safe reference links and GFM web autolinks', () => {
    const html = render('www.example.test\n\n[Safe][reference]\n\n[reference]: https://example.test')

    expect(html).toContain('<a href="http://www.example.test"')
    expect(html).toContain('<a href="https://example.test"')
    expect(html).toContain('>Safe</a>')
    expect(html).not.toContain('[reference]:')
  })

  it('renders headings, aligned tables, and disabled task items', () => {
    const html = render('# Heading\n\n| Left | Right |\n| :--- | ---: |\n| **bold** | value |\n\n- [x] Done\n- [ ] Open')
    expect(html).toContain('<h1>Heading</h1>')
    expect(html).toContain('<th style="text-align:left">Left</th>')
    expect(html).toContain('<td style="text-align:left"><strong>bold</strong></td>')
    expect(html).toContain('type="checkbox" disabled="" readOnly="" checked=""')
    expect(html).toContain('type="checkbox" disabled="" readOnly=""')
  })

  it('keeps the same task checkboxes when a blank line separates the tasks', () => {
    const tight = render('- [x] **Pack lunch**\n- [ ] Fill bottle')
    expect(tight).toContain('<input type="checkbox" disabled="" readOnly="" checked=""/><strong>Pack lunch</strong>')
    expect(tight).toContain('<input type="checkbox" disabled="" readOnly=""/>Fill bottle')
    // One blank line makes the list loose: each label keeps its own paragraph.
    const loose = render('- [x] **Pack lunch**\n\n- [ ] Fill bottle')
    expect(loose).toContain('<li><span class="message-paragraph"><input type="checkbox" disabled="" readOnly="" checked=""/><strong>Pack lunch</strong></span></li>')
    expect(loose).toContain('<li><span class="message-paragraph"><input type="checkbox" disabled="" readOnly=""/>Fill bottle</span></li>')
    expect(loose.match(/type="checkbox" disabled="" readOnly="" checked=""/g)).toHaveLength(1)
    expect(loose.match(/type="checkbox" disabled="" readOnly=""(?! checked)/g)).toHaveLength(1)
    expect(loose).not.toContain('[x]')
    expect(loose).not.toContain('[ ]')
  })

  it('keeps task checkboxes inside a quote and leaves an ordinary loose list alone', () => {
    const quoted = render('> - [x] Quoted\n>\n> - [ ] Open')
    expect(quoted).toContain('<blockquote><ul><li><span class="message-paragraph"><input type="checkbox" disabled="" readOnly="" checked=""/>Quoted</span></li>')
    expect(quoted).toContain('<li><span class="message-paragraph"><input type="checkbox" disabled="" readOnly=""/>Open</span></li>')
    const loose = render('- first\n\n- second')
    expect(loose).toContain('<ul><li><span class="message-paragraph">first</span></li>')
    expect(loose).not.toContain('type="checkbox"')
  })

  it('keeps checkboxes for ordered, nested, and loose task labels', () => {
    const ordered = render('1. [x] Packed\n\n2. [ ] Open')
    expect(ordered).toContain('<ol start="1"><li><span class="message-paragraph"><input type="checkbox" disabled="" readOnly="" checked=""/>Packed</span></li>')
    expect(ordered).toContain('<li><span class="message-paragraph"><input type="checkbox" disabled="" readOnly=""/>Open</span></li>')
    const nested = render('- [x] Trip\n\n  - [ ] Bottle')
    expect(nested).toContain('<input type="checkbox" disabled="" readOnly="" checked=""/>Trip')
    expect(nested).toContain('<li><input type="checkbox" disabled="" readOnly=""/>Bottle</li>')
    expect(nested).not.toContain('[ ]')
  })

  it('keeps a task checkbox beside a link in the task label', () => {
    const html = render('- [x] [Safe](https://example.test) label\n\n- [ ] Plain')
    expect(html).toContain('<input type="checkbox" disabled="" readOnly="" checked=""/><span class="message-link"><a href="https://example.test"')
    expect(html).toContain('>Safe</a></span> label</span></li>')
    expect(html).toContain('<li><span class="message-paragraph"><input type="checkbox" disabled="" readOnly=""/>Plain</span></li>')
  })

  it('does not activate unsafe reference links', () => {
    const html = render('[bad][x]\n\n[x]: javascript:alert(1)')
    expect(html).not.toContain('<a ')
    expect(html).toContain('[bad][x]')
  })

  it('shows raw HTML and images as text without creating untrusted elements', () => {
    const html = render('<img src=x onerror=alert(1)> and ![remote](https://example.test/image.png)')

    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain('![remote](https://example.test/image.png)')
    expect(html).not.toContain('<img')
  })
})
