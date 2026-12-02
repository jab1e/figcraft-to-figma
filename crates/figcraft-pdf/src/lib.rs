//! FigCraft Native PDF Validation, Merging (`lopdf`), and Atomic Local Publication.

use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
};

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use chrono::Local;
use figcraft_bridge::BridgeClient;
use lopdf::{Bookmark, Document, Object, ObjectId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::Builder;
use thiserror::Error;

pub const CHUNK_SIZE_BYTES: usize = 16 * 1024;
pub const MAX_DECK_PDF_BYTES: usize = 50 * 1024 * 1024;
const TARGET_ASPECT_RATIO: f64 = 16.0 / 9.0;
const ASPECT_RATIO_TOLERANCE: f64 = 0.05;

#[derive(Debug, Error)]
pub enum PdfError {
    #[error("Bridge error: {0}")]
    Bridge(#[from] figcraft_bridge::BridgeError),
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
    #[error("PDF error: {0}")]
    Pdf(String),
    #[error("Invalid parameter: {0}")]
    InvalidParam(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct PageDimensions {
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone)]
pub struct SlidePdfInput {
    pub slide_id: String,
    pub pdf_bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct MergedPdfResult {
    pub merged_bytes: Vec<u8>,
    pub page_count: usize,
    pub page_dimensions: Vec<PageDimensions>,
    pub sha256: String,
}

pub fn assert_pdf_signature_and_eof(bytes: &[u8], label: &str) -> Result<(), PdfError> {
    if bytes.is_empty() {
        return Err(PdfError::Pdf(format!("{label} is empty (0 bytes).")));
    }
    if bytes.len() < 5 || &bytes[..5] != b"%PDF-" {
        return Err(PdfError::Pdf(format!("{label} failed PDF signature check (missing \"%PDF-\" header).")));
    }
    let tail_start = bytes.len().saturating_sub(1024);
    let tail = String::from_utf8_lossy(&bytes[tail_start..]);
    if !tail.contains("%%EOF") {
        return Err(PdfError::Pdf(format!("{label} failed PDF EOF validation (missing \"%%EOF\" marker).")));
    }
    Ok(())
}

fn extract_page_dimensions(doc: &Document, page_id: ObjectId, label: &str) -> Result<PageDimensions, PdfError> {
    let page_dict = doc
        .get_dictionary(page_id)
        .map_err(|e| PdfError::Pdf(format!("{label}: missing page dictionary: {e}")))?;

    let media_box = page_dict
        .get(b"MediaBox")
        .or_else(|_| page_dict.get(b"CropBox"))
        .map_err(|_| PdfError::Pdf(format!("{label}: missing MediaBox")))?;

    let arr = match media_box {
        Object::Array(a) if a.len() == 4 => a,
        Object::Reference(r) => match doc.get_object(*r) {
            Ok(Object::Array(a)) if a.len() == 4 => a,
            _ => return Err(PdfError::Pdf(format!("{label}: invalid MediaBox reference"))),
        },
        _ => return Err(PdfError::Pdf(format!("{label}: invalid MediaBox"))),
    };

    let num = |obj: &Object| -> Result<f64, PdfError> {
        match obj {
            Object::Integer(i) => Ok(*i as f64),
            Object::Real(f) => Ok(*f as f64),
            _ => Err(PdfError::Pdf(format!("{label}: non-numeric MediaBox coordinate"))),
        }
    };

    let x0 = num(&arr[0])?;
    let y0 = num(&arr[1])?;
    let x1 = num(&arr[2])?;
    let y1 = num(&arr[3])?;
    let width = (x1 - x0).abs();
    let height = (y1 - y0).abs();

    if !(width > 0.0 && height > 0.0) {
        return Err(PdfError::Pdf(format!("{label}: invalid dimensions ({width}x{height})")));
    }
    let ratio = width / height;
    if (ratio - TARGET_ASPECT_RATIO).abs() > ASPECT_RATIO_TOLERANCE {
        return Err(PdfError::Pdf(format!(
            "{label}: dimensions ({width:.2}x{height:.2}, ratio {ratio:.3}) do not match 16:9 aspect ratio."
        )));
    }
    Ok(PageDimensions { width, height })
}

pub fn validate_single_slide_pdf(bytes: &[u8], slide_id: &str) -> Result<PageDimensions, PdfError> {
    let label = format!("Slide {slide_id} PDF");
    assert_pdf_signature_and_eof(bytes, &label)?;

    let doc = Document::load_mem(bytes).map_err(|e| PdfError::Pdf(format!("{label} is corrupted: {e}")))?;
    let pages = doc.get_pages();
    if pages.len() != 1 {
        return Err(PdfError::Pdf(format!(
            "{label} has {} pages (expected exactly 1 page per native SLIDE).",
            pages.len()
        )));
    }

    let (_, &page_id) = pages.iter().next().unwrap();
    extract_page_dimensions(&doc, page_id, &label)
}

/// Merge validated 1-page Slide PDFs using `lopdf` object copying (no rasterization).
pub fn merge_slide_pdfs(slides: &[SlidePdfInput]) -> Result<MergedPdfResult, PdfError> {
    if slides.is_empty() {
        return Err(PdfError::Pdf("Cannot merge PDFs: no Slide PDFs provided.".into()));
    }

    let mut page_dimensions = Vec::with_capacity(slides.len());
    let mut loaded_docs = Vec::with_capacity(slides.len());

    for entry in slides {
        let dims = validate_single_slide_pdf(&entry.pdf_bytes, &entry.slide_id)?;
        page_dimensions.push(dims);
        let doc = Document::load_mem(&entry.pdf_bytes)
            .map_err(|e| PdfError::Pdf(format!("Failed to reload Slide {} PDF: {e}", entry.slide_id)))?;
        loaded_docs.push(doc);
    }

    let mut max_id = 1u32;
    let mut documents_pages: BTreeMap<ObjectId, Object> = BTreeMap::new();
    let mut documents_objects: BTreeMap<ObjectId, Object> = BTreeMap::new();
    let mut merged = Document::with_version("1.7");

    for mut doc in loaded_docs {
        doc.renumber_objects_with(max_id);
        max_id = doc.max_id + 1;
        for (_, object_id) in doc.get_pages() {
            if let Ok(obj) = doc.get_object(object_id) {
                documents_pages.insert(object_id, obj.clone());
            }
        }
        documents_objects.extend(doc.objects);
    }

    let mut catalog_object: Option<(ObjectId, Object)> = None;
    let mut pages_object: Option<(ObjectId, Object)> = None;

    for (object_id, object) in documents_objects {
        match object.type_name().unwrap_or(b"") {
            b"Catalog" => {
                if catalog_object.is_none() {
                    catalog_object = Some((object_id, object));
                }
            }
            b"Pages" => {
                if let Ok(dictionary) = object.as_dict() {
                    let mut dictionary = dictionary.clone();
                    if let Some((_, ref existing)) = pages_object
                        && let Ok(old_dict) = existing.as_dict()
                    {
                        dictionary.extend(old_dict);
                    }
                    pages_object = Some((pages_object.map(|(id, _)| id).unwrap_or(object_id), Object::Dictionary(dictionary)));
                }
            }
            b"Page" | b"Outlines" | b"Outline" => {}
            _ => {
                merged.objects.insert(object_id, object);
            }
        }
    }

    let Some((pages_id, pages_obj)) = pages_object else {
        return Err(PdfError::Pdf("Pages root missing during PDF merge".into()));
    };

    for (object_id, object) in &documents_pages {
        if let Ok(dict) = object.as_dict() {
            let mut dict = dict.clone();
            dict.set("Parent", pages_id);
            merged.objects.insert(*object_id, Object::Dictionary(dict));
        }
    }

    if let Ok(dict) = pages_obj.as_dict() {
        let mut dict = dict.clone();
        dict.set("Count", documents_pages.len() as u32);
        dict.set(
            "Kids",
            documents_pages
                .keys()
                .map(|&id| Object::Reference(id))
                .collect::<Vec<_>>(),
        );
        merged.objects.insert(pages_id, Object::Dictionary(dict));
    }

    let Some((catalog_id, catalog_obj)) = catalog_object else {
        return Err(PdfError::Pdf("Catalog root missing during PDF merge".into()));
    };
    if let Ok(dict) = catalog_obj.as_dict() {
        let mut dict = dict.clone();
        dict.set("Pages", pages_id);
        dict.remove(b"Outlines");
        merged.objects.insert(catalog_id, Object::Dictionary(dict));
    }

    merged.trailer.set("Root", catalog_id);
    merged.max_id = merged.objects.keys().map(|&(id, _)| id).max().unwrap_or(0);
    merged.renumber_objects();
    merged.adjust_zero_pages();
    if let Some(n) = merged.build_outline() {
        let _ = n;
    } else {
        let _ = Bookmark::new("".to_string(), [0.0, 0.0, 0.0], 0, (0, 0));
    }
    merged.compress();

    let mut out = Vec::new();
    merged
        .save_to(&mut out)
        .map_err(|e| PdfError::Pdf(format!("Failed to serialize merged PDF: {e}")))?;

    assert_pdf_signature_and_eof(&out, "Merged presentation PDF")?;

    let verified = Document::load_mem(&out).map_err(|e| PdfError::Pdf(format!("Merged PDF failed reload: {e}")))?;
    let final_count = verified.get_pages().len();
    if final_count != slides.len() {
        return Err(PdfError::Pdf(format!(
            "Merged PDF page count ({final_count}) does not match exported Slide count ({}).",
            slides.len()
        )));
    }

    let mut hasher = Sha256::new();
    hasher.update(&out);
    let sha256 = format!("{:x}", hasher.finalize());

    Ok(MergedPdfResult {
        merged_bytes: out,
        page_count: final_count,
        page_dimensions,
        sha256,
    })
}

pub fn sanitize_output_filename(raw: Option<&str>) -> Result<String, PdfError> {
    let Some(r) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        let ts = Local::now().format("%Y%m%d-%H%M%S");
        return Ok(format!("figcraft-presentation-{ts}.pdf"));
    };

    if r.contains("..") {
        return Err(PdfError::InvalidParam(format!("Invalid filename \"{r}\": path traversal (\"..\") not allowed.")));
    }
    if Path::new(r).is_absolute() || r.contains('/') || r.contains('\\') {
        return Err(PdfError::InvalidParam(format!("Invalid filename \"{r}\": directory separators not allowed.")));
    }
    if r.chars().any(|c| matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || (c as u32) <= 0x1f) {
        return Err(PdfError::InvalidParam(format!("Invalid filename \"{r}\": unsupported characters.")));
    }

    let stem = if r.to_ascii_lowercase().ends_with(".pdf") {
        &r[..r.len() - 4]
    } else {
        r
    };
    let clean_stem = stem.trim().trim_end_matches('.');
    let reserved = matches!(
        clean_stem.to_ascii_lowercase().as_str(),
        "con" | "prn" | "aux" | "nul" | "com1" | "com2" | "com3" | "com4" | "com5" | "com6" | "com7" | "com8" | "com9"
            | "lpt1" | "lpt2" | "lpt3" | "lpt4" | "lpt5" | "lpt6" | "lpt7" | "lpt8" | "lpt9"
    );
    if clean_stem.is_empty() || reserved {
        return Err(PdfError::InvalidParam(format!("Invalid filename \"{r}\": empty or reserved name.")));
    }

    Ok(format!("{clean_stem}.pdf"))
}

pub fn default_export_dir() -> PathBuf {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join("Downloads").join("FigCraft Exports")
}

fn resolve_collision_safe_path(dir: &Path, filename: &str) -> (PathBuf, String) {
    let path = Path::new(filename);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("export");
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("pdf");

    let mut candidate_name = filename.to_string();
    let mut candidate_path = dir.join(&candidate_name);
    let mut suffix = 1usize;

    while candidate_path.exists() {
        candidate_name = format!("{stem}-{suffix}.{ext}");
        candidate_path = dir.join(&candidate_name);
        suffix += 1;
    }
    (candidate_path, candidate_name)
}

pub async fn export_to_file(
    bridge: &BridgeClient,
    node_id: &str,
    filename: Option<&str>,
    include_skipped_slides: bool,
    output_dir: Option<&Path>,
) -> Result<Value, PdfError> {
    let safe_filename = sanitize_output_filename(filename)?;
    let out_dir = output_dir.map(PathBuf::from).unwrap_or_else(default_export_dir);
    fs::create_dir_all(&out_dir)?;

    let resolved = bridge
        .request(
            "export_resolve_targets",
            json!({ "nodeId": node_id, "includeSkippedSlides": include_skipped_slides }),
            Some(15_000),
        )
        .await?;

    let target_node_id = resolved["targetNodeId"].as_str().unwrap_or(node_id).to_string();
    let target_node_type = resolved["targetNodeType"].as_str().unwrap_or("SLIDE_GRID").to_string();
    let slides = resolved["slidesToExport"]
        .as_array()
        .ok_or_else(|| PdfError::Pdf("export_resolve_targets returned no slidesToExport".into()))?;
    if slides.is_empty() {
        return Err(PdfError::Pdf("No exportable slides found.".into()));
    }

    let skipped_ids: Vec<String> = resolved["skippedSlideIds"]
        .as_array()
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let mut slide_inputs = Vec::with_capacity(slides.len());
    let mut per_slide_summary = Vec::with_capacity(slides.len());
    let mut exported_ids = Vec::with_capacity(slides.len());
    let mut total_raw_bytes = 0usize;

    for (idx, slide) in slides.iter().enumerate() {
        let slide_id = slide["id"].as_str().unwrap_or_default().to_string();
        let slide_name = slide["name"].as_str().unwrap_or("").to_string();
        let row_index = slide["rowIndex"].as_u64().unwrap_or(0);
        let col_index = slide["colIndex"].as_u64().unwrap_or(idx as u64);

        let start = bridge
            .request(
                "export_file_start",
                json!({ "nodeId": slide_id, "format": "PDF" }),
                Some(60_000),
            )
            .await?;

        let transfer_id = start["transferId"]
            .as_str()
            .ok_or_else(|| PdfError::Pdf("Missing transferId".into()))?
            .to_string();
        let byte_length = start["byteLength"].as_u64().unwrap_or(0) as usize;

        if byte_length == 0 || total_raw_bytes + byte_length > MAX_DECK_PDF_BYTES {
            let _ = bridge
                .request("export_file_release", json!({ "transferId": transfer_id }), Some(10_000))
                .await;
            return Err(PdfError::Pdf(format!(
                "Slide {slide_id} PDF size ({byte_length} bytes) invalid or exceeds 50 MiB deck limit."
            )));
        }

        let mut buf = Vec::with_capacity(byte_length);
        let transfer_res: Result<(), PdfError> = async {
            let mut offset = 0usize;
            while offset < byte_length {
                let chunk = bridge
                    .request(
                        "export_file_chunk",
                        json!({ "transferId": transfer_id, "offset": offset, "chunkSize": CHUNK_SIZE_BYTES }),
                        Some(30_000),
                    )
                    .await?;
                let c_offset = chunk["offset"].as_u64().unwrap_or(u64::MAX) as usize;
                let c_count = chunk["byteCount"].as_u64().unwrap_or(0) as usize;
                let c_next = chunk["nextOffset"].as_u64().unwrap_or(0) as usize;
                let b64 = chunk["base64"].as_str().unwrap_or("");
                if c_offset != offset || c_count == 0 || c_next != offset + c_count {
                    return Err(PdfError::Pdf(format!("Invalid chunk offsets for slide {slide_id}")));
                }
                let decoded = BASE64
                    .decode(b64)
                    .map_err(|e| PdfError::Pdf(format!("Invalid base64 chunk: {e}")))?;
                if decoded.len() != c_count {
                    return Err(PdfError::Pdf("Decoded chunk length mismatch".into()));
                }
                buf.extend_from_slice(&decoded);
                offset = c_next;
            }
            Ok(())
        }
        .await;

        let _ = bridge
            .request("export_file_release", json!({ "transferId": transfer_id }), Some(10_000))
            .await;
        transfer_res?;

        let dims = validate_single_slide_pdf(&buf, &slide_id)?;
        total_raw_bytes += buf.len();
        exported_ids.push(slide_id.clone());
        per_slide_summary.push(json!({
            "slideId": slide_id,
            "name": slide_name,
            "rowIndex": row_index,
            "colIndex": col_index,
            "pageNumber": idx + 1,
            "bytes": buf.len(),
            "pageDimensions": dims,
        }));
        slide_inputs.push(SlidePdfInput {
            slide_id,
            pdf_bytes: buf,
        });
    }

    let merged = merge_slide_pdfs(&slide_inputs)?;
    let (final_path, final_name) = resolve_collision_safe_path(&out_dir, &safe_filename);

    let mut tmp = Builder::new().prefix(".figcraft-tmp-").suffix(".pdf").tempfile_in(&out_dir)?;
    tmp.write_all(&merged.merged_bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(&final_path)
        .map_err(|e| PdfError::Io(e.error))?;

    Ok(json!({
        "ok": true,
        "outputPath": final_path.to_string_lossy(),
        "filePath": final_path.to_string_lossy(),
        "filename": final_name,
        "format": "PDF",
        "targetNodeId": target_node_id,
        "targetNodeType": target_node_type,
        "slideCount": exported_ids.len(),
        "exportedSlideIds": exported_ids,
        "skippedSlideIds": skipped_ids,
        "pageCount": merged.page_count,
        "pageCountVerified": true,
        "totalBytes": merged.merged_bytes.len(),
        "bytesWritten": merged.merged_bytes.len(),
        "sha256": merged.sha256,
        "pdfHeaderValid": true,
        "pdfEofValid": true,
        "pageDimensions": merged.page_dimensions,
        "perSlideExportSummary": per_slide_summary,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::{Stream, content::{Content, Operation}, dictionary};

    fn make_test_slide_pdf(label: &str, width: f64, height: f64) -> Vec<u8> {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let content = Content {
            operations: vec![
                Operation::new("BT", vec![]),
                Operation::new("Tf", vec!["F1".into(), 24.into()]),
                Operation::new("Td", vec![100.into(), 100.into()]),
                Operation::new("Tj", vec![Object::string_literal(label)]),
                Operation::new("ET", vec![]),
            ],
        };
        let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode().unwrap()));
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), width.into(), height.into()],
            "Contents" => content_id,
        });
        let pages = dictionary! {
            "Type" => "Pages",
            "Kids" => vec![page_id.into()],
            "Count" => 1,
        };
        doc.objects.insert(pages_id, Object::Dictionary(pages));
        let catalog_id = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        doc.trailer.set("Root", catalog_id);
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    #[test]
    fn validates_and_merges_two_16_by_9_pdfs_in_order() {
        let p1 = make_test_slide_pdf("Slide 1", 1920.0, 1080.0);
        let p2 = make_test_slide_pdf("Slide 2", 1920.0, 1080.0);

        let merged = merge_slide_pdfs(&[
            SlidePdfInput { slide_id: "2:42".into(), pdf_bytes: p1 },
            SlidePdfInput { slide_id: "7:100".into(), pdf_bytes: p2 },
        ])
        .expect("merge should succeed");

        assert_eq!(merged.page_count, 2);
        assert_eq!(merged.page_dimensions.len(), 2);
        assert!(merged.merged_bytes.starts_with(b"%PDF-"));

        let reloaded = Document::load_mem(&merged.merged_bytes).unwrap();
        assert_eq!(reloaded.get_pages().len(), 2);
    }

    #[test]
    fn rejects_non_16_by_9_and_path_traversal() {
        let sq = make_test_slide_pdf("Square", 1000.0, 1000.0);
        assert!(validate_single_slide_pdf(&sq, "1:1").is_err());
        assert!(sanitize_output_filename(Some("../evil.pdf")).is_err());
        assert!(sanitize_output_filename(Some("CON.pdf")).is_err());
    }
}
