//! 纯库 Office 文档生成（docx / xlsx / pptx）——**不依赖本机 WPS / Office**。
//!
//! 采用 OOXML 标准（本质是 ZIP 容器 + 一组 XML part），用项目已有的 `zip` crate 打包、
//! 手写最小合法 XML。目标：摆脱「必须装 WPS + 由 AI 现写 COM 脚本」的运行时依赖，
//! 生成能力做到零宿主依赖、开箱即用。
//!
//! 设计取舍：
//!   - **零新增依赖**：只用现有 `zip`（docx 解析早已用它）；XML 手写拼接，不引 xml 库。
//!   - **最小合法**：docx（正文/标题/段落）、xlsx（inlineStr 表格，不依赖 sharedStrings），
//!     能被 Word / Excel / WPS / LibreOffice 正常打开即可，不追求完整样式系统。
//!   - 生成只写用户指定路径，不做路径 sanitize（path 来自用户明确意图，不是 id 拼接）。
//!
//! 与 `skills.rs` 的 `ppt_maker`/`word_maker`/`excel_toolbox` 技能的关系：那些技能正文
//! 引导 AI 写 WPS COM 脚本；本模块提供纯库替代实现，技能可改为调用这里的 IPC 命令。

use crate::error::AppError;
use serde::Deserialize;
use std::fs::File;
use std::io::Write;
use std::path::Path;

// ---------------------------------------------------------------------------
// 公共工具
// ---------------------------------------------------------------------------

/// XML 文本转义（`& < > " '`），防止内容破坏 XML 结构。
pub(crate) fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(c),
        }
    }
    out
}

/// 列序号 → Excel 列字母（0→A, 25→Z, 26→AA, …）。表格列数有限，两级足够。
pub(crate) fn col_letter(mut idx: usize) -> String {
    let mut s = String::new();
    idx += 1;
    while idx > 0 {
        let rem = (idx - 1) % 26;
        s.insert(0, (b'A' + rem as u8) as char);
        idx = (idx - 1) / 26;
    }
    s
}

/// 把一组 `(part 路径, 内容)` 打包成 OOXML ZIP 文件（自动建父目录）。
fn write_ooxml(path: &Path, parts: &[(&str, String)]) -> Result<(), AppError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| AppError::new("OFFICE_MKDIR", format!("创建目录失败：{e}")))?;
        }
    }
    let file = File::create(path)
        .map_err(|e| AppError::new("OFFICE_CREATE", format!("创建文件失败：{e}")))?;
    let mut zip = zip::ZipWriter::new(file);
    let opts = zip::write::SimpleFileOptions::default();
    for (name, content) in parts {
        zip.start_file(*name, opts)
            .map_err(|e| AppError::new("OFFICE_ZIP", format!("写入 {name} 失败：{e}")))?;
        zip.write_all(content.as_bytes())
            .map_err(|e| AppError::new("OFFICE_ZIP", format!("写入 {name} 失败：{e}")))?;
    }
    zip.finish()
        .map_err(|e| AppError::new("OFFICE_ZIP", format!("封包失败：{e}")))?;
    Ok(())
}

/// 规范化输出路径：缺失/错误扩展名时补上，返回最终路径。
fn normalize_out_path(path: &str, ext: &str) -> std::path::PathBuf {
    let mut p = std::path::PathBuf::from(path.trim());
    let want = format!(".{ext}");
    let has = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case(ext))
        .unwrap_or(false);
    if !has {
        let mut name = p
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("output")
            .to_string();
        name.push_str(&want);
        p.set_file_name(name);
    }
    p
}

// ---------------------------------------------------------------------------
// DOCX
// ---------------------------------------------------------------------------

const DOCX_CONTENT_TYPES: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
    r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">"#,
    r#"<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>"#,
    r#"<Default Extension="xml" ContentType="application/xml"/>"#,
    r#"<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>"#,
    r#"</Types>"#
);

const DOCX_RELS: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
    r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#,
    r#"<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>"#,
    r#"</Relationships>"#
);

/// 构造 `word/document.xml`：标题（居中加粗大字号）+ 普通段落（宋体小四号 ≈ sz 24）。
fn docx_document_xml(title: &str, paragraphs: &[String]) -> String {
    let mut body = String::new();
    if !title.trim().is_empty() {
        body.push_str(&format!(
            r#"<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="240"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr><w:t xml:space="preserve">{}</w:t></w:r></w:p>"#,
            xml_escape(title)
        ));
    }
    for p in paragraphs {
        body.push_str(&format!(
            r#"<w:p><w:r><w:rPr><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t xml:space="preserve">{}</w:t></w:r></w:p>"#,
            xml_escape(p)
        ));
    }
    format!(
        concat!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
            r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">"#,
            r#"<w:body>{}</w:body></w:document>"#
        ),
        body
    )
}

