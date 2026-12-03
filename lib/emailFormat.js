// Customer emails (templates, chat replies, blasts): plain text written by
// staff → one branded, email-safe HTML layout (tables + inline styles only, so
// Gmail/Outlook/Apple Mail all draw it the same; PNG logo, never SVG).
//
// Text syntax (all of it optional, plain text still works):
//   blank line            new paragraph
//   **bold**              bold; a paragraph whose first line is all bold
//                         starts with that line as a small heading
//   Label: value          two or more such lines in one paragraph become a
//                         details box (e.g. "Reference ID: #123")
//   [Label](https://…)    a link; alone in its paragraph it is a button
//   https://…             clickable
//   > text                lines starting with "> " are a quote box (chat replies)
// Everything is HTML-escaped first, so nothing in a template, a customer's
// name or a chat message can add markup.

const FONT = "-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif"
const C = {
  primary: '#187adc', primaryDark: '#115fa8', accent: '#ffb73a', text: '#1a2e4a', body: '#334155',
  muted: '#6b85a3', faint: '#94a3b8', line: '#eef2f7', soft: '#f7faff', softLine: '#d0e4f7', page: '#f1f5f9',
}

const STORE_URL = 'https://store.mediko.ph'
const SOCIAL = [
  ['Facebook', 'https://www.facebook.com/medikoph/'],
  ['Instagram', 'https://www.instagram.com/mediko.ph/'],
  ['TikTok', 'https://www.tiktok.com/@mediko.ph'],
  ['YouTube', 'https://www.youtube.com/@medikoph'],
]

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// https URL inside already-escaped text: escaped quotes/brackets end it, so
// nothing can break out of the href.
const URL_PART = '(?:(?!&quot;|&lt;|&gt;)[^\\s<>"()\\[\\]])+'
const URL_RE = new RegExp(`https://${URL_PART}?(?=&quot;|&lt;|&gt;|[.,!?;:)]*(?:\\s|$))`, 'g')
// [Label](https://…) in escaped text.
const MD_LINK_RE = new RegExp(`\\[([^\\]\\n]{1,80})\\]\\((https://${URL_PART})\\)`, 'g')
const BUTTON_RE = new RegExp(`^\\[([^\\]\\n]{1,60})\\]\\((https://${URL_PART})\\)$`)
const DETAIL_RE = /^([A-Z][A-Za-z0-9 /.'-]{0,24}):[ \t]+(\S.*)$/

const linkStyle = `color:${C.primary};text-decoration:underline;`
const a = (href, label) => `<a href="${href}" style="${linkStyle}">${label}</a>`

/** Escaped line → inline HTML: [label](url) links, bare https links, **bold**. */
function inline(escaped) {
  const saved = []
  const keep = (html) => `\u0000${saved.push(html) - 1}\u0000`
  let s = escaped.replace(MD_LINK_RE, (_, label, url) => keep(a(url, label)))
  s = s.replace(URL_RE, (u) => keep(a(u, u)))
  s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => saved[i])
}

const P = `margin:0 0 16px 0;font:400 15px/1.65 ${FONT};color:${C.body};`

function button(label, href) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 20px 0;"><tr>
<td style="background:${C.primary};border-radius:10px;"><a href="${href}" style="display:inline-block;padding:13px 22px;font:600 15px/1 ${FONT};color:#ffffff;text-decoration:none;border-radius:10px;">${label}</a></td>
</tr></table>`
}

function details(lines) {
  const rows = lines.map((l) => {
    const [, k, v] = DETAIL_RE.exec(l)
    return `<tr><td style="padding:6px 16px 6px 0;font:600 13px/1.45 ${FONT};color:${C.muted};white-space:nowrap;vertical-align:top;">${k}</td>
<td style="padding:6px 0;font:500 14px/1.45 ${FONT};color:${C.text};word-break:break-word;">${inline(v)}</td></tr>`
  }).join('')
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px 0;background:${C.soft};border:1px solid ${C.softLine};border-radius:10px;">
<tr><td style="padding:10px 16px;"><table role="presentation" cellpadding="0" cellspacing="0">${rows}</table></td></tr></table>`
}

