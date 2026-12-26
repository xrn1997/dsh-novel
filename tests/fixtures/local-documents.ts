import { strToU8, zipSync } from 'fflate'
import { IMAGE_SAMPLES } from './epub.js'

/** 有交叉引用表的 PDF。缺省一页文字一页图片，也可生成指定页数的纯扫描书。 */
export function samplePdf(scansOnly?: number): Buffer {
  const stream = (data: string, attrs = '') =>
    `<< ${attrs} /Length ${data.length} >>\nstream\n${data}\nendstream`
  const scan = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Resources << /XObject << /Im 8 0 R >> >> /Contents 7 0 R >>'
  const pages = scansOnly === undefined ? [3, 4] : Array.from({ length: scansOnly }, (_, i) => 10 + i)
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map(p => `${p} 0 R`).join(' ')}] >>`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
    scan,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    stream('BT /F1 18 Tf 30 350 Td (Readable first page) Tj ET'),
    stream('q 400 0 0 300 0 0 cm /Im Do Q'),
    stream('\x00\xff\xff\x00', '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8'),
    '<< /Title (Paper Trails) /Author (Reader) >>',
    ...Array.from({ length: scansOnly ?? 0 }, () => scan),
  ]
  let content = '%PDF-1.5\n%\xe2\xe3\xcf\xd3\n'
  const entries = ['0000000000 65535 f ']
  for (const [i, obj] of objects.entries()) {
    entries.push(`${String(content.length).padStart(10, '0')} 00000 n `)
    content += `${i + 1} 0 obj\n${obj}\nendobj\n`
  }
  const trailer = `<< /Size ${entries.length} /Root 1 0 R /Info 9 0 R >>`
  return Buffer.from(
    `${content}xref\n0 ${entries.length}\n${entries.join('\n')}\ntrailer\n${trailer}\nstartxref\n${content.length}\n%%EOF\n`,
    'latin1',
  )
}

/** 含通栏标题+行交错双栏正文+页脚、紧凑对齐表与旋转双栏页的多页 PDF。 */
export function multiColumnPdf(): Buffer {
  const stream = (data: string) => `<< /Length ${data.length} >>\nstream\n${data}\nendstream`
  const page1 = [
    'BT /F1 14 Tf 40 750 Td (Harbor Chronicle Full Width Annual Overview Report) Tj ET',
    'BT /F1 11 Tf 40 700 Td (Left column opening line for harbor) Tj ET',
    'BT /F1 11 Tf 320 700 Td (Right column opening line for ocean) Tj ET',
    'BT /F1 11 Tf 40 680 Td (Left column second line continues text) Tj ET',
    'BT /F1 11 Tf 320 680 Td (Right column second line continues text) Tj ET',
    'BT /F1 11 Tf 40 645 Td (Left column second paragraph after break) Tj ET',
    'BT /F1 11 Tf 320 645 Td (Right column second paragraph after break) Tj ET',
    'BT /F1 12 Tf 40 60 Td (Published across full width footer by Harbor Press Office) Tj ET',
  ].join('\n')
  const page2 = [
    'BT /F1 12 Tf 60 700 Td (Item) Tj 180 0 Td (Cost) Tj ET',
    'BT /F1 12 Tf 60 675 Td (Tea) Tj 180 0 Td (12) Tj ET',
    'BT /F1 12 Tf 60 650 Td (Map) Tj 180 0 Td (20) Tj ET',
  ].join('\n')
  const page3 = [
    'BT /F1 12 Tf 40 700 Td (Rotated page first line) Tj ET',
    'BT /F1 12 Tf 40 675 Td (Rotated page second line) Tj ET',
  ].join('\n')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 3 /Kids [3 0 R 4 0 R 5 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 6 0 R >> >> /Contents 7 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 6 0 R >> >> /Contents 8 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Rotate 90 /Resources << /Font << /F1 6 0 R >> >> /Contents 9 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    stream(page1),
    stream(page2),
    stream(page3),
    '<< /Title (Multi Column Gazette) /Author (Editor) >>',
  ]
  let content = '%PDF-1.5\n%\xe2\xe3\xcf\xd3\n'
  const entries = ['0000000000 65535 f ']
  for (const [i, obj] of objects.entries()) {
    entries.push(`${String(content.length).padStart(10, '0')} 00000 n `)
    content += `${i + 1} 0 obj\n${obj}\nendobj\n`
  }
  const trailer = `<< /Size ${entries.length} /Root 1 0 R /Info 10 0 R >>`
  return Buffer.from(
    `${content}xref\n0 ${entries.length}\n${entries.join('\n')}\ntrailer\n${trailer}\nstartxref\n${content.length}\n%%EOF\n`,
    'latin1',
  )
}

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
const DOCX_BODY = `<w:document xmlns:w="${WORD}"><w:body>
  <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>启程</w:t></w:r></w:p>
  <w:p><w:r><w:t>山川</w:t></w:r><w:r><w:t>入眼</w:t><w:br/><w:t>日落</w:t></w:r>
    <w:del><w:r><w:delText>删除线索</w:delText></w:r></w:del></w:p>
  <w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>归来</w:t></w:r></w:p>
  <w:tbl><w:tr><w:tc><w:p><w:r><w:t>灯火</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