/// 生成 .docx 到指定路径，返回最终写入路径。
pub fn write_docx(path: &str, title: &str, paragraphs: &[String]) -> Result<String, AppError> {
    let out = normalize_out_path(path, "docx");
    let parts = vec![
        ("[Content_Types].xml", DOCX_CONTENT_TYPES.to_string()),
        ("_rels/.rels", DOCX_RELS.to_string()),
        (
            "word/document.xml",
            docx_document_xml(title, paragraphs),
        ),
    ];
    write_ooxml(&out, &parts)?;
    Ok(out.to_string_lossy().to_string())
}

/// IPC：根据 JSON 生成 .docx。
#[tauri::command]
pub fn office_write_docx(req: DocxRequest) -> Result<String, AppError> {
    write_docx(&req.path, &req.title, &req.paragraphs)
}

/// DOCX 生成请求（前端 camelCase）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocxRequest {
    /// 输出文件路径（.docx；无扩展名自动补）。
    pub path: String,
    /// 文档标题。
    #[serde(default)]
    pub title: String,
    /// 正文段落（逐段一行）。
    #[serde(default)]
    pub paragraphs: Vec<String>,
}

// ---------------------------------------------------------------------------
// XLSX
// ---------------------------------------------------------------------------

const XLSX_CONTENT_TYPES: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
    r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">"#,
    r#"<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>"#,
    r#"<Default Extension="xml" ContentType="application/xml"/>"#,
    r#"<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>"#,
    r#"<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>"#,
    r#"</Types>"#
);

const XLSX_RELS: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
    r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#,
    r#"<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>"#,
    r#"</Relationships>"#
);

const XLSX_WORKBOOK_RELS: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
    r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#,
    r#"<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>"#,
    r#"</Relationships>"#
);

/// 构造 `xl/workbook.xml`（单工作表）。
fn xlsx_workbook_xml(sheet_name: &str) -> String {
    let name = if sheet_name.trim().is_empty() {
        "Sheet1"
    } else {
        sheet_name.trim()
    };
    format!(
        concat!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
            r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" "#,
            r#"xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">"#,
            r#"<sheets><sheet name="{}" sheetId="1" r:id="rId1"/></sheets></workbook>"#
        ),
        xml_escape(name)
    )
}

/// 构造 `xl/worksheets/sheet1.xml`：二维表格，用 inlineStr 存字符串（免 sharedStrings 依赖）。
fn xlsx_sheet_xml(rows: &[Vec<String>]) -> String {
    let mut data = String::new();
    for (ri, row) in rows.iter().enumerate() {
        let r = ri + 1;
        data.push_str(&format!(r#"<row r="{r}">"#));
        for (ci, cell) in row.iter().enumerate() {
            if cell.trim().is_empty() {
                continue;
            }
            let ref_ = format!("{}{}", col_letter(ci), r);
            data.push_str(&format!(
                r#"<c r="{ref_}" t="inlineStr"><is><t xml:space="preserve">{}</t></is></c>"#,
                xml_escape(cell)
            ));
        }
        data.push_str("</row>");
    }
    format!(
        concat!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
            r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">"#,
            r#"<sheetData>{}</sheetData></worksheet>"#
        ),
        data
    )
}

/// 生成 .xlsx 到指定路径，返回最终写入路径。
pub fn write_xlsx(path: &str, sheet_name: &str, rows: &[Vec<String>]) -> Result<String, AppError> {
    let out = normalize_out_path(path, "xlsx");
    let parts = vec![
        ("[Content_Types].xml", XLSX_CONTENT_TYPES.to_string()),
        ("_rels/.rels", XLSX_RELS.to_string()),
        ("xl/workbook.xml", xlsx_workbook_xml(sheet_name)),
        ("xl/_rels/workbook.xml.rels", XLSX_WORKBOOK_RELS.to_string()),
        ("xl/worksheets/sheet1.xml", xlsx_sheet_xml(rows)),
    ];
    write_ooxml(&out, &parts)?;
    Ok(out.to_string_lossy().to_string())
}

/// IPC：根据 JSON 生成 .xlsx。
#[tauri::command]
pub fn office_write_xlsx(req: XlsxRequest) -> Result<String, AppError> {
    write_xlsx(&req.path, &req.sheet_name, &req.rows)
}

/// XLSX 生成请求（前端 camelCase）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxRequest {
    /// 输出文件路径（.xlsx；无扩展名自动补）。
    pub path: String,
    /// 工作表名（空则 "Sheet1"）。
    #[serde(default)]
    pub sheet_name: String,
    /// 二维表格单元格（第一行常作表头）。
    #[serde(default)]
    pub rows: Vec<Vec<String>>,
}