function quote(lines) {
  const inner = lines.map((l) => l.replace(/^&gt; ?/, '')).join('\n').split(/\n\s*\n/)
    .map((q) => q.split('\n').map((l) => inline(l.trim())).filter(Boolean).join('<br>')).filter(Boolean)
    .map((q) => `<p style="margin:0 0 10px 0;font:400 15px/1.6 ${FONT};color:${C.text};">${q}</p>`).join('')
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px 0;"><tr>
<td style="background:${C.soft};border-left:4px solid ${C.primary};border-radius:8px;padding:14px 16px 4px;">${inner}</td></tr></table>`
}

/** One paragraph of escaped text → HTML. */
function paragraph(p) {
  const raw = p.split('\n').map((l) => l.trim())
  if (raw.some(Boolean) && raw.every((l) => /^&gt;( |$)/.test(l))) return quote(raw)
  const lines = raw.filter(Boolean)
  if (!lines.length) return ''
  const btn = lines.length === 1 && BUTTON_RE.exec(lines[0])
  if (btn) return button(btn[1], btn[2])
  if (lines.length >= 2 && lines.every((l) => DETAIL_RE.test(l))) return details(lines)
  const head = /^\*\*([^*]+)\*\*$/.exec(lines[0])
  if (head && lines.length > 1) {
    return `<p style="margin:0 0 4px 0;font:700 15px/1.5 ${FONT};color:${C.text};">${head[1]}</p>` +
      `<p style="${P}">${lines.slice(1).map(inline).join('<br>')}</p>`
  }
  return `<p style="${P}">${lines.map(inline).join('<br>')}</p>`
}

/** Message body only (no layout): paragraphs, headings, details, buttons, links. */
function bodyHtml(text) {
  return escapeHtml(String(text ?? '').trim().replace(/\r\n?/g, '\n'))
    .split(/\n{2,}/)
    .map(paragraph)
    .join('')
}

/** Plain-text version of the same syntax, for the text/plain part. */
function plainText(text) {
  return String(text ?? '')
    .replace(/\[([^\]\n]{1,80})\]\((https:\/\/[^\s)]+)\)/g, '$1: $2')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Inbox preview line: the first real sentence, without the greeting. */
function preheaderFrom(text) {
  const paras = plainText(text).split(/\n{2,}/).map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean)
  const first = paras.find((p) => !/^(hello|hi|dear|good (morning|afternoon|evening))\b/i.test(p)) || ''
  return first.length > 110 ? `${first.slice(0, 107).trimEnd()}…` : first
}

function logoUrl() {
  const base = (process.env.PUBLIC_BASE_URL || 'https://mediko-gateway.quailshack.com').replace(/\/+$/, '')
  return `${base}/admin-dashboard/mediko-logo-email.png`
}

/**
 * Wraps body HTML in the customer layout.
 * @param {string} inner  HTML from bodyHtml()
 * @param {object} o { title, preheader, unsubscribeUrl?, reason? (why they got it), logo? }
 */
function layout(inner, { title = 'Mediko.ph', preheader = '', unsubscribeUrl, reason, logo = logoUrl() } = {}) {
  const sep = `<span style="color:${C.faint};">&nbsp;·&nbsp;</span>`
  const footLink = (href, label) => `<a href="${escapeHtml(href)}" style="color:${C.muted};text-decoration:none;">${escapeHtml(label)}</a>`
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:${C.page};-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(preheader)}&nbsp;&#8204;&nbsp;&#8204;&nbsp;&#8204;&nbsp;&#8204;&nbsp;&#8204;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page};"><tr><td align="center" style="padding:24px 12px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden;">
    <tr><td align="center" style="background:${C.primary};padding:22px 24px;">
      <a href="${STORE_URL}" style="text-decoration:none;"><img src="${escapeHtml(logo)}" width="170" height="30" alt="Mediko.ph" style="display:block;border:0;outline:none;height:30px;width:170px;color:#ffffff;font:700 18px ${FONT};"></a>
    </td></tr>
    <tr><td style="height:4px;background:${C.accent};font-size:0;line-height:0;">&nbsp;</td></tr>
    <tr><td style="padding:30px 28px 14px;">${inner}</td></tr>
    <tr><td style="padding:0 28px 26px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="border-top:1px solid ${C.line};padding-top:18px;font:400 13px/1.6 ${FONT};color:${C.muted};">
        Questions? Reply to this email or chat with us on ${footLink(STORE_URL, 'store.mediko.ph')} and in the Mediko.ph app.
      </td></tr></table>
    </td></tr>
  </table>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;"><tr><td align="center" style="padding:18px 12px 8px;font:600 13px/1.6 ${FONT};">
    ${footLink(STORE_URL, 'Shop')}${SOCIAL.map(([label, href]) => sep + footLink(href, label)).join('')}
  </td></tr>
  <tr><td align="center" style="padding:0 12px 8px;font:400 12px/1.6 ${FONT};color:${C.faint};">
    ${reason ? `${escapeHtml(reason)}<br>` : ''}© Mediko.ph${unsubscribeUrl ? `<br><a href="${escapeHtml(unsubscribeUrl)}" style="color:${C.faint};text-decoration:underline;">Unsubscribe</a>` : ''}
  </td></tr></table>
</td></tr></table></body></html>`
}

/** Plain-text template → full branded HTML email. */
function templateHtml(text, opts = {}) {
  return layout(bodyHtml(text), { preheader: preheaderFrom(text), ...opts })
}

/** From + Reply-To for customer mail: replies reach the team, not the no-reply box. */
function customerSender(replyTo) {
  const from = `"Mediko.ph" <${process.env.MAIL_FROM}>`
  const to = String(replyTo || '').split(',')[0].trim()
  return to ? { from, replyTo: to } : { from }
}

module.exports = { templateHtml, bodyHtml, layout, plainText, preheaderFrom, escapeHtml, customerSender }