</w:body></w:document>`

/** 一个小型 OPC 包，测试可单独破坏正文或非必需元数据。 */
export function sampleDocx(
  document = DOCX_BODY,
  core = '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>行记</dc:title><dc:creator>微风</dc:creator></cp:coreProperties>',
  styles?: string,
  extra: Record<string, string | Uint8Array> = {},
): Buffer {
  return Buffer.from(
    zipSync({
      '[Content_Types].xml': strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Default Extension="png" ContentType="image/png"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
      ${styles === undefined ? '' : '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'}
      ${extra['word/numbering.xml'] ? '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' : ''}
      ${extra['word/footnotes.xml'] ? '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>' : ''}
      ${extra['word/endnotes.xml'] ? '<Override PartName="/word/endnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml"/>' : ''}
    </Types>`),
      '_rels/.rels': strToU8(`<Relationships xmlns="${REL}">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
      <Relationship Id="rId2" Type="${REL}/metadata/core-properties" Target="docProps/core.xml"/>
    </Relationships>`),
      'word/document.xml': strToU8(document),
      'docProps/core.xml': strToU8(core),
      ...(styles === undefined
        ? {}
        : {
            'word/styles.xml': strToU8(styles),
            'word/_rels/document.xml.rels': strToU8(`<Relationships xmlns="${REL}">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
      </Relationships>`),
          }),
      ...Object.fromEntries(
        Object.entries(extra).map(([key, value]) => [key, typeof value === 'string' ? strToU8(value) : value]),
      ),
    }),
  )
}

