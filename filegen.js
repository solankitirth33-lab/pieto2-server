/**
 * filegen.js — zero-dependency file generation for Pieto.
 * Turns Markdown-ish text into: pdf, docx, xlsx, html, md, txt, csv, json, or a raw code file.
 * Uses only Node built-ins (zlib, Buffer), so no npm install is needed.
 */
const zlib = require('zlib');

/* ----------------------------- ZIP (for docx/xlsx) ----------------------------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const dosTime = 0, dosDate = (46 << 9) | (1 << 5) | 1; // fixed date: 2026-01-01

  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    const comp = zlib.deflateRawSync(raw);
    const crc = crc32(raw);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(dosTime, 10);
    lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, name, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(dosTime, 12);
    ch.writeUInt16LE(dosDate, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);

    offset += lh.length + name.length + comp.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

/* ----------------------------- Markdown parsing ----------------------------- */

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Block-level parse -> [{type, ...}]
function parseMarkdown(md) {
  const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  let para = [];
  const flush = () => {
    if (para.length) { blocks.push({ type: 'p', text: para.join(' ') }); para = []; }
  };

  while (i < lines.length) {
    const line = lines[i];

    const fence = line.match(/^\s*```\s*([\w+#.-]*)\s*$/);
    if (fence) {
      flush();
      const code = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i++]);
      i++;
      blocks.push({ type: 'code', lang: fence[1] || '', text: code.join('\n') });
      continue;
    }

    if (/^\s*$/.test(line)) { flush(); i++; continue; }

    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { flush(); blocks.push({ type: 'h', level: Math.min(h[1].length, 3), text: h[2].trim() }); i++; continue; }

    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) { flush(); blocks.push({ type: 'hr' }); i++; continue; }

    // Table: header row + separator row
    if (/\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
      flush();
      const splitRow = r => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      const header = splitRow(line);
      const rows = [];
      i += 2;
      while (i < lines.length && /\|/.test(lines[i]) && !/^\s*$/.test(lines[i])) rows.push(splitRow(lines[i++]));
      blocks.push({ type: 'table', header, rows });
      continue;
    }

    const ul = line.match(/^(\s*)[-*+•]\s+(.*)$/);
    if (ul) { flush(); blocks.push({ type: 'li', ordered: false, indent: Math.floor(ul[1].length / 2), text: ul[2] }); i++; continue; }

    const ol = line.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
    if (ol) { flush(); blocks.push({ type: 'li', ordered: true, num: ol[2], indent: Math.floor(ol[1].length / 2), text: ol[3] }); i++; continue; }

    const q = line.match(/^>\s?(.*)$/);
    if (q) { flush(); blocks.push({ type: 'quote', text: q[1] }); i++; continue; }

    para.push(line.trim());
    i++;
  }
  flush();
  return blocks;
}

// Inline spans: **bold**, *italic*, `code`, [text](url)
function parseInline(text) {
  const out = [];
  const re = /(\*\*[^*]+\*\*|__[^_]+__|`[^`]+`|\*[^*\s][^*]*\*|\[[^\]]+\]\([^)]+\))/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ t: text.slice(last, m.index) });
    const tok = m[0];
        if (tok.startsWith('**') || tok.startsWith('__')) out.push({ t: tok.slice(2, -2), b: true });
    else if (tok.startsWith('`')) out.push({ t: tok.slice(1, -1), c: true });
    else if (tok.startsWith('[')) {
      const mm = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      out.push({ t: mm[1], link: mm[2] });
    }
    else out.push({ t: tok.slice(1, -1), i: true });
    last = m.index + tok.length;
  }
  if (last < text.length) out.push({ t: text.slice(last) });
  return out;
}

const plainInline = t => parseInline(t).map(s => s.t).join('');

/* ----------------------------- HTML ----------------------------- */

function inlineHtml(text) {
  return parseInline(text).map(s => {
    const t = esc(s.t);
    if (s.c) return `<code>${t}</code>`;
    if (s.link) return `<a href="${esc(s.link)}">${t}</a>`;
    if (s.b) return `<strong>${t}</strong>`;
    if (s.i) return `<em>${t}</em>`;
    return t;
  }).join('');
}

