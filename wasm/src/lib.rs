use wasm_bindgen::prelude::*;
use serde::{Serialize, Deserialize};

const MAX_ALIGN_QUERY_LEN: usize = 10_000;
const MAX_ALIGN_REF_LEN: usize = 100_000;
const MAX_ALIGN_MATRIX_CELLS: usize = 50_000_000;
const MAX_PARSE_SIZE: usize = 512 * 1024 * 1024;
const MAX_PILEUP_REGION: usize = 10_000_000;
const BAM_MAGIC: [u8; 4] = [0x42, 0x41, 0x4D, 0x01];
const CRAM_MAGIC: [u8; 4] = [0x43, 0x52, 0x41, 0x4D];

#[derive(Serialize, Deserialize, Clone, Copy, Debug)]
pub struct AlignmentResult {
    pub score: i32,
    pub query_start: usize,
    pub query_end: usize,
    pub ref_start: usize,
    pub ref_end: usize,
    pub identity: f32,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct AlignmentRegion {
    pub query_pos: usize,
    pub ref_pos: usize,
    pub matches: u32,
    pub mismatches: u32,
    pub insertions: u32,
    pub deletions: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct PileupEntry {
    pub position: usize,
    pub depth: u32,
    pub matches: u32,
    pub mismatches: u32,
    pub a: u32,
    c: u32,
    g: u32,
    t: u32,
    n: u32,
    deletions: u32,
    insertions: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CoverageTrack {
    pub start: usize,
    pub end: usize,
    pub data: Vec<PileupEntry>,
    pub max_depth: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct WasmError {
    pub code: String,
    pub message: String,
}

fn wasm_err(code: &str, message: &str) -> JsValue {
    serde_wasm_bindgen::to_value(&WasmError {
        code: code.to_string(),
        message: message.to_string(),
    }).unwrap_or(JsValue::NULL)
}

#[wasm_bindgen]
pub struct SmithWaterman {
    match_score: i32,
    mismatch_penalty: i32,
    gap_open: i32,
    gap_extend: i32,
}

impl SmithWaterman {
    pub fn align_bytes(&self, query: &[u8], reference: &[u8]) -> Result<AlignmentResult, String> {
        let m = query.len();
        let n = reference.len();

        if m > MAX_ALIGN_QUERY_LEN {
            return Err(format!(
                "Query too long: {} exceeds limit {}",
                m, MAX_ALIGN_QUERY_LEN
            ));
        }
        if n > MAX_ALIGN_REF_LEN {
            return Err(format!(
                "Reference too long: {} exceeds limit {}",
                n, MAX_ALIGN_REF_LEN
            ));
        }

        let cells = (m as u64) * (n as u64);
        if cells > MAX_ALIGN_MATRIX_CELLS as u64 {
            return Err(format!(
                "DP matrix too large: {} cells exceeds limit {}. Use chunked alignment.",
                cells, MAX_ALIGN_MATRIX_CELLS
            ));
        }

        let mut prev_row: Vec<i32> = vec![0; n + 1];
        let mut curr_row: Vec<i32> = vec![0; n + 1];

        let mut max_score = 0;
        let mut max_i = 0;
        let mut max_j = 0;

        for i in 1..=m {
            for j in 1..=n {
                let match_mismatch = if query[i - 1] == reference[j - 1] {
                    self.match_score
                } else {
                    -self.mismatch_penalty
                };

                let diagonal = prev_row[j - 1] + match_mismatch;
                let up = prev_row[j] - self.gap_open;
                let left = curr_row[j - 1] - self.gap_open;

                curr_row[j] = 0.max(diagonal.max(up.max(left)));

                if curr_row[j] > max_score {
                    max_score = curr_row[j];
                    max_i = i;
                    max_j = j;
                }
            }

            std::mem::swap(&mut prev_row, &mut curr_row);
            curr_row.iter_mut().for_each(|v| *v = 0);
        }

        let mut i = max_i;
        let mut j = max_j;
        let mut matches = 0;
        let mut total = 0;

        let mut dp_row: Vec<i32> = vec![0; n + 1];
        for ri in 1..=max_i {
            for rj in 1..=n {
                let mm = if query[ri - 1] == reference[rj - 1] {
                    self.match_score
                } else {
                    -self.mismatch_penalty
                };
                let d = if ri > 1 && rj > 1 { dp_row[rj - 1] } else { 0 };
                let u = dp_row[rj] - self.gap_open;
                let l = dp_row[rj - 1] - self.gap_open;
                dp_row[rj] = 0.max(d + mm).max(u).max(l);
            }
            if ri == i {
                while i > 0 && j > 0 && dp_row[j] > 0 {
                    total += 1;
                    if query[i - 1] == reference[j - 1] {
                        matches += 1;
                    }
                    i -= 1;
                    j -= 1;
                }
                break;
            }
        }

        if total == 0 && max_score > 0 {
            matches = 1;
            total = 1;
        }

        let identity = if total > 0 {
            matches as f32 / total as f32
        } else {
            0.0
        };

        Ok(AlignmentResult {
            score: max_score,
            query_start: i,
            query_end: max_i,
            ref_start: j,
            ref_end: max_j,
            identity,
        })
    }

    pub fn align_chunked_inner(
        &self,
        query: &[u8],
        reference: &[u8],
        chunk_size: usize,
    ) -> Result<AlignmentResult, String> {
        let ref_len = reference.len();
        if ref_len <= MAX_ALIGN_REF_LEN {
            return self.align_bytes(query, reference);
        }

        let mut best = AlignmentResult {
            score: 0,
            query_start: 0,
            query_end: 0,
            ref_start: 0,
            ref_end: 0,
            identity: 0.0,
        };

        let mut pos = 0;
        while pos < ref_len {
            let end = (pos + chunk_size).min(ref_len);
            let ref_chunk = &reference[pos..end];
            match self.align_bytes(query, ref_chunk) {
                Ok(result) => {
                    if result.score > best.score {
                        best = AlignmentResult {
                            score: result.score,
                            query_start: result.query_start,
                            query_end: result.query_end,
                            ref_start: result.ref_start + pos,
                            ref_end: result.ref_end + pos,
                            identity: result.identity,
                        };
                    }
                }
                Err(_) => {}
            }
            pos = end - query.len().min(end - pos);
            if pos >= ref_len { break; }
        }

        Ok(best)
    }
}

#[wasm_bindgen]
impl SmithWaterman {
    #[wasm_bindgen(constructor)]
    pub fn new(
        match_score: i32,
        mismatch_penalty: i32,
        gap_open: i32,
        gap_extend: i32,
    ) -> Self {
        Self {
            match_score,
            mismatch_penalty,
            gap_open,
            gap_extend,
        }
    }

    pub fn align(&self, query: &str, reference: &str) -> JsValue {
        let q = query.as_bytes();
        let r = reference.as_bytes();
        match self.align_bytes(q, r) {
            Ok(result) => serde_wasm_bindgen::to_value(&result).unwrap_or(JsValue::NULL),
            Err(e) => wasm_err("ALIGN_ERROR", &e),
        }
    }

    pub fn align_chunked(&self, query: &str, reference: &str, chunk_size: usize) -> JsValue {
        let q = query.as_bytes();
        let r = reference.as_bytes();
        match self.align_chunked_inner(q, r, chunk_size) {
            Ok(result) => serde_wasm_bindgen::to_value(&result).unwrap_or(JsValue::NULL),
            Err(e) => wasm_err("ALIGN_CHUNKED_ERROR", &e),
        }
    }

    pub fn align_batch(
        &self,
        queries: Vec<String>,
        reference: &str,
        ref_start: usize,
    ) -> JsValue {
        let ref_bytes = reference.as_bytes();
        let mut results: Vec<AlignmentRegion> = Vec::with_capacity(queries.len().min(10000));

        for (idx, q) in queries.iter().enumerate() {
            if idx >= 10000 {
                break;
            }
            let q_bytes = q.as_bytes();
            match self.align_bytes(q_bytes, ref_bytes) {
                Ok(result) => {
                    let q_len = q.len() as u32;
                    let match_count = (result.identity * q_len as f32) as u32;
                    results.push(AlignmentRegion {
                        query_pos: idx,
                        ref_pos: ref_start + result.ref_start,
                        matches: match_count,
                        mismatches: q_len.saturating_sub(match_count),
                        insertions: 0,
                        deletions: 0,
                    });
                }
                Err(_) => {
                    results.push(AlignmentRegion {
                        query_pos: idx,
                        ref_pos: ref_start,
                        matches: 0,
                        mismatches: q.len() as u32,
                        insertions: 0,
                        deletions: 0,
                    });
                }
            }
        }

        serde_wasm_bindgen::to_value(&results).unwrap_or(JsValue::NULL)
    }

    pub fn compute_coverage(
        &self,
        alignments: JsValue,
        reference: &str,
        region_start: usize,
        region_end: usize,
    ) -> JsValue {
        let length = region_end.saturating_sub(region_start);
        if length == 0 {
            return wasm_err("EMPTY_REGION", "Region length is zero");
        }
        if length > MAX_PILEUP_REGION {
            return wasm_err("REGION_TOO_LARGE", &format!(
                "Region {} too large, max {}",
                length, MAX_PILEUP_REGION
            ));
        }

        let regions: Vec<AlignmentRegion> = match serde_wasm_bindgen::from_value(alignments) {
            Ok(r) => r,
            Err(e) => return wasm_err("DESERIALIZE_ERROR", &e.to_string()),
        };

        let ref_bytes = reference.as_bytes();

        let mut pileup: Vec<PileupEntry> = Vec::with_capacity(length);
        for i in 0..length {
            pileup.push(PileupEntry {
                position: region_start + i,
                depth: 0,
                matches: 0,
                mismatches: 0,
                a: 0,
                c: 0,
                g: 0,
                t: 0,
                n: 0,
                deletions: 0,
                insertions: 0,
            });
        }

        let mut max_depth = 0u32;

        for region in &regions {
            let start = region.ref_pos.saturating_sub(region_start);
            let span = (region.matches + region.mismatches) as usize;
            let end = start + span;

            if start >= length {
                continue;
            }
            let clamped_end = end.min(length);

            for i in start..clamped_end {
                pileup[i].depth += 1;
                if pileup[i].depth > max_depth {
                    max_depth = pileup[i].depth;
                }

                let ref_idx = region_start + i;
                if ref_idx < ref_bytes.len() {
                    match ref_bytes[ref_idx] {
                        b'A' | b'a' => pileup[i].a += 1,
                        b'C' | b'c' => pileup[i].c += 1,
                        b'G' | b'g' => pileup[i].g += 1,
                        b'T' | b't' => pileup[i].t += 1,
                        _ => pileup[i].n += 1,
                    }
                }
            }
        }

        let track = CoverageTrack {
            start: region_start,
            end: region_end,
            data: pileup,
            max_depth,
        };

        serde_wasm_bindgen::to_value(&track).unwrap_or(JsValue::NULL)
    }
}

#[wasm_bindgen]
pub fn parse_fasta(data: &str) -> JsValue {
    let data_len = data.len();
    if data_len > MAX_PARSE_SIZE {
        return wasm_err("FILE_TOO_LARGE", &format!(
            "FASTA data {} exceeds max {}", data_len, MAX_PARSE_SIZE
        ));
    }

    let mut sequences: Vec<(String, String)> = Vec::new();
    let mut current_id = String::new();
    let mut current_seq = String::new();

    for line in data.lines() {
        if line.starts_with('>') {
            if !current_id.is_empty() {
                sequences.push((current_id.clone(), current_seq.clone()));
                current_seq.clear();
            }
            current_id = line[1..].split_whitespace().next().unwrap_or("").to_string();
        } else {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                current_seq.push_str(trimmed);
            }
        }
    }

    if !current_id.is_empty() {
        sequences.push((current_id, current_seq));
    }

    serde_wasm_bindgen::to_value(&sequences).unwrap_or(JsValue::NULL)
}

#[wasm_bindgen]
pub fn parse_sam(data: &str) -> JsValue {
    let data_len = data.len();
    if data_len > MAX_PARSE_SIZE {
        return wasm_err("FILE_TOO_LARGE", &format!(
            "SAM data {} exceeds max {}", data_len, MAX_PARSE_SIZE
        ));
    }

    let mut alignments = Vec::new();

    for line in data.lines() {
        if line.starts_with('@') || line.is_empty() {
            continue;
        }

        let fields: Vec<&str> = line.split('\t').collect();
        if fields.len() < 11 {
            continue;
        }

        let flag: u32 = fields[1].parse().unwrap_or(0);
        let pos: usize = fields[3].parse().unwrap_or(0);
        let seq = fields[9];
        let qual = fields[10];

        if !seq.chars().all(|c| matches!(c, 'A'|'a'|'C'|'c'|'G'|'g'|'T'|'t'|'N'|'n'|'*')) {
            continue;
        }

        alignments.push(serde_json::json!({
            "qname": fields[0],
            "flag": flag,
            "rname": fields[2],
            "pos": pos,
            "mapq": fields[4],
            "cigar": fields[5],
            "rnext": fields[6],
            "pnext": fields[7],
            "tlen": fields[8],
            "seq": seq,
            "qual": qual,
            "is_mapped": (flag & 4) == 0,
            "is_reverse": (flag & 16) != 0,
        }));
    }

    serde_wasm_bindgen::to_value(&alignments).unwrap_or(JsValue::NULL)
}

#[wasm_bindgen]
pub fn parse_bam_header(data: &[u8]) -> JsValue {
    if data.len() < 8 {
        return wasm_err("BAM_TOO_SHORT", "BAM data less than 8 bytes");
    }

    if data[0..4] != BAM_MAGIC {
        return wasm_err("BAM_BAD_MAGIC", "Invalid BAM magic number");
    }

    let l_text = u32::from_le_bytes([data[4], data[5], data[6], data[7]]) as usize;

    if l_text > MAX_PARSE_SIZE {
        return wasm_err("BAM_HEADER_OVERFLOW", &format!(
            "BAM header text length {} exceeds max {}", l_text, MAX_PARSE_SIZE
        ));
    }

    let header_end = 8 + l_text;
    if data.len() < header_end {
        return wasm_err("BAM_TRUNCATED_HEADER", &format!(
            "BAM data truncated: need {} bytes, have {}",
            header_end, data.len()
        ));
    }

    let header_text = match std::str::from_utf8(&data[8..header_end]) {
        Ok(s) => s,
        Err(e) => return wasm_err("BAM_INVALID_UTF8", &format!("Header UTF-8 error: {}", e)),
    };

    let mut ref_count = 0u32;
    let mut ref_names: Vec<String> = Vec::new();
    let mut ref_lengths: Vec<u32> = Vec::new();

    let mut pos = header_end;
    if pos + 4 <= data.len() {
        ref_count = u32::from_le_bytes([data[pos], data[pos+1], data[pos+2], data[pos+3]]);
        pos += 4;

        if ref_count > 100000 {
            return wasm_err("BAM_TOO_MANY_REFS", &format!(
                "BAM references {} exceeds safety limit 100000", ref_count
            ));
        }

        for _ in 0..ref_count {
            if pos + 4 > data.len() {
                break;
            }
            let l_name = u32::from_le_bytes([data[pos], data[pos+1], data[pos+2], data[pos+3]]) as usize;
            pos += 4;

            if l_name == 0 || pos + l_name > data.len() {
                break;
            }

            let name_end = pos + l_name - 1;
            let name = if name_end < data.len() {
                match std::str::from_utf8(&data[pos..name_end]) {
                    Ok(s) => s.to_string(),
                    Err(_) => format!("ref_{}", ref_names.len()),
                }
            } else {
                format!("ref_{}", ref_names.len())
            };
            pos += l_name;

            if pos + 4 > data.len() {
                break;
            }
            let ref_len = u32::from_le_bytes([data[pos], data[pos+1], data[pos+2], data[pos+3]]);
            pos += 4;

            ref_names.push(name);
            ref_lengths.push(ref_len);
        }
    }

    let mut sq_lines: Vec<serde_json::Value> = Vec::new();
    for line in header_text.lines() {
        if line.starts_with("@SQ") {
            sq_lines.push(serde_json::json!({"header": line}));
        }
    }

    serde_wasm_bindgen::to_value(&serde_json::json!({
        "header_text": header_text,
        "sq_lines": sq_lines,
        "ref_count": ref_count,
        "ref_names": ref_names,
        "ref_lengths": ref_lengths,
        "data_offset": pos,
    })).unwrap_or(JsValue::NULL)
}

#[wasm_bindgen]
pub fn parse_cram_header(data: &[u8]) -> JsValue {
    if data.len() < 26 {
        return wasm_err("CRAM_TOO_SHORT", "CRAM data less than 26 bytes");
    }

    if data[0..4] != CRAM_MAGIC {
        return wasm_err("CRAM_BAD_MAGIC", "Invalid CRAM magic number");
    }

    let version_major = data[4];
    let version_minor = data[5];

    if data.len() < 14 {
        return wasm_err("CRAM_TRUNCATED", "CRAM file ID section truncated");
    }

    let file_id = match std::str::from_utf8(&data[6..14]) {
        Ok(s) => s.trim_end_matches('\0').to_string(),
        Err(_) => "unknown".to_string(),
    };

    let mut pos = 14;

    if version_major >= 3 && data.len() > 14 {
        let mut sd_len = 0u32;
        let shift = 0;
        for i in 0..5 {
            if pos + i >= data.len() {
                return wasm_err("CRAM_TRUNCATED_SDS", "CRAM SAM header size truncated");
            }
            let byte = data[pos + i];
            sd_len |= ((byte & 0x7F) as u32) << shift;
            if byte & 0x80 == 0 {
                pos += i + 1;
                break;
            }
            if i == 4 {
                return wasm_err("CRAM_SDS_OVERFLOW", "SAM header size varint too long");
            }
        }

        if sd_len > MAX_PARSE_SIZE as u32 {
            return wasm_err("CRAM_HEADER_OVERFLOW", &format!(
                "CRAM SAM header {} exceeds max {}",
                sd_len, MAX_PARSE_SIZE
            ));
        }

        let sam_header_end = pos + sd_len as usize;
        if data.len() < sam_header_end {
            return wasm_err("CRAM_TRUNCATED_SAM_HEADER", &format!(
                "CRAM SAM header truncated: need {}, have {}",
                sam_header_end, data.len()
            ));
        }

        let sam_header = match std::str::from_utf8(&data[pos..sam_header_end]) {
            Ok(s) => s,
            Err(e) => return wasm_err("CRAM_INVALID_UTF8", &format!("SAM header UTF-8 error: {}", e)),
        };

        let mut ref_count = 0u32;
        if sam_header_end + 5 <= data.len() {
            let mut rc_shift = 0;
            for i in 0..5 {
                let byte = data[sam_header_end + i];
                ref_count |= ((byte & 0x7F) as u32) << rc_shift;
                if byte & 0x80 == 0 {
                    break;
                }
                rc_shift += 7;
            }
        }

        return serde_wasm_bindgen::to_value(&serde_json::json!({
            "format": "CRAM",
            "version_major": version_major,
            "version_minor": version_minor,
            "file_id": file_id,
            "sam_header": sam_header,
            "sam_header_length": sd_len,
            "ref_count": ref_count,
            "data_offset": sam_header_end,
        })).unwrap_or(JsValue::NULL);
    }

    serde_wasm_bindgen::to_value(&serde_json::json!({
        "format": "CRAM",
        "version_major": version_major,
        "version_minor": version_minor,
        "file_id": file_id,
        "sam_header": "",
        "sam_header_length": 0,
        "ref_count": 0,
        "data_offset": pos,
    })).unwrap_or(JsValue::NULL)
}

#[wasm_bindgen]
pub fn decode_sequence_from_buffer(buffer: &[u8], offset: usize, length: usize) -> JsValue {
    if offset >= buffer.len() {
        return wasm_err("OFFSET_OUT_OF_RANGE", &format!(
            "Offset {} >= buffer length {}", offset, buffer.len()
        ));
    }

    let end = (offset + length).min(buffer.len());
    let slice = &buffer[offset..end];

    let decoded: String = slice
        .iter()
        .map(|&b| {
            match b {
                0..=31 => ' ',
                32..=126 => b as char,
                127 => ' ',
                0xC0..=0xDF if b >= 0xC2 => b as char,
                _ => 'N',
            }
        })
        .collect();

    let clean: String = decoded
        .chars()
        .filter(|&c| matches!(c, 'A'|'a'|'C'|'c'|'G'|'g'|'T'|'t'|'N'|'n'))
        .collect();

    serde_wasm_bindgen::to_value(&serde_json::json!({
        "sequence": clean,
        "raw_length": slice.len(),
        "decoded_length": clean.len(),
    })).unwrap_or(JsValue::NULL)
}

#[wasm_bindgen]
pub fn get_base_color(base: u8) -> u32 {
    match base {
        b'A' | b'a' => 0xFF00FF00,
        b'C' | b'c' => 0xFF0000FF,
        b'G' | b'g' => 0xFFFFA500,
        b'T' | b't' => 0xFFFF0000,
        b'N' | b'n' => 0xFF808080,
        _ => 0xFF000000,
    }
}

#[wasm_bindgen]
pub fn get_memory_stats() -> JsValue {
    serde_wasm_bindgen::to_value(&serde_json::json!({
        "max_align_query_len": MAX_ALIGN_QUERY_LEN,
        "max_align_ref_len": MAX_ALIGN_REF_LEN,
        "max_align_matrix_cells": MAX_ALIGN_MATRIX_CELLS,
        "max_parse_size": MAX_PARSE_SIZE,
        "max_pileup_region": MAX_PILEUP_REGION,
    })).unwrap_or(JsValue::NULL)
}

#[wasm_bindgen]
pub fn init() {
    console_error_panic_hook::set_once();
}