/** 多前缀文字、修订和跨部件引用都来自同一份可独立损坏可选部件的 Word 样本。 */
export function richDocx(override: Record<string, string | Uint8Array> = {}): Buffer {
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const para = (text: string) => `<m:p><m:r><m:t>${text}</m:t></m:r></m:p>`
  const numbered = (text: string, level: number) =>
    `<m:p><m:pPr><m:numPr><m:ilvl m:val="${level}"/><m:numId m:val="7"/></m:numPr></m:pPr><m:r><m:t>${text}</m:t></m:r></m:p>`
  const cell = (text: string, props = '') => `<m:tc><m:tcPr>${props}</m:tcPr>${para(text)}</m:tc>`
  const image = (attr: string, alt: string) =>
    `<m:r><m:drawing><wp:inline><wp:docPr id="1" name="图" descr="${alt}"/><a:graphic><a:graphicData><a:blip ${attr}/></a:graphicData></a:graphic></wp:inline></m:drawing></m:r>`
  return sampleDocx(
    `<m:document xmlns:m="${WORD}" xmlns:r="${rel}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><m:body>
    <m:p><m:pPr><m:pStyle m:val="Heading1"/></m:pPr><m:bookmarkStart m:id="0" m:name="pier"/><m:r><m:t>渡口</m:t></m:r></m:p>
    <m:p><m:r><m:rPr><m:rStyle m:val="key"/></m:rPr><m:t>风向</m:t></m:r><m:r><m:rPr><m:i/></m:rPr><m:t>偏南</m:t></m:r>
      <m:del><m:r><m:t>旧字</m:t></m:r></m:del><m:moveFrom><m:r><m:t>移除</m:t></m:r></m:moveFrom>
      <m:r><m:rPr><m:vanish/></m:rPr><m:t>草稿</m:t></m:r><m:ins><m:r><m:t>。</m:t></m:r></m:ins></m:p>
    ${numbered('甲船', 0)}${numbered('救生圈', 1)}${numbered('乙船', 0)}
    <m:tbl>
      <m:tr><m:trPr><m:tblHeader/></m:trPr>${cell('渡次')}${cell('时刻')}</m:tr>
      <m:tr>${cell('甲', '<m:vMerge m:val="restart"/>')}${cell('06:15')}</m:tr>
      <m:tr>${cell('', '<m:vMerge/>')}${cell('06:30')}</m:tr>
      <m:tr>${cell('雨天停航', '<m:gridSpan m:val="2"/>')}</m:tr>
    </m:tbl>
    <m:p><m:hyperlink m:anchor="pier"><m:r><m:t>回渡口</m:t></m:r></m:hyperlink><m:r><m:footnoteReference m:id="9"/></m:r></m:p>
    <m:p>${image('r:embed="main"', '航线')}</m:p>
    <m:p>${image('r:embed="bad"', '损坏')}${image('r:link="external"', '外图')}</m:p>
    <m:p><m:hyperlink r:id="web"><m:r><m:t>外链</m:t></m:r></m:hyperlink></m:p>
  </m:body></m:document>`,
    undefined,
    `<m:styles xmlns:m="${WORD}">
    <m:style m:type="paragraph" m:styleId="Heading1"><m:name m:val="heading 1"/></m:style>
    <m:style m:type="character" m:styleId="key"><m:basedOn m:val="emphasis"/></m:style>
    <m:style m:type="character" m:styleId="emphasis"><m:rPr><m:b/></m:rPr></m:style>
  </m:styles>`,
    {
      'word/_rels/document.xml.rels': `<Relationships xmlns="${REL}">
      <Relationship Id="main" Type="${rel}/image" Target="media/map.png"/>
      <Relationship Id="bad" Type="${rel}/image" Target="media/bad.png"/>
      <Relationship Id="external" Type="${rel}/image" TargetMode="External" Target="https://invalid.test/external.png"/>
      <Relationship Id="web" Type="${rel}/hyperlink" TargetMode="External" Target="https://invalid.test/page"/>
      <Relationship Id="notes" Type="${rel}/footnotes" Target="footnotes.xml"/>
      <Relationship Id="order" Type="${rel}/numbering" Target="numbering.xml"/>
      <Relationship Id="s" Type="${rel}/styles" Target="styles.xml"/>
    </Relationships>`,
      'word/numbering.xml': `<m:numbering xmlns:m="${WORD}">
      <m:abstractNum m:abstractNumId="3"><m:lvl m:ilvl="0"><m:numFmt m:val="decimal"/><m:start m:val="1"/></m:lvl>
      <m:lvl m:ilvl="1"><m:numFmt m:val="bullet"/></m:lvl></m:abstractNum>
      <m:num m:numId="7"><m:abstractNumId m:val="3"/><m:lvlOverride m:ilvl="0"><m:startOverride m:val="3"/></m:lvlOverride></m:num>
    </m:numbering>`,
      'word/footnotes.xml': `<m:footnotes xmlns:m="${WORD}"><m:footnote m:id="-1" m:type="separator">${para('分隔符')}</m:footnote>
      <m:footnote m:id="9"><m:p><m:r><m:footnoteRef/><m:t>仅脚注可见</m:t></m:r></m:p></m:footnote>
      <m:footnote m:id="10">${para('未引用的注释')}</m:footnote></m:footnotes>`,
      'word/media/map.png': IMAGE_SAMPLES.png,
      'word/media/bad.png': IMAGE_SAMPLES.pngTruncated,
      ...override,
    },
  )
}