function toHtml(title, md) {
  const blocks = parseMarkdown(md);
  let body = '';
  let listType = null;
  const closeList = () => {
    if (listType) {
      body += `</${listType}>`;
      listType = null;
    }
  };

  for (const b of blocks) {
    if (b.type !== 'li') closeList();

    switch (b.type) {
      case 'h':
        body += `<h${b.level}>${inlineHtml(b.text)}</h${b.level}>`;
        break;
      case 'p':
        body += `<p>${inlineHtml(b.text)}</p>`;
        break;
      case 'hr':
        body += '<hr>';
        break;
      case 'quote':
        body += `<blockquote>${inlineHtml(b.text)}</blockquote>`;
        break;
      case 'code':
        body += `<pre><code>${esc(b.text)}</code></pre>`;
        break;
      case 'table':
        body += '<div class="tw"><table><thead><tr>' +
          b.header.map(c => `<th>${inlineHtml(c)}</th>`).join('') +
          '</tr></thead><tbody>' +
          b.rows.map(r => '<tr>' + r.map(c => `<td>${inlineHtml(c)}</td>`).join('') + '</tr>').join('') +
          '</tbody></table></div>';
        break;
      case 'li': {
        const want = b.ordered ? 'ol' : 'ul';
        if (listType !== want) {
          closeList();
          body += `<${want}>`;
          listType = want;
        }
        body += `<li>${inlineHtml(b.text)}</li>`;
        break;
      }
    }
  }

  closeList();

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
:root{--bg:#0f1115;--fg:#e8e6e1;--mut:#9a9890;--acc:#c9a84c;--card:#171a21;--line:#262a33}
@media (prefers-color-scheme:light){:root{--bg:#faf8f4;--fg:#1d1c1a;--mut:#6b6860;--acc:#9a7a1e;--card:#fff;--line:#e6e1d6}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.7 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif}
main{max-width:760px;margin:0 auto;padding:48px 20px 96px}
h1,h2,h3{line-height:1.25;letter-spacing:-.01em}
h1{font-size:2rem;margin:0 0 .6em;border-bottom:2px solid var(--acc);padding-bottom:.3em}
h2{margin-top:1.8em}
a{color:var(--acc)}
hr{border:0;border-top:1px solid var(--line);margin:2em 0}
blockquote{margin:1em 0;padding:.2em 1em;border-left:3px solid var(--acc);color:var(--mut)}
pre{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;overflow:auto}
code{font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
p code,li code{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:1px 6px}
.tw{overflow:auto}
table{border-collapse:collapse;width:100%;margin:1em 0}
th,td{border:1px solid var(--line);padding:10px 12px;text-align:left;vertical-align:top}
th{background:var(--card);color:var(--acc);font-weight:700}
tbody tr:nth-child(even){background:var(--card)}
tbody tr:hover{filter:brightness(1.06)}
pre{white-space:pre-wrap;overflow-wrap:anywhere}
a{text-decoration:none}
a:hover{text-decoration:underline}
@media print{
 body{background:#fff;color:#171717}
 main{max-width:none;padding:18mm 15mm}
 h1,h2,h3{break-after:avoid}
 table,pre,blockquote{break-inside:avoid}
 a{color:#765b12}
 th{background:#eee!important;color:#222}
}
</style></head><body><main>${/^<h1/.test(body) ? '' : `<h1>${esc(title)}</h1>`}${body}</main></body></html>`;
}

/* ----------------------------- DOCX ----------------------------- */

function runXml(span, base = {}) {
  const b = span.b || base.b;
  const i = span.i || base.i;
  const c = span.c || base.c;

  let rpr = '';
  if (b) rpr += '<w:b/>';
  if (i) rpr += '<w:i/>';
  if (c) rpr += '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:shd w:val="clear" w:color="auto" w:fill="F0EDE6"/>';
  if (span.link) rpr += '<w:color w:val="9A7A1E"/><w:u w:val="single"/>';

  return `<w:r>${rpr ? `<w:rPr>${rpr}</w:rPr>` : ''}<w:t xml:space="preserve">${esc(span.t)}</w:t></w:r>`;
}

const paraXml = (text, pPr = '', base = {}) =>
  `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${parseInline(text).map(s => runXml(s, base)).join('')}</w:p>`;

function toDocx(title, md) {
  const blocks = parseMarkdown(md);
  let body = '';
  const firstIsH1 = blocks[0] && blocks[0].type === 'h' && blocks[0].level === 1;

  if (!firstIsH1 && title) {
    body += paraXml(title, '<w:pStyle w:val="Heading1"/>');
  }

  for (const b of blocks) {
    switch (b.type) {
      case 'h':
        body += paraXml(b.text, `<w:pStyle w:val="Heading${b.level}"/>`);
        break;
      case 'p':
        body += paraXml(b.text, '<w:spacing w:after="140"/>');
        break;
      case 'hr':
        body += '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="C9A84C"/></w:pBdr></w:pPr></w:p>';
        break;
      case 'quote':
        body += paraXml(
          b.text,
          '<w:ind w:left="480"/><w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="C9A84C"/></w:pBdr>',
          { i: true }
        );
        break;
      case 'li': {
        const left = 360 + b.indent * 360;
        const bullet = b.ordered ? `${b.num}. ` : '• ';
        body += `<w:p><w:pPr><w:spacing w:after="60"/><w:ind w:left="${left}" w:hanging="300"/></w:pPr>${runXml({ t: bullet })}${parseInline(b.text).map(s => runXml(s)).join('')}</w:p>`;
        break;
      }
      case 'code':
        for (const ln of (b.text || ' ').split('\n')) {
          body += `<w:p><w:pPr><w:pStyle w:val="Code"/></w:pPr><w:r><w:t xml:space="preserve">${esc(ln.replace(/\t/g, '    '))}</w:t></w:r></w:p>`;
        }
        body += '<w:p/>';
        break;
      case 'table': {
        const cell = (t, head, alt = false) =>
          `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/>${head
            ? '<w:shd w:val="clear" w:color="auto" w:fill="E8DFC5"/>'
            : alt
              ? '<w:shd w:val="clear" w:color="auto" w:fill="F7F5F0"/>'
              : ''}</w:tcPr>${paraXml(t, '', head ? { b: true } : {})}</w:tc>`;

        const border = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
          .map(s => `<w:${s} w:val="single" w:sz="4" w:color="BFB9A8"/>`)
          .join('');

        body += `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${border}</w:tblBorders><w:tblCellMar><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr>` +
          `<w:tr><w:trPr><w:tblHeader w:val="true"/><w:cantSplit/></w:trPr>${b.header.map(c => cell(c, true)).join('')}</w:tr>` +
          b.rows.map((r, ri) => `<w:tr><w:trPr><w:cantSplit/></w:trPr>${b.header.map((_, k) => cell(r[k] || '', false, ri % 2 === 1)).join('')}</w:tr>`).join('') +
          '</w:tbl><w:p/>';
        break;
      }
    }
  }
    body += `<w:sectPr>
    <w:pgSz w:w="11906" w:h="16838"/>
    <w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/>
  </w:sectPr>`;

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>${body}</w:body></w:document>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/><w:color w:val="9A7A1E"/><w:sz w:val="36"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:rPr><w:b/><w:color w:val="9A7A1E"/><w:sz w:val="28"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:rPr><w:b/><w:color w:val="555555"/><w:sz w:val="24"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="18"/></w:rPr><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F0EDE6"/><w:spacing w:before="40" w:after="40"/></w:pPr></w:style>
</w:styles>`;

  return makeZip([
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>` },
    { name: 'word/_rels/document.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>` },
    { name: 'word/document.xml', data: documentXml },
    { name: 'word/styles.xml', data: stylesXml }
  ]);
}

/* ----------------------------- XLSX ----------------------------- */

function colName(n) {
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function toXlsx(title, md) {
  const blocks = parseMarkdown(md);
  const table = blocks.find(b => b.type === 'table');

  let rows = [];
  if (table) rows = [table.header, ...table.rows];
  else {
    rows = blocks
      .filter(b => b.type === 'p' || b.type === 'h' || b.type === 'li')
      .map(b => [plainInline(b.text)]);
    if (!rows.length) rows = [[title || 'Pieto']];
  }

  const maxCols = Math.max(1, ...rows.map(r => r.length));
  const colWidths = Array.from({ length: maxCols }, (_, c) => {
    const longest = Math.max(10, ...rows.map(r => String(r[c] || '').length));
    return Math.min(45, Math.max(12, longest + 3));
  });

  let sheetRows = '';
  rows.forEach((row, ri) => {
    const cells = row.map((value, ci) => {
      const ref = `${colName(ci + 1)}${ri + 1}`;
      const v = String(value ?? '');
      const numeric = v.trim() !== '' && /^-?\d+(?:\.\d+)?$/.test(v.trim());
      const style = ri === 0 ? 1 : numeric ? 2 : 0;
      return `<c r="${ref}" t="inlineStr" s="${style}"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
    }).join('');
    sheetRows += `<row r="${ri + 1}" ht="${ri === 0 ? 28 : 22}" customHeight="1">${cells}</row>`;
  });

  const lastCell = `${colName(maxCols)}${Math.max(1, rows.length)}`;
  const colsXml = colWidths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');

  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<dimension ref="A1:${lastCell}"/>
<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<cols>${colsXml}</cols>
<sheetData>${sheetRows}</sheetData>
<autoFilter ref="A1:${lastCell}"/>
<pageMargins left="0.3" right="0.3" top="0.5" bottom="0.5" header="0.2" footer="0.2"/>
</worksheet>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="2">
<font><sz val="11"/><name val="Calibri"/></font>
<font><b/><color rgb="FF9A7A1E"/><sz val="11"/><name val="Calibri"/></font>
</fonts>
<fills count="4">
<fill><patternFill patternType="none"/></fill>
<fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFE8DFC5"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFF7F5F0"/><bgColor indexed="64"/></patternFill></fill>
</fills>
<borders count="2">
<border><left/><right/><top/><bottom/><diagonal/></border>
<border><left style="thin"><color rgb="FFBFB9A8"/></left><right style="thin"><color rgb="FFBFB9A8"/></right><top style="thin"><color rgb="FFBFB9A8"/></top><bottom style="thin"><color rgb="FFBFB9A8"/></bottom><diagonal/></border>
</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="3">
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top" wrapText="1"/></xf>
</cellXfs>
</styleSheet>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets><sheet name="${esc((title || 'Pieto').slice(0, 31))}" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;

  return makeZip([
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>` },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml },
    { name: 'xl/styles.xml', data: stylesXml }
  ]);
}
/* ----------------------------- PDF ----------------------------- */

// Minimal PDF writer using built-in fonts and WinAnsi encoding.
function pdfEscape(s) {
  return String(s)
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function toPdf(title, md) {
  const blocks = parseMarkdown(md);
  const pageW = 595.28;
  const pageH = 841.89;
  const margin = 52;
  const contentW = pageW - margin * 2;

  const pages = [];
  let commands = [];
  let y = pageH - margin;

  function addPage() {
    if (commands.length) pages.push(commands.join('\n'));
    commands = [];
    y = pageH - margin;
  }

  function ensureSpace(height) {
    if (y - height < margin + 25) addPage();
  }

  function textLine(text, x, size, font, color = '0.12 0.12 0.12') {
    commands.push(`BT /${font} ${size} Tf ${color} rg ${x} ${y} Td (${pdfEscape(text)}) Tj ET`);
  }

  function wrapText(text, maxChars) {
    const words = String(text).split(/\s+/);
    const lines = [];
    let line = '';

    for (const word of words) {
      const test = line ? `${line} ${word}` : word;
      if (test.length > maxChars && line) {
        lines.push(line);
        line = word;
      } else {
        line = test;
      }
    }
    if (line) lines.push(line);
    return lines;
  }

  function drawParagraph(text, options = {}) {
    const size = options.size || 10;
    const font = options.font || 'F1';
    const color = options.color || '0.12 0.12 0.12';
    const indent = options.indent || 0;
    const lineHeight = options.lineHeight || size * 1.55;
    const maxChars = Math.max(20, Math.floor((contentW - indent) / (size * 0.52)));
    const lines = wrapText(text, maxChars);

    for (const line of lines) {
      ensureSpace(lineHeight);
      y -= lineHeight;
      textLine(line, margin + indent, size, font, color);
    }
    y -= options.after ?? 6;
  }

  if (!blocks.length || !(blocks[0].type === 'h' && blocks[0].level === 1)) {
    drawParagraph(title || 'Pieto Document', {
      size: 22,
      font: 'F2',
      color: '0.60 0.48 0.12',
      lineHeight: 29,
      after: 16
    });
  }

  for (const block of blocks) {
    switch (block.type) {
      case 'h': {
        const size = block.level === 1 ? 21 : block.level === 2 ? 16 : 13;
        ensureSpace(size * 2.5);
        y -= block.level === 1 ? 12 : 8;
        drawParagraph(plainInline(block.text), {
          size,
          font: 'F2',
          color: '0.60 0.48 0.12',
          lineHeight: size * 1.4,
          after: 8
        });
        break;
      }

      case 'p':
        drawParagraph(plainInline(block.text), { size: 10, after: 7 });
        break;

      case 'quote':
        drawParagraph(plainInline(block.text), {
          size: 10,
          font: 'F3',
          color: '0.38 0.38 0.38',
          indent: 16,
          after: 8
        });
        break;

      case 'li':
        drawParagraph(`${block.ordered ? `${block.num}.` : '•'} ${plainInline(block.text)}`, {
          size: 10,
          indent: 12,
          after: 3
        });
        break;

      case 'hr':
        ensureSpace(16);
        y -= 8;
        commands.push(`0.78 0.66 0.29 RG 0.8 w ${margin} ${y} m ${pageW - margin} ${y} l S`);
        y -= 10;
        break;

      case 'code': {
        const codeLines = block.text.split('\n');
        for (const line of codeLines) {
          ensureSpace(15);
          y -= 13;
          textLine(line.slice(0, 100), margin + 8, 8, 'F3', '0.25 0.25 0.25');
        }
        y -= 8;
        break;
      }

      case 'table': {
        const cols = block.header.length;
        const colW = contentW / Math.max(1, cols);
        const allRows = [block.header, ...block.rows];

        for (let ri = 0; ri < allRows.length; ri++) {
          const row = allRows[ri];
          const wrapped = row.map(cell =>
            wrapText(String(cell || ''), Math.max(8, Math.floor((colW - 10) / 5)))
          );
          const maxLines = Math.max(1, ...wrapped.map(lines => lines.length));
          const rowH = Math.max(24, maxLines * 11 + 10);

          ensureSpace(rowH);
          const top = y;
          const bottom = y - rowH;

          for (let ci = 0; ci < cols; ci++) {
            const x = margin + ci * colW;
            if (ri === 0) {
              commands.push(`0.91 0.87 0.76 rg ${x} ${bottom} ${colW} ${rowH} re f`);
            } else if (ri % 2 === 0) {
              commands.push(`0.96 0.95 0.92 rg ${x} ${bottom} ${colW} ${rowH} re f`);
            }

            commands.push(`0.72 0.70 0.65 RG 0.5 w ${x} ${bottom} ${colW} ${rowH} re S`);

            const lines = wrapped[ci] || [''];
            for (let li = 0; li < lines.length; li++) {
              const lineY = top - 14 - li * 11;
              textLine(lines[li].slice(0, 45), x + 5, 8, ri === 0 ? 'F2' : 'F1',
                ri === 0 ? '0.35 0.28 0.08' : '0.12 0.12 0.12');
            }
          }
          y = bottom;
        }
        y -= 12;
        break;
      }
    }
  }

  if (commands.length) pages.push(commands.join('\n'));

  // Add footer and page numbers to every page.
  const finalPages = pages.map((content, index) => {
    const footer = [
      '0.78 0.66 0.29 RG 0.5 w 52 36 m 543 36 l S',
      `BT /F1 8 Tf 0.45 0.45 0.45 rg 52 23 Td (Generated by Pieto) Tj ET`,
      `BT /F1 8 Tf 0.45 0.45 0.45 rg 490 23 Td (Page ${index + 1} of ${pages.length}) Tj ET`
    ].join('\n');
    return `${content}\n${footer}`;
  });

  const objects = [];
  const addObject = value => {
    objects.push(value);
    return objects.length;
  };

  const catalogId = addObject('');
  const pagesId = addObject('');
  const font1Id = addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const font2Id = addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const font3Id = addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>');

  const pageIds = [];

  for (const content of finalPages) {
    const stream = Buffer.from(content, 'binary');
    const streamId = addObject(`<< /Length ${stream.length} >>\nstream\n${stream.toString('binary')}\nendstream`);
    const pageId = addObject(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /Font << /F1 ${font1Id} 0 R /F2 ${font2Id} 0 R /F3 ${font3Id} 0 R >> >> /Contents ${streamId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  let pdf = '%PDF-1.4\n';
  const offsets = [0];

  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'binary'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }

  const xrefOffset = Buffer.byteLength(pdf, 'binary');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;

  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }

  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;

  return Buffer.from(pdf, 'binary');
}
/* ----------------------------- PLAIN TEXT / CSV / JSON ----------------------------- */

function toCsv(md) {
  const blocks = parseMarkdown(md);
  const table = blocks.find(b => b.type === 'table');

  let rows;
  if (table) {
    rows = [table.header, ...table.rows];
  } else {
    rows = blocks
      .filter(b => b.type === 'p' || b.type === 'h' || b.type === 'li')
      .map(b => [plainInline(b.text)]);
  }

  return rows.map(row =>
    row.map(value => {
      const s = String(value ?? '');
      return `"${s.replace(/"/g, '""')}"`;
    }).join(',')
  ).join('\r\n');
}

function toJson(title, md) {
  const blocks = parseMarkdown(md);
  return JSON.stringify({
    title: title || 'Pieto Document',
    generatedBy: 'Pieto',
    content: blocks
  }, null, 2);
}

/* ----------------------------- FILE GENERATION ----------------------------- */

const FORMATS = {
  pdf: {
    ext: 'pdf',
    mime: 'application/pdf'
  },
  docx: {
    ext: 'docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  },
  xlsx: {
    ext: 'xlsx',
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  },
  html: {
    ext: 'html',
    mime: 'text/html'
  },
  md: {
    ext: 'md',
    mime: 'text/markdown'
  },
  txt: {
    ext: 'txt',
    mime: 'text/plain'
  },
  csv: {
    ext: 'csv',
    mime: 'text/csv'
  },
  json: {
    ext: 'json',
    mime: 'application/json'
  },
  js: {
    ext: 'js',
    mime: 'text/javascript'
  },
  jsx: {
    ext: 'jsx',
    mime: 'text/javascript'
  },
  ts: {
    ext: 'ts',
    mime: 'text/plain'
  },
  tsx: {
    ext: 'tsx',
    mime: 'text/plain'
  },
  css: {
    ext: 'css',
    mime: 'text/css'
  },
  htmlcode: {
    ext: 'html',
    mime: 'text/html'
  },
  py: {
    ext: 'py',
    mime: 'text/x-python'
  },
  java: {
    ext: 'java',
    mime: 'text/x-java-source'
  },
  cpp: {
    ext: 'cpp',
    mime: 'text/x-c++src'
  },
  c: {
    ext: 'c',
    mime: 'text/x-c'
  },
  sql: {
    ext: 'sql',
    mime: 'application/sql'
  },
  xml: {
    ext: 'xml',
    mime: 'application/xml'
  },
  yaml: {
    ext: 'yaml',
    mime: 'text/yaml'
  },
  yml: {
    ext: 'yml',
    mime: 'text/yaml'
  },
  sh: {
    ext: 'sh',
    mime: 'text/plain'
  },
  jsonc: {
    ext: 'jsonc',
    mime: 'application/json'
  }
};

function generateFile(options = {}) {
  const title = options.title || 'Pieto Document';
  const content = String(options.content || '');
  const requestedFormat = String(options.format || 'pdf').toLowerCase().replace(/^\./, '');
  const format = requestedFormat;

  const info = FORMATS[format];
  if (!info) {
    throw new Error(`Unsupported file format: ${format}`);
  }

  let buffer;

  switch (format) {
    case 'pdf':
      buffer = toPdf(title, content);
      break;

    case 'docx':
      buffer = toDocx(title, content);
      break;

    case 'xlsx':
      buffer = toXlsx(title, content);
      break;

    case 'html':
    case 'htmlcode':
      buffer = Buffer.from(toHtml(title, content), 'utf8');
      break;

    case 'md':
      buffer = Buffer.from(content, 'utf8');
      break;

    case 'txt':
      buffer = Buffer.from(
        blocksToText(parseMarkdown(content)),
        'utf8'
      );
      break;

    case 'csv':
      buffer = Buffer.from(toCsv(content), 'utf8');
      break;

    case 'json':
      buffer = Buffer.from(toJson(title, content), 'utf8');
      break;

    default:
      buffer = Buffer.from(content, 'utf8');
      break;
  }

  const safeTitle = title
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .trim()
    .replace(/\s+/g, '_')
    .slice(0, 80) || 'Pieto_Document';

  return {
    buffer,
    filename: `${safeTitle}.${info.ext}`,
    mime: info.mime
  };
}

function blocksToText(blocks) {
  return blocks.map(block => {
    switch (block.type) {
      case 'h':
        return `${'#'.repeat(block.level)} ${plainInline(block.text)}`;

      case 'p':
        return plainInline(block.text);

      case 'li':
        return `${block.ordered ? `${block.num}.` : '•'} ${plainInline(block.text)}`;

      case 'quote':
        return `> ${plainInline(block.text)}`;

      case 'code':
        return block.text;

      case 'hr':
        return '----------------------------------------';

      case 'table':
        return [
          block.header.join(' | '),
          block.rows.map(row => row.join(' | ')).join('\n')
        ].join('\n');

      default:
        return '';
    }
  }).join('\n\n');
}

/* ----------------------------- EXPORTS ----------------------------- */

module.exports = {
  generateFile,
  FORMATS,
  parseMarkdown
};
