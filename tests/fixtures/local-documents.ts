import { strToU8, zipSync } from 'fflate'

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

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
const DOCX_BODY = `<w:document xmlns:w="${WORD}"><w:body>
  <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>启程</w:t></w:r></w:p>
  <w:p><w:r><w:t>山川</w:t></w:r><w:r><w:t>入眼</w:t><w:br/><w:t>日落</w:t></w:r>
    <w:del><w:r><w:delText>删除线索</w:delText></w:r></w:del></w:p>
  <w:p><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:r><w:t>归来</w:t></w:r></w:p>
  <w:tbl><w:tr><w:tc><w:p><w:r><w:t>灯火</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
</w:body></w:document>`

/** 一个小型 OPC 包，测试可单独破坏正文或非必需元数据。 */
export function sampleDocx(
  document = DOCX_BODY,
  core = '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>行记</dc:title><dc:creator>微风</dc:creator></cp:coreProperties>',
  styles?: string,
): Buffer {
  return Buffer.from(zipSync({
    '[Content_Types].xml': strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
      ${styles === undefined ? '' : '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'}
    </Types>`),
    '_rels/.rels': strToU8(`<Relationships xmlns="${REL}">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
      <Relationship Id="rId2" Type="${REL}/metadata/core-properties" Target="docProps/core.xml"/>
    </Relationships>`),
    'word/document.xml': strToU8(document),
    'docProps/core.xml': strToU8(core),
    ...(styles === undefined ? {} : {
      'word/styles.xml': strToU8(styles),
      'word/_rels/document.xml.rels': strToU8(`<Relationships xmlns="${REL}">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
      </Relationships>`),
    }),
  }))
}