/** 真实 Word 复杂样本：嵌套表、二维合并格、前置缩进列、脚注+尾注同编号、跨部件书签、组合双图、文本框、图表与公式。 */
export function complexDocx(override: Record<string, string | Uint8Array> = {}): Buffer {
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const picNs = 'http://schemas.openxmlformats.org/drawingml/2006/picture'
  const mathNs = 'http://schemas.openxmlformats.org/officeDocument/2006/math'
  const para = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`
  const cell = (inner: string, props = '') => `<w:tc><w:tcPr>${props}</w:tcPr>${inner}</w:tc>`
  return sampleDocx(
    `<w:document xmlns:w="${WORD}" xmlns:r="${rel}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
      xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
      xmlns:pic="${picNs}" xmlns:m="${mathNs}"><w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:bookmarkStart w:id="0" w:name="anchor_top"/><w:r><w:t>海图考</w:t></w:r></w:p>
      <w:p><w:r><w:t>引文</w:t><w:footnoteReference w:id="1"/><w:t>与尾注</w:t><w:endnoteReference w:id="1"/></w:r></w:p>
      <w:p><w:r><w:t>航速公式 </w:t></w:r><m:oMath><m:r><m:t>v=d/t</m:t></m:r></m:oMath></w:p>
      <w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="Picture 1" descr="" title="组合图"/>
        <a:graphic><a:graphicData>
          <pic:pic><pic:nvPicPr><pic:cNvPr id="10" name="A" descr="左图"/></pic:nvPicPr><pic:blipFill><a:blip r:embed="img1"/></pic:blipFill></pic:pic>
          <pic:pic><pic:nvPicPr><pic:cNvPr id="11" name="B" descr="" title="右图"/></pic:nvPicPr><pic:blipFill><a:blip r:embed="img2"/></pic:blipFill></pic:pic>
        </a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
      <w:p><w:r><w:drawing><wp:anchor><wp:docPr id="2" name="Box"/>
        <a:graphic><a:graphicData><w:txbxContent>${para('文本框第一段')}${para('文本框第二段')}</w:txbxContent></a:graphicData></a:graphic>
      </wp:anchor></w:drawing></w:r></w:p>
      <w:p><w:r><w:drawing><wp:inline><wp:docPr id="3" name="Chart" title="潮汐折线图"/></wp:inline></w:drawing></w:r></w:p>
      <w:tbl>
        <w:tr>${cell(para('二维合并'), '<w:hMerge w:val="restart"/><w:vMerge w:val="restart"/>')}${cell(para(''), '<w:hMerge/><w:vMerge w:val="restart"/>')}${cell(para('备注'))}</w:tr>
        <w:tr>${cell(para(''), '<w:hMerge w:val="restart"/><w:vMerge/>')}${cell(para(''), '<w:hMerge/><w:vMerge/>')}${cell(`<w:tbl><w:tr>${cell(para('内格甲'))}${cell(para('内格乙'))}</w:tr></w:tbl>`)}</w:tr>
        <w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr>${cell(para('缩进格一'))}${cell(para('缩进格二'))}</w:tr>
      </w:tbl>
    </w:body></w:document>`,
    undefined,
    `<w:styles xmlns:w="${WORD}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`,
    {
      'word/_rels/document.xml.rels': `<Relationships xmlns="${REL}">
        <Relationship Id="img1" Type="${rel}/image" Target="media/left.png"/>
        <Relationship Id="img2" Type="${rel}/image" Target="media/right.png"/>
        <Relationship Id="fn" Type="${rel}/footnotes" Target="footnotes.xml"/>
        <Relationship Id="en" Type="${rel}/endnotes" Target="endnotes.xml"/>
        <Relationship Id="s" Type="${rel}/styles" Target="styles.xml"/>
      </Relationships>`,
      'word/footnotes.xml': `<w:footnotes xmlns:w="${WORD}">
        <w:footnote w:id="-1" w:type="separator">${para('分隔')}</w:footnote>
        <w:footnote w:id="1"><w:p><w:r><w:footnoteRef/><w:t>脚注正文，</w:t></w:r><w:hyperlink w:anchor="anchor_top"><w:r><w:t>回顶部</w:t></w:r></w:hyperlink></w:p></w:footnote>
      </w:footnotes>`,
      'word/endnotes.xml': `<w:endnotes xmlns:w="${WORD}">
        <w:endnote w:id="-1" w:type="separator">${para('尾注分隔')}</w:endnote>
        <w:endnote w:id="1"><w:p><w:r><w:endnoteRef/><w:t>尾注正文内容</w:t></w:r></w:p></w:endnote>
      </w:endnotes>`,
      'word/media/left.png': IMAGE_SAMPLES.png,
      'word/media/right.png': IMAGE_SAMPLES.png,
      ...override,
    },
  )
}