// ---------------------------------------------------------------------------
// PPTX
// ---------------------------------------------------------------------------
//
// pptx 最小合法集必须有：presentation + slideMaster + slideLayout + theme + slide。
// master/layout/theme 是固定骨架（常量），只有 slide 内容动态生成。

const PPTX_RELS: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
    r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#,
    r#"<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>"#,
    r#"</Relationships>"#
);

const PPTX_MASTER_XML: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
    r#"<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" "#,
    r#"xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" "#,
    r#"xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">"#,
    r#"<p:cSld><p:spTree>"#,
    r#"<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>"#,
    r#"</p:spTree></p:cSld>"#,
    r#"<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" "#,
    r#"accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>"#,
    r#"<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>"#,
    r#"</p:sldMaster>"#
);

const PPTX_MASTER_RELS: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
    r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#,
    r#"<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>"#,
    r#"<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>"#,
    r#"</Relationships>"#
);

const PPTX_LAYOUT_XML: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
    r#"<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" "#,
    r#"xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" "#,
    r#"xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">"#,
    r#"<p:cSld name="Blank"><p:spTree>"#,
    r#"<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>"#,
    r#"</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>"#
);

const PPTX_LAYOUT_RELS: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
    r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#,
    r#"<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>"#,
    r#"</Relationships>"#
);

const PPTX_THEME_XML: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
    r#"<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office Theme"><a:themeElements>"#,
    r#"<a:clrScheme name="Office">"#,
    r#"<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>"#,
    r#"<a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2>"#,
    r#"<a:accent1><a:srgbClr val="4F81BD"/></a:accent1><a:accent2><a:srgbClr val="C0504D"/></a:accent2>"#,
    r#"<a:accent3><a:srgbClr val="9BBB59"/></a:accent3><a:accent4><a:srgbClr val="8064A2"/></a:accent4>"#,
    r#"<a:accent5><a:srgbClr val="4BACC6"/></a:accent5><a:accent6><a:srgbClr val="F79646"/></a:accent6>"#,
    r#"<a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink>"#,
    r#"</a:clrScheme>"#,
    r#"<a:fontScheme name="Office">"#,
    r#"<a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>"#,
    r#"<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>"#,
    r#"</a:fontScheme>"#,
    r#"<a:fmtScheme name="Office">"#,
    r#"<a:fillStyleLst>"#,
    r#"<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>"#,
    r#"</a:fillStyleLst>"#,
    r#"<a:lnStyleLst>"#,
    r#"<a:ln w="9525" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>"#,
    r#"<a:ln w="25400" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>"#,
    r#"<a:ln w="38100" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>"#,
    r#"</a:lnStyleLst>"#,
    r#"<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>"#,
    r#"<a:bgFillStyleLst>"#,
    r#"<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>"#,
    r#"</a:bgFillStyleLst>"#,
    r#"</a:fmtScheme></a:themeElements></a:theme>"#
);

/// pptx 的 `[Content_Types].xml`（每个 slide 需 Override）。
fn pptx_content_types(n: usize) -> String {
    let mut overrides = String::new();
    for i in 1..=n {
        overrides.push_str(&format!(
            r#"<Override PartName="/ppt/slides/slide{i}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>"#
        ));
    }
    format!(
        concat!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
            r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">"#,
            r#"<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>"#,
            r#"<Default Extension="xml" ContentType="application/xml"/>"#,
            r#"<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>"#,
            r#"<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>"#,
            r#"<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>"#,
            r#"<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>"#,
            r#"{}"#,
            r#"</Types>"#
        ),
        overrides
    )
}

