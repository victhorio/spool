//! Version 1: one checksummed Zstd frame containing the original JSON bytes,
//! the complete rendering, then the JSON length as a little-endian u32.
//! Keeping the length inside the frame protects the boundary with its checksum.
use std::io::Write;

use anyhow::{Context, ensure};
use axum::http::StatusCode;
use sha2::{Digest, Sha256};
use sqlx::FromRow;
use zstd::zstd_safe;

use crate::{
    error::ApiError,
    snapshot::{MAX_ARCHIVE, MAX_BODY},
};

const VERSION: u8 = 1;
const LENGTH: usize = 4;
// A detailed read decodes the whole pair for each 24 KiB continuation.
// Large pairs keep PostgreSQL's independent JSON and rendering columns.
pub(crate) const PACK_LIMIT: usize = 512 * 1024;

pub(crate) fn invalid() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "invalid_archive")
}

pub(crate) fn verify_payload(payload: &str, hash: &[u8]) -> Result<(), ApiError> {
    if Sha256::digest(payload.as_bytes()).as_slice() != hash {
        return Err(invalid());
    }
    Ok(())
}

/// Bind the stored rendering and both ordered lists of byte spans to capture.
/// Length prefixes make the boundary between each field independent of text.
pub(crate) fn rendering_digest(
    text: &str,
    conversation: &[[usize; 2]],
    tools: &[[usize; 2]],
) -> [u8; 32] {
    let mut digest = Sha256::new();
    digest.update((text.len() as u64).to_le_bytes());
    digest.update(text.as_bytes());
    for spans in [conversation, tools] {
        digest.update((spans.len() as u64).to_le_bytes());
        for &[start, end] in spans {
            digest.update((start as u64).to_le_bytes());
            digest.update((end as u64).to_le_bytes());
        }
    }
    digest.finalize().into()
}

#[derive(FromRow)]
pub(crate) struct Evidence {
    pub(crate) payload: Option<String>,
    pub(crate) retrieval_text: Option<String>,
    pub(crate) detail: Option<Vec<u8>>,
    pub(crate) payload_hash: Vec<u8>,
}

impl Evidence {
    pub(crate) fn open(self) -> Result<Verified, ApiError> {
        let record = match (self.payload, self.detail) {
            (Some(payload), None) => Verified::Plain(payload, self.retrieval_text),
            (None, Some(frame)) => Verified::Packed(decode(&frame).map_err(|_| invalid())?),
            _ => return Err(invalid()),
        };
        verify_payload(record.payload(), &self.payload_hash)?;
        Ok(record)
    }
}

pub(crate) enum Verified {
    Plain(String, Option<String>),
    Packed(Decoded),
}

impl Verified {
    pub(crate) fn payload(&self) -> &str {
        match self {
            Self::Plain(payload, _) => payload,
            Self::Packed(decoded) => decoded.payload(),
        }
    }

    pub(crate) fn rendering(&self) -> Option<&str> {
        match self {
            Self::Plain(_, text) => text.as_deref(),
            Self::Packed(decoded) => Some(decoded.text()),
        }
    }

    pub(crate) fn into_payload(self) -> String {
        match self {
            Self::Plain(payload, _) => payload,
            Self::Packed(decoded) => decoded.into_payload(),
        }
    }
}

/// A message's original JSON and complete rendering travel together. Only an
/// export without a projection lacks a rendering.
pub(crate) enum Stored {
    Plain {
        payload: String,
        text: Option<String>,
    },
    Packed(Vec<u8>),
}

impl Stored {
    pub(crate) fn pack(&mut self) -> anyhow::Result<()> {
        if let Self::Plain {
            payload,
            text: Some(text),
        } = self
            && payload.len() + text.len() <= PACK_LIMIT
        {
            *self = Self::Packed(encode(payload, text)?);
        }
        Ok(())
    }
}

fn encode(payload: &str, text: &str) -> anyhow::Result<Vec<u8>> {
    ensure!(
        (1..=MAX_ARCHIVE).contains(&payload.len()) && payload.len() + text.len() <= MAX_BODY,
        "invalid detail size"
    );
    let mut encoder = zstd::Encoder::new(vec![VERSION], 3)?;
    encoder.include_checksum(true)?;
    encoder.set_pledged_src_size(Some((payload.len() + text.len() + LENGTH) as u64))?;
    encoder.write_all(payload.as_bytes())?;
    encoder.write_all(text.as_bytes())?;
    encoder.write_all(&(payload.len() as u32).to_le_bytes())?;
    Ok(encoder.finish()?)
}

