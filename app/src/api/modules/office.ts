// office 桥：纯库 Office 文档生成（docx / xlsx / pptx）——不依赖本机 WPS / Office。
// 采用 OOXML（ZIP + XML）由 Rust 侧 `office_kit` 生成，零宿主依赖、开箱即用。
import { invoke } from "@tauri-apps/api/core";

/** DOCX 生成请求（Rust `office_write_docx`）。 */
export interface DocxRequest {
  /** 输出文件路径（.docx；无扩展名自动补）。 */
  path: string;
  /** 文档标题。 */
  title?: string;
  /** 正文段落（逐段一行）。 */
  paragraphs?: string[];
}

/** XLSX 生成请求（Rust `office_write_xlsx`）。 */
export interface XlsxRequest {
  /** 输出文件路径（.xlsx；无扩展名自动补）。 */
  path: string;
  /** 工作表名（空则 "Sheet1"）。 */
  sheetName?: string;
  /** 二维表格单元格（第一行常作表头）。 */
  rows?: string[][];
}

/** 单页幻灯片：标题 + 要点。 */
export interface PptxSlide {
  title?: string;
  bullets?: string[];
}

/** PPTX 生成请求（Rust `office_write_pptx`）。 */
export interface PptxRequest {
  /** 输出文件路径（.pptx；无扩展名自动补）。 */
  path: string;
  /** 幻灯片列表（空则生成一页空白）。 */
  slides?: PptxSlide[];
}

export const officeApi = {
  /** 生成 .docx（纯库，无需 WPS/Office），返回最终写入路径。 */
  writeDocx: (req: DocxRequest) => invoke<string>("office_write_docx", { req }),
  /** 生成 .xlsx（纯库，无需 WPS/Office），返回最终写入路径。 */
  writeXlsx: (req: XlsxRequest) => invoke<string>("office_write_xlsx", { req }),
  /** 生成 .pptx（纯库，无需 WPS/Office），返回最终写入路径。 */
  writePptx: (req: PptxRequest) => invoke<string>("office_write_pptx", { req }),
  /** 原生读取 .xlsx 第一张工作表 → 二维表格（纯库，无需 markitdown）。 */
  readXlsx: (path: string) => invoke<string[][]>("office_read_xlsx", { path }),
  /** 原生读取 .pptx → 每页文本行（纯库，无需 markitdown）。 */
  readPptx: (path: string) => invoke<string[][]>("office_read_pptx", { path }),
  /** 纯 Rust 抽取 PDF 文本（无需 poppler/pdftotext；扫描版返回空串）。 */
  readPdf: (path: string) => invoke<string>("pdf_read_text", { path }),
};