/// `ppt/presentation.xml`：16:9 尺寸 + 引用 master + 每页 sldId。
fn pptx_presentation_xml(n: usize) -> String {
    let mut ids = String::new();
    for i in 1..=n {
        let rid = i + 1; // rId1 给 master，slide 从 rId2 起
        ids.push_str(&format!(r#"<p:sldId id="{}" r:id="rId{rid}"/>"#, 255 + i));
    }
    format!(
        concat!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
            r#"<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" "#,
            r#"xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" "#,
            r#"xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">"#,
            r#"<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>"#,
            r#"<p:sldIdLst>{}</p:sldIdLst>"#,
            r#"<p:sldSz cx="12192000" cy="6858000" type="screen16x9"/>"#,
            r#"<p:notesSz cx="6858000" cy="9144000"/></p:presentation>"#
        ),
        ids
    )
}

/// `ppt/_rels/presentation.xml.rels`：master + 每页 slide。
fn pptx_presentation_rels(n: usize) -> String {
    let mut rels = String::new();
    rels.push_str(r#"<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>"#);
    for i in 1..=n {
        rels.push_str(&format!(
            r#"<Relationship Id="rId{}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide{i}.xml"/>"#,
            i + 1
        ));
    }
    format!(
        concat!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
            r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{}"#,
            r#"</Relationships>"#
        ),
        rels
    )
}

const PPTX_SLIDE_RELS: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
    r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#,
    r#"<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>"#,
    r#"</Relationships>"#
);

/// 单页 slide：标题框 + 要点框（bullet）。
fn pptx_slide_xml(title: &str, bullets: &[String]) -> String {
    let mut body = String::new();
    for b in bullets {
        body.push_str(&format!(
            r#"<a:p><a:pPr><a:buChar char="•"/></a:pPr><a:r><a:rPr lang="zh-CN" altLang="en-US" sz="2000"/><a:t>{}</a:t></a:r></a:p>"#,
            xml_escape(b)
        ));
    }
    format!(
        concat!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
            r#"<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" "#,
            r#"xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" "#,
            r#"xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>"#,
            r#"<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>"#,
            r#"<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>"#,
            r#"<p:spPr><a:xfrm><a:off x="457200" y="274638"/><a:ext cx="11277600" cy="1143000"/></a:xfrm>"#,
            r#"<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>"#,
            r#"<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" altLang="en-US" sz="3200" b="1"/><a:t>{0}</a:t></a:r></a:p></p:txBody></p:sp>"#,
            r#"<p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr>"#,
            r#"<p:spPr><a:xfrm><a:off x="457200" y="1600200"/><a:ext cx="11277600" cy="4525963"/></a:xfrm>"#,
            r#"<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>"#,
            r#"<p:txBody><a:bodyPr/><a:lstStyle/>{1}</p:txBody></p:sp>"#,
            r#"</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>"#
        ),
        xml_escape(title),
        body
    )
}

/// 生成 .pptx 到指定路径，返回最终写入路径。`slides` 为空时补一页空白，避免 0 页非法。
pub fn write_pptx(path: &str, slides: &[PptxSlide]) -> Result<String, AppError> {
    let out = normalize_out_path(path, "pptx");
    let n = slides.len().max(1);
    let mut parts: Vec<(&str, String)> = vec![
        ("[Content_Types].xml", pptx_content_types(n)),
        ("_rels/.rels", PPTX_RELS.to_string()),
        ("ppt/presentation.xml", pptx_presentation_xml(n)),
        ("ppt/_rels/presentation.xml.rels", pptx_presentation_rels(n)),
        ("ppt/slideMasters/slideMaster1.xml", PPTX_MASTER_XML.to_string()),
        ("ppt/slideMasters/_rels/slideMaster1.xml.rels", PPTX_MASTER_RELS.to_string()),
        ("ppt/slideLayouts/slideLayout1.xml", PPTX_LAYOUT_XML.to_string()),
        ("ppt/slideLayouts/_rels/slideLayout1.xml.rels", PPTX_LAYOUT_RELS.to_string()),
        ("ppt/theme/theme1.xml", PPTX_THEME_XML.to_string()),
    ];
    // 动态 part 名需要存活到封包，先把名字放进 Vec<String>，再借出 &str。
    let mut dynamic: Vec<(String, String)> = Vec::new();
    for i in 1..=n {
        let slide = slides.get(i - 1);
        let (title, bullets): (String, Vec<String>) = match slide {
            Some(s) => (s.title.clone(), s.bullets.clone()),
            None => (format!("第 {i} 页"), vec![]),
        };
        dynamic.push((format!("ppt/slides/slide{i}.xml"), pptx_slide_xml(&title, &bullets)));
        dynamic.push((
            format!("ppt/slides/_rels/slide{i}.xml.rels"),
            PPTX_SLIDE_RELS.to_string(),
        ));
    }
    for (name, content) in &dynamic {
        parts.push((name.as_str(), content.clone()));
    }
    write_ooxml(&out, &parts)?;
    Ok(out.to_string_lossy().to_string())
}