pub(crate) struct Decoded {
    data: String,
    boundary: usize,
}

impl Decoded {
    pub(crate) fn payload(&self) -> &str {
        &self.data[..self.boundary]
    }

    pub(crate) fn text(&self) -> &str {
        &self.data[self.boundary..]
    }

    pub(crate) fn into_payload(mut self) -> String {
        self.data.truncate(self.boundary);
        self.data
    }
}

pub(crate) fn decoded_size(data: &[u8]) -> anyhow::Result<usize> {
    let frame = data
        .strip_prefix(&[VERSION])
        .context("unknown detail version")?;
    // Bit 2 of the Zstd frame descriptor (after the four-byte magic).
    ensure!(
        frame.get(4).is_some_and(|flags| flags & 4 != 0),
        "missing detail checksum"
    );
    let size = zstd_safe::get_frame_content_size(frame)
        .ok()
        .flatten()
        .context("missing detail length")?;
    ensure!(
        (LENGTH as u64..=(MAX_BODY + LENGTH) as u64).contains(&size),
        "invalid detail length"
    );
    Ok(size as usize)
}

pub(crate) fn decode(data: &[u8]) -> anyhow::Result<Decoded> {
    let size = decoded_size(data)?;
    let frame = &data[1..];
    ensure!(
        zstd_safe::find_frame_compressed_size(frame) == Ok(frame.len()),
        "invalid frame"
    );
    let mut bytes = zstd::bulk::decompress(frame, size)?;
    ensure!(bytes.len() == size, "short detail");
    let end = bytes.len() - LENGTH;
    let boundary = u32::from_le_bytes(bytes[end..].try_into().unwrap()) as usize;
    bytes.truncate(end);
    let data = String::from_utf8(bytes).map_err(|_| anyhow::anyhow!("invalid detail encoding"))?;
    ensure!(
        (1..=MAX_ARCHIVE).contains(&boundary) && data.is_char_boundary(boundary),
        "invalid detail boundary"
    );
    Ok(Decoded { data, boundary })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_pairs_stay_plain_even_when_highly_compressible() {
        for (size, packed) in [(PACK_LIMIT, true), (PACK_LIMIT + 1, false)] {
            let mut body = Stored::Plain {
                payload: "{}".into(),
                text: Some("a".repeat(size - 2)),
            };
            body.pack().unwrap();
            assert_eq!(matches!(body, Stored::Packed(_)), packed);
        }
    }

    #[test]
    fn restores_exact_bytes_and_rejects_damage() {
        let raw = r#"{ "text" : "\u0000東京", "n": 1.0 }"#;
        for text in [String::new(), "résumé 🧵\n".repeat(100_000)] {
            let packed = encode(raw, &text).unwrap();
            let restored = decode(&packed).unwrap();
            assert_eq!(restored.payload(), raw);
            assert_eq!(restored.text(), text);
            assert_eq!(restored.into_payload(), raw);
            for end in [0, 1, packed.len() - 1] {
                assert!(decode(&packed[..end]).is_err());
            }
            let mut corrupt = packed.clone();
            *corrupt.last_mut().unwrap() ^= 1;
            assert!(decode(&corrupt).is_err());
            let mut unknown = packed.clone();
            unknown[0] = 2;
            assert!(decode(&unknown).is_err());
            assert!(decode(&[packed.as_slice(), &packed[1..]].concat()).is_err());
        }
    }

    #[test]
    fn rejects_unbounded_or_invalid_frames() {
        // A valid frame with the wrong content length must fail before allocation.
        let mut oversized = encode("{}", &"x".repeat(100_000)).unwrap();
        assert_eq!(oversized[5] >> 6, 2);
        let start = if oversized[5] & 32 == 0 { 7 } else { 6 };
        oversized[start..start + 4].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(decode(&oversized).is_err());

        let mut encoder = zstd::bulk::Compressor::new(3).unwrap();
        encoder.include_checksum(true).unwrap();
        for data in [
            &b"x\xff\x01\0\0\0"[..],
            b"xx\x03\0\0\0",
            b"\xc3\xa9\x01\0\0\0",
        ] {
            let mut invalid = vec![VERSION];
            invalid.extend(encoder.compress(data).unwrap());
            assert!(decode(&invalid).is_err());
        }
    }
}
