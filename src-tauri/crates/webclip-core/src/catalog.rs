use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::path::Path;

use crate::model::CatalogRecord;
use crate::{CoreError, CoreResult};

/// Exact byte-content fingerprint of `catalog.jsonl` used to skip redundant full
/// SQLite re-projection on warm opens (Slice 2E, REQ-NFR-01) without relying on
/// coarse filesystem mtimes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogFileFingerprint {
    pub bytes: u64,
    pub sha256: String,
}

/// Minimal zero-dependency streaming FIPS 180-4 SHA-256 hasher.
struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_bytes: u64,
}

impl Sha256 {
    const H0: [u32; 8] = [
        0x6a09_e667,
        0xbb67_ae85,
        0x3c6e_f372,
        0xa54f_f53a,
        0x510e_527f,
        0x9b05_688c,
        0x1f83_d9ab,
        0x5be0_cd19,
    ];

    const K: [u32; 64] = [
        0x428a_2f98,
        0x7137_4491,
        0xb5c0_fbcf,
        0xe9b5_dba5,
        0x3956_c25b,
        0x59f1_11f1,
        0x923f_82a4,
        0xab1c_5ed5,
        0xd807_aa98,
        0x1283_5b01,
        0x2431_85be,
        0x550c_7dc3,
        0x72be_5d74,
        0x80de_b1fe,
        0x9bdc_06a7,
        0xc19b_f174,
        0xe49b_69c1,
        0xefbe_4786,
        0x0fc1_9dc6,
        0x240c_a1cc,
        0x2de9_2c6f,
        0x4a74_84aa,
        0x5cb0_a9dc,
        0x76f9_88da,
        0x983e_5152,
        0xa831_c66d,
        0xb003_27c8,
        0xbf59_7fc7,
        0xc6e0_0bf3,
        0xd5a7_9147,
        0x06ca_6351,
        0x1429_2967,
        0x27b7_0a85,
        0x2e1b_2138,
        0x4d2c_6dfc,
        0x5338_0d13,
        0x650a_7354,
        0x766a_0abb,
        0x81c2_c92e,
        0x9272_2c85,
        0xa2bf_e8a1,
        0xa81a_664b,
        0xc24b_8b70,
        0xc76c_51a3,
        0xd192_e819,
        0xd699_0624,
        0xf40e_3585,
        0x106a_a070,
        0x19a4_c116,
        0x1e37_6c08,
        0x2748_774c,
        0x34b0_bcb5,
        0x391c_0cb3,
        0x4ed8_aa4a,
        0x5b9c_ca4f,
        0x682e_6ff3,
        0x748f_82ee,
        0x78a5_636f,
        0x84c8_7814,
        0x8cc7_0208,
        0x90be_fffa,
        0xa450_6ceb,
        0xbef9_a3f7,
        0xc671_78f2,
    ];

    fn new() -> Self {
        Self {
            state: Self::H0,
            buf: [0u8; 64],
            buf_len: 0,
            total_bytes: 0,
        }
    }

    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for (i, slot) in w.iter_mut().enumerate().take(16) {
            let j = i * 4;
            *slot = u32::from_be_bytes([block[j], block[j + 1], block[j + 2], block[j + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for (&wi, &ki) in w.iter().zip(Self::K.iter()) {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(ki)
                .wrapping_add(wi);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_bytes = self.total_bytes.saturating_add(data.len() as u64);
        if self.buf_len > 0 {
            let need = 64 - self.buf_len;
            if data.len() < need {
                self.buf[self.buf_len..self.buf_len + data.len()].copy_from_slice(data);
                self.buf_len += data.len();
                return;
            }
            self.buf[self.buf_len..64].copy_from_slice(&data[..need]);
            let block = self.buf;
            Self::compress(&mut self.state, &block);
            self.buf_len = 0;
            data = &data[need..];
        }
        let (chunks, rem) = data.as_chunks::<64>();
        for block in chunks {
            Self::compress(&mut self.state, block);
        }
        if !rem.is_empty() {
            self.buf[..rem.len()].copy_from_slice(rem);
            self.buf_len = rem.len();
        }
    }

    fn finalize(mut self) -> [u8; 32] {
        let bit_len = self.total_bytes.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buf[self.buf_len..64].fill(0);
            let block = self.buf;
            Self::compress(&mut self.state, &block);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buf;
        Self::compress(&mut self.state, &block);

        let mut out = [0u8; 32];
        for (i, word) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }
}

struct HashingReader<R> {
    inner: R,
    hasher: Sha256,
    bytes: u64,
}

impl<R: Read> HashingReader<R> {
    fn new(inner: R) -> Self {
        Self {
            inner,
            hasher: Sha256::new(),
            bytes: 0,
        }
    }

    fn finish(self) -> CatalogFileFingerprint {
        let digest = self.hasher.finalize();
        let mut sha256 = String::with_capacity(digest.len() * 2);
        for b in digest {
            use std::fmt::Write as _;
            let _ = write!(&mut sha256, "{b:02x}");
        }
        CatalogFileFingerprint {
            bytes: self.bytes,
            sha256,
        }
    }
}

impl<R: Read> Read for HashingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        if n > 0 {
            self.hasher.update(&buf[..n]);
            self.bytes = self.bytes.saturating_add(n as u64);
        }
        Ok(n)
    }
}

/// SHA-256 hex digest of an in-memory byte slice — shared by the catalog and
/// workspace-state fingerprint trackers (same zero-dependency streaming hasher).
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Computes the exact `(bytes, sha256)` fingerprint of `catalog.jsonl` by streaming
/// in 64 KiB chunks (constant RAM, immune to mtime granularity and same-size edits).
pub fn hash_catalog_jsonl(path: &Path) -> CoreResult<CatalogFileFingerprint> {
    let file = File::open(path)?;
    let mut reader = HashingReader::new(file);
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
    }
    Ok(reader.finish())
}

/// Reads `catalog.jsonl` (1 JSON record per non-empty line) while computing the exact
/// SHA-256 of the bytes actually parsed (single disk pass, zero TOCTOU).
pub fn read_catalog_jsonl_with_fingerprint(
    path: &Path,
) -> CoreResult<(Vec<CatalogRecord>, CatalogFileFingerprint)> {
    let file = File::open(path)?;
    let mut reader = BufReader::with_capacity(64 * 1024, HashingReader::new(file));
    let mut records = Vec::new();
    let mut line = String::new();
    let mut idx = 0usize;
    loop {
        line.clear();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            break;
        }
        idx += 1;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let rec: CatalogRecord =
            serde_json::from_str(trimmed).map_err(|err| CoreError::InvalidCatalogLine {
                line: idx,
                message: err.to_string(),
            })?;
        records.push(rec);
    }
    let fingerprint = reader.into_inner().finish();
    Ok((records, fingerprint))
}