/// IPC：根据 JSON 生成 .pptx。
#[tauri::command]
pub fn office_write_pptx(req: PptxRequest) -> Result<String, AppError> {
    write_pptx(&req.path, &req.slides)
}

/// PPTX 生成请求（前端 camelCase）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PptxRequest {
    /// 输出文件路径（.pptx；无扩展名自动补）。
    pub path: String,
    /// 幻灯片列表（空则生成一页空白）。
    #[serde(default)]
    pub slides: Vec<PptxSlide>,
}

/// 单页幻灯片：标题 + 要点。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PptxSlide {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub bullets: Vec<String>,
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn tmp_path(name: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("wte-office-test-{nanos}"));
        dir.join(name)
    }

    /// 读回 ZIP 中某个 part 的文本内容。
    fn read_part(path: &std::path::Path, want: &str) -> Option<String> {
        let file = std::fs::File::open(path).ok()?;
        let mut zip = zip::ZipArchive::new(file).ok()?;
        let mut f = zip.by_name(want).ok()?;
        let mut s = String::new();
        f.read_to_string(&mut s).ok()?;
        Some(s)
    }

    #[test]
    fn xml_escape_covers_specials() {
        assert_eq!(xml_escape("a&b<c>d\"e'f"), "a&amp;b&lt;c&gt;d&quot;e&apos;f");
        assert_eq!(xml_escape("纯中文"), "纯中文");
    }

    #[test]
    fn col_letter_maps_correctly() {
        assert_eq!(col_letter(0), "A");
        assert_eq!(col_letter(25), "Z");
        assert_eq!(col_letter(26), "AA");
        assert_eq!(col_letter(27), "AB");
    }

    #[test]
    fn docx_is_valid_zip_with_expected_parts_and_text() {
        let path = tmp_path("报告.docx");
        let out = write_docx(
            path.to_str().unwrap(),
            "季度总结",
            &["第一段：营收增长".to_string(), "第二段：成本下降".to_string()],
        )
        .expect("docx 生成应成功");
        let p = std::path::Path::new(&out);
        assert!(p.exists(), "生成文件应存在");
        // 必需 part 齐全
        assert!(read_part(p, "[Content_Types].xml").is_some());
        assert!(read_part(p, "_rels/.rels").is_some());
        let doc = read_part(p, "word/document.xml").expect("document.xml 应存在");
        // 内容正确写入
        assert!(doc.contains("季度总结"), "标题应写入");
        assert!(doc.contains("第一段：营收增长"), "段落应写入");
        // XML 结构闭合
        assert!(doc.contains("<w:body>") && doc.contains("</w:body>"));
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn docx_normalizes_extension() {
        let path = tmp_path("无扩展名报告");
        let out = write_docx(path.to_str().unwrap(), "T", &[]).expect("应成功");
        assert!(out.ends_with(".docx"), "应自动补 .docx 扩展名，实际={out}");
        let _ = std::fs::remove_dir_all(std::path::Path::new(&out).parent().unwrap());
    }

    #[test]
    fn xlsx_is_valid_zip_with_cells() {
        let path = tmp_path("数据.xlsx");
        let out = write_xlsx(
            path.to_str().unwrap(),
            "汇总",
            &[
                vec!["月份".to_string(), "收入".to_string()],
                vec!["一月".to_string(), "1000".to_string()],
            ],
        )
        .expect("xlsx 生成应成功");
        let p = std::path::Path::new(&out);
        assert!(p.exists());
        let wb = read_part(p, "xl/workbook.xml").expect("workbook.xml 应存在");
        assert!(wb.contains("汇总"), "工作表名应写入");
        let sheet = read_part(p, "xl/worksheets/sheet1.xml").expect("sheet1.xml 应存在");
        // 单元格引用 + 内容
        assert!(sheet.contains(r#"r="A1""#), "A1 应存在");
        assert!(sheet.contains(r#"r="B1""#), "B1 应存在");
        assert!(sheet.contains("月份") && sheet.contains("1000"));
        assert!(sheet.contains(r#"t="inlineStr""#));
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn xlsx_escapes_special_chars_in_cells() {
        let path = tmp_path("转义.xlsx");
        let out = write_xlsx(
            path.to_str().unwrap(),
            "S",
            &[vec!["<a&b>".to_string()]],
        )
        .expect("应成功");
        let sheet = read_part(std::path::Path::new(&out), "xl/worksheets/sheet1.xml").unwrap();
        assert!(sheet.contains("&lt;a&amp;b&gt;"), "特殊字符应转义");
        let _ = std::fs::remove_dir_all(std::path::Path::new(&out).parent().unwrap());
    }

    #[test]
    fn pptx_is_valid_zip_with_master_layout_theme_and_slides() {
        let path = tmp_path("演示.pptx");
        let out = write_pptx(
            path.to_str().unwrap(),
            &[
                PptxSlide {
                    title: "封页".to_string(),
                    bullets: vec!["要点一".to_string(), "要点二".to_string()],
                },
                PptxSlide {
                    title: "结论".to_string(),
                    bullets: vec!["完成".to_string()],
                },
            ],
        )
        .expect("pptx 生成应成功");
        let p = std::path::Path::new(&out);
        assert!(p.exists());
        // 骨架 part 齐全（presentation/master/layout/theme/slides）
        for part in [
            "[Content_Types].xml",
            "_rels/.rels",
            "ppt/presentation.xml",
            "ppt/_rels/presentation.xml.rels",
            "ppt/slideMasters/slideMaster1.xml",
            "ppt/slideLayouts/slideLayout1.xml",
            "ppt/theme/theme1.xml",
            "ppt/slides/slide1.xml",
            "ppt/slides/slide2.xml",
        ] {
            assert!(read_part(p, part).is_some(), "缺 part: {part}");
        }
        let pres = read_part(p, "ppt/presentation.xml").unwrap();
        assert!(pres.contains(r#"<p:sldId id="256""#), "第 1 页 sldId 应存在");
        assert!(pres.contains(r#"<p:sldId id="257""#), "第 2 页 sldId 应存在");
        let s1 = read_part(p, "ppt/slides/slide1.xml").unwrap();
        assert!(s1.contains("封页") && s1.contains("要点一"), "第 1 页内容应写入");
        let s2 = read_part(p, "ppt/slides/slide2.xml").unwrap();
        assert!(s2.contains("结论"), "第 2 页标题应写入");
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn pptx_empty_slides_still_valid_one_page() {
        let path = tmp_path("空.pptx");
        let out = write_pptx(path.to_str().unwrap(), &[]).expect("应成功");
        let p = std::path::Path::new(&out);
        assert!(
            read_part(p, "ppt/slides/slide1.xml").is_some(),
            "空输入应补一页，避免 0 页非法"
        );
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
    }

    /// 人工回归：生成三类样本到临时目录，供人工用 Office/WPS 真正打开验证。
    /// 默认忽略；跑 `cargo test office_kit::emit_samples_for_verification -- --ignored --nocapture`。
    #[test]
    #[ignore]
    fn emit_samples_for_verification() {
        let dir = std::env::temp_dir().join("wte-office-samples");
        let _ = std::fs::create_dir_all(&dir);
        let docx = write_docx(
            dir.join("sample.docx").to_str().unwrap(),
            "WebToExe 生成文档",
            &[
                "这是纯库生成的 Word 文档，零 WPS 依赖。".to_string(),
                "第二段：验证中文与标点。".to_string(),
            ],
        )
        .unwrap();
        let xlsx = write_xlsx(
            dir.join("sample.xlsx").to_str().unwrap(),
            "数据",
            &[
                vec!["姓名".to_string(), "分数".to_string()],
                vec!["张三".to_string(), "95".to_string()],
                vec!["李四".to_string(), "88".to_string()],
            ],
        )
        .unwrap();
        let pptx = write_pptx(
            dir.join("sample.pptx").to_str().unwrap(),
            &[
                PptxSlide {
                    title: "演示标题".to_string(),
                    bullets: vec!["第一点".to_string(), "第二点".to_string()],
                },
                PptxSlide {
                    title: "第二页".to_string(),
                    bullets: vec!["结论".to_string()],
                },
            ],
        )
        .unwrap();
        println!("DOCX={docx}");
        println!("XLSX={xlsx}");
        println!("PPTX={pptx}");
    }
}