/// Reads `catalog.jsonl` (1 JSON record per non-empty line).
pub fn read_catalog_jsonl(path: &Path) -> CoreResult<Vec<CatalogRecord>> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let (records, _) = read_catalog_jsonl_with_fingerprint(path)?;
    Ok(records)
}

/// Atomically writes `catalog.jsonl` via sibling temp file + sync_all + rename (REQ-DATA-03).
pub fn write_catalog_jsonl_atomic(path: &Path, records: &[CatalogRecord]) -> CoreResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_path = path.with_extension("jsonl.tmp");
    {
        let file = File::create(&tmp_path)?;
        let mut writer = BufWriter::new(&file);
        for rec in records {
            serde_json::to_writer(&mut writer, rec)?;
            writer.write_all(b"\n")?;
        }
        writer.flush()?;
        file.sync_all()?;
    }
    fs::rename(&tmp_path, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::ClipFormat;
    use tempfile::tempdir;

    #[test]
    fn round_trips_catalog_jsonl_atomically() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("catalog.jsonl");

        let sample = vec![CatalogRecord {
            schema: 1,
            id: "wc-20261031-0142-a9k2".into(),
            title: "SQLite FTS5 trigram で日本語全文検索を組む".into(),
            url: "https://zenn.dev/example/articles/sqlite-fts5-trigram".into(),
            host: "zenn.dev".into(),
            format: ClipFormat::Html,
            path: "clips/2026/10/31/wc-20261031-0142-a9k2-sqlite-fts5/".into(),
            file_stem: "sqlite-fts5".into(),
            saved_at: "2026-10-31T01:42:00Z".into(),
            updated_at: "2026-11-02T14:02:00Z".into(),
            size_bytes: 421_888,
            excerpt: "3文字単位の索引".into(),
            cover_url: Some("https://zenn.dev/og/sqlite-fts5.png".into()),
            cover_path: Some("clips/2026/10/31/wc-20261031-0142-a9k2-sqlite-fts5/cover.png".into()),
            link_only: false,
            pages: None,
            duration_sec: None,
            dimensions: None,
            children: Vec::new(),
        }];

        write_catalog_jsonl_atomic(&path, &sample).expect("atomic write");
        assert!(!path.with_extension("jsonl.tmp").exists());

        let loaded = read_catalog_jsonl(&path).expect("read catalog");
        assert_eq!(loaded, sample);

        let fp_stream = hash_catalog_jsonl(&path).expect("hash catalog");
        let (loaded2, fp_parsed) =
            read_catalog_jsonl_with_fingerprint(&path).expect("read with fp");
        assert_eq!(loaded2, sample);
        assert_eq!(fp_stream, fp_parsed);
        assert_eq!(fp_stream.sha256.len(), 64);
    }

    #[test]
    fn sha256_matches_nist_fips_180_4_test_vectors() {
        let hex = |input: &[u8]| -> String {
            let mut h = Sha256::new();
            // Feed in uneven chunks to exercise buffer boundary handling
            for chunk in input.chunks(17) {
                h.update(chunk);
            }
            let d = h.finalize();
            d.iter().map(|b| format!("{b:02x}")).collect()
        };
        assert_eq!(
            hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        assert_eq!(
            hex(&vec![b'a'; 1_000_000]),
            "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
        );
    }
}
